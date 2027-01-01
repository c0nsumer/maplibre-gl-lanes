/**
 * MapLibre custom layer that draws the lane mesh. Width and anti-aliasing
 * are applied in the shaders, as in MapLibre's line layer.
 */

import type {CustomLayerInterface, CustomRenderMethodInput} from 'maplibre-gl';
import type GeoJSON from 'geojson';
import type {LaneAppearance, LineGraph} from '../core/graph.js';
import {checkedSizes, requireSizesFunction, layoutAtZoom, LayoutCache, type LaneLook, type LanePath, type LaneStyle, type Layout, type SizesAtZoom} from '../core/layout.js';
import {lngLatToMercator, mercatorToLngLat} from '../core/graph.js';
import {toTransfer, unpackPaths} from '../core/serialize.js';
import {nextRequestId, sendToWorker} from '../core/worker-client.js';
import type {LayoutRequest, LayoutResponse} from '../worker/lanes.worker.js';
import type {Bounds} from '../core/geometry.js';
import {tessellate, parseColor, splitRanges, TessellateCache, FLOATS_PER_VERTEX, END_STEP, END_CAP, END_CAP_SPAN, END_RIBBON, END_ACROSS, END_LIMIT_ZERO, END_NO_LIMIT, cutsDashes, type Mesh} from './tessellate.js';
import {alongFromSource} from './fade.js';
import {planArrows, placeArrows, resolveArrows, ARROW_FLOATS, MAX_SHAPE_POINTS, type Arrow, type ArrowMesh, type ArrowOptions, type ArrowPlan, type ArrowsFor, type ResolvedArrows} from './arrows.js';

// Comments stay out of the shader strings, which ship as written.

/**
 * MapLibre's projection prelude, prepended at compile time, provides `projectTile` and
 * `projectLineThickness`. The delta is in pixels, so spacing is exact even when the mesh was
 * built for another zoom.
 */
const VERTEX_SHADER_BODY = `
in vec2 a_anchor;
in vec2 a_delta;
in vec2 a_extrude;
in vec2 a_normal;
in float a_along;
in float a_trim;
in vec2 a_along_old;
in vec4 a_color;
uniform float u_units_per_px;
uniform float u_outset;
uniform float u_trim;
out vec2 v_normal;
out vec4 v_color;
out float v_along;
out vec2 v_along_old;
out float v_depth;
void main() {
    v_along = a_along;
    v_along_old = a_along_old;
    float thickness = projectLineThickness(a_anchor.y);
    vec2 p = a_anchor + (a_delta + a_extrude * (u_outset - a_trim * u_trim)) * (u_units_per_px * thickness);
    gl_Position = projectTile(p);
    v_depth = gl_Position.z / gl_Position.w;
    v_normal = a_normal;
    v_color = a_color;
}`;

/**
 * The fragment shader is compiled several ways (see `ShaderKind`): `DASH` adds the pattern,
 * `ENDS` the ends of a look with open gaps as well, and `FADE` the last build's pattern.
 *
 * - `u_override`: rgba; a < 0 means use the vertex color.
 * - `u_dash`: dash and gap length, px at the layout zoom; y <= 0 disables, x == 0 draws round dots.
 * - `u_cap`: dash ends, 0 butt, CAP_SQUARE square, 1 round. Round caps reach into the gap, so
 *   a neighbor period's cap may be the nearest. Butt and square differ only in a solid pass
 *   over an end cap of the path, which is square for square and round for the rest.
 * - `u_dash_grow`: how far a butt or square dash reaches past each of its ends, screen px. Half
 *   the lane width for a square cap, as a round cap reaches; plus the casing width in the casing
 *   pass of a dash cased in its own shape. A round dash needs neither, since its cap and its
 *   casing both grow with `u_outset`.
 * - `u_along_scale`: layout pixels to screen pixels, for the distance along the line.
 * - `u_cover`: which fragments are kept, by coverage (see `COVER_ALL` and the rest).
 * - `u_dash_old`, `u_along_scale_old`: the last build's dash, read at `a_along_old.x`, for a
 *   fade; `u_fade` is how far it has gone, 1 when none is under way.
 */
const FRAGMENT_SHADER_BODY = `
#ifdef ENDS
const float END_STEP = ${END_STEP.toFixed(1)};
const float END_CAP = ${END_CAP.toFixed(1)};
const float END_CAP_SPAN = ${END_CAP_SPAN.toFixed(1)};
const float END_RIBBON = ${END_RIBBON.toFixed(1)};
const float END_ACROSS = ${END_ACROSS.toFixed(1)};
const float END_LIMIT_ZERO = ${END_LIMIT_ZERO.toFixed(1)};
const float END_NO_LIMIT = ${END_NO_LIMIT.toFixed(1)};
#endif
in vec2 v_normal;
in vec4 v_color;
#ifdef DASH
in float v_along;
#endif
#ifdef FADE
in vec2 v_along_old;
#endif
in float v_depth;
uniform float u_outset;
uniform float u_blur;
uniform vec4 u_override;
uniform float u_opacity;
uniform vec2 u_dash;
uniform float u_cap;
uniform float u_dash_grow;
uniform float u_along_scale;
uniform float u_cover;
uniform vec2 u_dash_old;
uniform float u_along_scale_old;
uniform float u_fade;
out vec4 fragColor;
#ifdef DASH
// The coverage of one dash pattern, from the edge coverage across the lane. at is a distance
// along the route and the fragment lies past px beyond it, the way side says the distance runs.
// For a fragment near an end of its piece (see END_STEP in tessellate.ts), at is the end and
// side points out of the piece; end says which dashes are drawn there: one whose point at the
// share x of its length, from its inner end, lies no further out than w and whose middle lies no
// further in than y; z is where a cut dash is closed. For any other fragment, past is 0 and
// end.x is negative.
float dashed(float base, float at, float past, float side, vec4 end, vec2 dash, float scale, float dist) {
    if (dash.x > 0.0) {
        float period = dash.x + dash.y;
        // Counted from at alone, which a piece's end holds the same for every fragment, in a
        // frame that points out of the piece: w is 0 at the end and negative inside.
        float phase = mod(at, period);
        float w = past / scale;
        float first = floor((phase + side * w) / period);
        float r = u_outset - 0.5 * u_blur;
        float cover = 0.0;
        // The dash the fragment is in or after, and one each side: a cap or a casing may
        // reach over from a neighbor, right across a short gap. Near an end the nearest may
        // not be drawn, so there as many as can reach.
#ifdef ENDS
        int n = end.x < 0.0 ? 1 : int(clamp(ceil((u_cap > 0.5 ? u_outset : u_dash_grow + u_blur) / (period * scale)), 1.0, 4.0));
#else
        const int n = 1;
#endif
        for (int k = -n; k <= n; k++) {
            float start = (first + float(k)) * period - phase;
            float p = side > 0.0 ? start : -start - dash.x;
            float q = p + dash.x;
#ifdef ENDS
            // Near an end, the tessellator has decided which dashes are drawn, and has chosen
            // what to compare so that no dash comes near the threshold: the last bits of the
            // interpolation cannot choose pixel by pixel.
            float keep = end.x < 0.0 ? 1.0 : step(p + end.x * dash.x, end.w) * step(-end.y, p + 0.5 * dash.x);
            // Where the pattern stops, a dash is drawn no further than the end, so the cut
            // is closed in the dash's own shape, casing and all.
            q = min(q, end.z);
#else
            const float keep = 1.0;
#endif
            // How far along the fragment is outside the dash; inside it, how deep, negative.
            float d = max(p - w, w - q) * scale;
            if (u_cap > 0.5) cover = max(cover, keep * clamp((r - length(vec2(max(d, 0.0), dist))) / u_blur + 0.5, 0.0, 1.0));
            // Summed, so a casing that grows across the whole gap closes it without a seam.
            else cover = min(cover + keep * clamp((u_dash_grow - d) / u_blur + 0.5, 0.0, 1.0), 1.0);
        }
        return base * cover;
    }
    float along = at + side * past / scale;
    float period = dash.y;
    float t = mod(along, period) - period * 0.5;
    float r = u_outset - 0.5 * u_blur;
    float d = length(vec2(t * scale, dist));
    return clamp((r - d) / u_blur + 0.5, 0.0, 1.0);
}
#endif
void main() {
#ifdef GLOBE
    if (v_depth > 1.0) discard;
#endif
#ifdef ENDS
    // Near an end of a look with open gaps, the normal holds the fragment's place across the
    // lane and from the end of its piece, and what the piece draws there (END_STEP in
    // tessellate.ts).
    float code = abs(v_normal.y);
    bool coded = code > 1.5;
    float whole = floor(code / END_STEP);
    float place = code - whole * END_STEP;
    bool cap = coded && place < 0.5 * (END_CAP + END_CAP_SPAN + END_RIBBON);
    // Past the end the cap is as long as the lane's half width on screen; before it, the
    // ribbon counts layout px.
    float past = !coded ? 0.0 : cap ? (place - END_CAP) / END_CAP_SPAN * u_outset : (END_RIBBON - place) * u_along_scale;
    float beyond = coded ? floor((v_normal.x + 0.5 * END_ACROSS) / END_ACROSS) : 0.0;
    float dist = (coded ? abs(v_normal.x - beyond * END_ACROSS) : length(v_normal)) * u_outset;
    float alpha = clamp((u_outset - dist) / u_blur, 0.0, 1.0);
    if (cap && u_dash.y <= 0.0) {
        // A solid pass over a cap is the highlight's, and shapes the cap itself: square over
        // square dash caps, to hold their corners, else round as a fan is. A dashed pass needs
        // no shape for the cap: each dash it draws there has its own.
        if (u_cap > 0.1 && u_cap < 0.5) alpha *= clamp((u_outset - past) / u_blur, 0.0, 1.0);
        else alpha = clamp((u_outset - length(vec2(dist, past))) / u_blur, 0.0, 1.0);
    }
#else
    float dist = length(v_normal) * u_outset;
    float alpha = clamp((u_outset - dist) / u_blur, 0.0, 1.0);
#endif
#ifdef DASH
    if (u_dash.y > 0.0) {
#ifdef ENDS
        float kind = mod(whole - 1.0, 4.0);
        float inward = floor((whole - 1.0) / 4.0);
        bool stops = kind > 0.5;
        // Where the pattern stops, the point of a dash that decides is its middle, its inner
        // end, or its outer end, and it must lie inside the end. Where it runs on, the
        // dashes beyond the end are drawn too, as far as the second limit.
        // Where a branch gives way at a fork, the pattern stops that far inside the end: the
        // second limit of an end where it stops (forkStarts in tessellate.ts).
        float start = stops && beyond < END_NO_LIMIT - 0.5 ? beyond : 0.0;
        vec4 end = !coded ? vec4(-1.0, 1e6, 1e6, 0.0) : vec4(
            kind < 1.5 ? 0.5 : kind < 2.5 ? 0.0 : 1.0,
            inward > END_NO_LIMIT - 0.5 ? 1e6 : inward - END_LIMIT_ZERO,
            stops ? -start : 1e6,
            stops ? -start : beyond > END_NO_LIMIT - 0.5 ? 1e6 : beyond - END_LIMIT_ZERO);
        float side = coded ? sign(v_normal.y) : 1.0;
        // Where the next piece carries the pattern on, this one draws half a px past the end
        // and no further: enough to leave no seam where the two meet at an angle, and the
        // rest of a cut dash is the next piece's. The cut has no edge of its own to soften or
        // to case, as both pieces draw the same dash across it.
        if (coded && !stops && past > 0.5) alpha = 0.0;
#else
        const bool coded = false;
        const bool stops = false;
        const float past = 0.0;
        const float side = 1.0;
        const vec4 end = vec4(-1.0, 1e6, 1e6, 0.0);
#endif
        float now = dashed(alpha, v_along, past, side, end, u_dash, u_along_scale, dist);
#ifdef FADE
        // Mid-fade, the last build's pattern dissolves into this one's, as MapLibre fades a
        // dash array between zooms. A vertex with no match in the last build has no weight.
        // The last build's distance is the fragment's own before the end, and the end's past
        // it. The codes were made for this build's pattern, and nothing here can say which
        // of the last build's dashes to leave out so that both ends of a short piece agree.
        // So every dash that reaches half a px inside the end is drawn, closed where the
        // pattern stops: a dash the last build left out shows as a sliver while it fades.
        // One that starts at the end or past it is not begun, or its casing would stand
        // alone past the end. Where the pattern starts inside the end, at a fork, the same
        // holds at that start.
        float w = clamp(v_along_old.y, 0.0, 1.0) * (1.0 - u_fade);
        float at_old = v_along_old.x - side * min(past, 0.0) / u_along_scale_old;
        // A start inside the end is in this build's px; the last build's pattern counts its own.
#ifdef ENDS
        float z_old = !(coded && stops) ? end.z : start > END_NO_LIMIT - 1.5 ? -1e6 : end.z * u_along_scale / u_along_scale_old;
#else
        // Only a look with open gaps has ends, and their names.
        float z_old = end.z;
#endif
        alpha = mix(now, dashed(alpha, at_old, past, side, vec4(coded && stops ? 0.0 : -1.0, 1e6, z_old, coded && stops ? z_old - 0.5 : -0.5), u_dash_old, u_along_scale_old, dist), w);
#else
        alpha = now;
#endif
    }
#endif
    if (u_cover > 0.5) {
        if (u_cover < 1.5) {
            if (alpha < 1.0) discard;
        } else if (u_cover < 2.5) {
            if (alpha <= 0.0 || alpha >= 1.0) discard;
        } else if (u_cover < 3.5) {
            if (alpha < 0.5) discard;
        } else if (alpha <= 0.0) discard;
    }
    vec4 c = u_override.a < 0.0 ? v_color : u_override;
    fragColor = vec4(c.rgb, 1.0) * (c.a * alpha * u_opacity);
}`;

/**
 * MapLibre hands a 2D custom layer a read-only depth test at the layer's own
 * depth, its `depthEpsilon` (1/2^16) farther than the nearest depth of the
 * layer below. Every draw here tests at that depth, so an opaque fill above
 * this layer, which MapLibre draws first, covers the lanes.
 */
const DEPTH_GAP = 1 / (1 << 16);
/**
 * A translucent casing is blended once through a per-pixel "casing showing"
 * mark that a casing sets and tests and a fill clears (docs/algorithms.md,
 * Rendering). The mark is a depth value, offsets from this layer's depth in
 * units of the gap, in a depth buffer of the layer's own: a translucent
 * look is drawn into an offscreen buffer and laid on the map once (see
 * `Offscreen`). Clearing a mark writes a farther value over a nearer one,
 * which in MapLibre's depth buffer would lift an opaque fill above off the
 * lanes under it. Never MapLibre's stencil buffer either: it reuses its tile
 * clipping masks there across layers. Only full coverage sets the mark;
 * marking soft edges leaves pale threads.
 */
const DEPTH_CLEAR = 4 / 8;
const DEPTH_MARK = 3 / 8;
/**
 * A translucent fill paints each pixel once per route the same way: its
 * pieces overlap at every joint, in their round caps and joins, and would
 * blend twice there. Nearer than the casing mark, so a fill passes over its
 * own casing; the soft edges of dashes are nearer still, to go over the
 * dash color around them.
 */
const DEPTH_FILL = 2 / 8;
const DEPTH_FILL_OVER = 1 / 8;
/**
 * A route is drawn once for each tier it has pieces in, and where a piece of an upper tier lies
 * over one of a lower tier, its casing would land on the route's own fill: a dark tick inside
 * the lane, which no drawing of the route in one go ever made. So each pixel names the route
 * whose fill is the last thing drawn on it, and a casing leaves the pixels that name its own
 * route alone. A translucent fill leaves alone the ones its route has already filled whole, or
 * the two pieces would blend twice.
 *
 * The name is a stencil value in the layer's own offscreen buffer, never in MapLibre's stencil
 * buffer (see `DEPTH_CLEAR`): a depth value cannot hold it beside the marks, since one depth test
 * cannot both ask "is a casing showing" and "whose fill is this". The low bits are the route's
 * id, 0 for a route drawn in one tier only, which has nothing of its own to meet, and wherever
 * a casing was drawn last. `OWN_SOFT` is set where the fill covers the pixel in part, or was
 * not asked: only a fill that covers its pixel whole keeps a later one off it, as only full
 * coverage sets a mark.
 *
 * `OWN_HOLD` is set only while a run draws its bright casings. 1.11.0 drew a route in one go,
 * dimmed casings first, so a bright casing never reached into a dimmed piece of its route: the
 * mark was taken there (see `drawRoute`). With the dimmed piece in a later tier nothing holds
 * it, and the dimmed fill is then laid over a casing at full strength, a dark line across the
 * lane. So the run takes the mark first wherever those later casings will set it, and gives it
 * back after its bright casings; the bit says which pixels to give back, since a mark that was
 * there before belongs to a casing that shows.
 */
const OWN_SOFT = 0x80;
const OWN_HOLD = 0x40;
const OWN_ID = 0x3f;
/** What a run of a route has to mind: the route's pieces in a tier below it, and in a tier above it. */
const OWN_BELOW = 1;
const OWN_ABOVE = 2;

/**
 * The offscreen color, depth and stencil a translucent look is drawn into, and any look whose
 * routes have pieces in more than one tier (see `OWN_SOFT`), at the size of the drawing
 * buffer, and the program that lays it on the map: one triangle over the viewport, tested at
 * the layer's depth against MapLibre's depth buffer, so an opaque layer above still covers the
 * lanes, and MapLibre's depth is never written. Shared by the lane layers on one context, which
 * draw one after the other; freed when the last of them is removed.
 */
interface Offscreen {
    framebuffer: WebGLFramebuffer;
    color: WebGLTexture;
    depth: WebGLRenderbuffer;
    width: number;
    height: number;
}
interface Composite {
    program: WebGLProgram;
    vao: WebGLVertexArrayObject;
    color: WebGLUniformLocation | null;
}
interface OffscreenShare {
    users: number;
    target: Offscreen | null;
    /** Drops the target and program when the context is lost, so the frame needs no query for it. */
    onLost: () => void;
    /** Null once it failed to build, so it is not tried every frame. */
    composite: Composite | null | undefined;
    /** The size no complete target could be made at, so that is not tried every frame either. */
    refused: [number, number] | null;
}
const offscreens = new WeakMap<WebGL2RenderingContext, OffscreenShare>();

const COMPOSITE_VERTEX_SHADER = `#version 300 es
void main() {
    vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
    gl_Position = vec4(p, 0.0, 1.0);
}`;
const COMPOSITE_FRAGMENT_SHADER = `#version 300 es
precision highp float;
uniform sampler2D u_color;
out vec4 fragColor;
void main() {
    vec4 c = texelFetch(u_color, ivec2(gl_FragCoord.xy), 0);
    if (c.a == 0.0) discard;
    fragColor = c;
}`;
/** Values of `u_cover`: which fragments a draw keeps, by pixel coverage. */
const COVER_ALL = 0;
const COVER_FULL = 1;
const COVER_PARTIAL = 2;
const COVER_HALF = 3;
/** Every fragment the shape reaches: for a draw that also names its pixels (see `OWN_SOFT`). */
const COVER_ANY = 4;

export interface LaneLayerOptions {
    id: string;
    graph: LineGraph;
    /**
     * Sizes per zoom, in px: lane spacing, fill width and casing width.
     * Color and dashes are the route's own, or `laneStyle`'s.
     */
    sizes: SizesAtZoom;
    /** Casing color (CSS). Default '#333'. Alpha is honored; null skips the casing pass. */
    casingColor?: string | null;
    /** Opacity of the whole layer, 0 to 1. Default 1. See `setOpacity`. */
    opacity?: number;
    /** Re-layout when the zoom moves out by more than this, or in by twice it. Default 0.25. */
    zoomEpsilon?: number;
    /** Round the bends of centerlines, within 1.5 px of the path. Default true. */
    smooth?: boolean;
    /** Open folds tighter than the bundle is wide (see `LayoutOptions.openFolds`). Default true. */
    openFolds?: boolean;
    /**
     * Style lanes per edge and route (see `LayoutOptions.laneStyle`); a
     * field left out keeps the route's own. It is read only when set and
     * when the graph is replaced, so keep it pure and call `setLaneStyle`
     * to have it read again.
     */
    laneStyle?: LaneStyle;
    /** The look of the direction arrows (see `ArrowOptions`). They draw when `arrowsFor` is set too. */
    arrows?: ArrowOptions | null;
    /** Which edges have arrows, and which way they point (see `ArrowsFor`). */
    arrowsFor?: ArrowsFor | null;
    /** Only lay out what is near the viewport. Default true. */
    cull?: boolean;
    /** With `cull`: margin beyond the viewport, in viewport widths and heights. Default 0.5. */
    cullMargin?: number;
    /**
     * Build in a worker when the browser has one. Default true. False
     * builds inside the render call, so the lanes are drawn by `idle`,
     * which suits headless screenshots and tests.
     */
    worker?: boolean;
    /** Called after every finished build (see `setOnBuild`). */
    onBuild?: (info: LaneBuildInfo) => void;
    /**
     * Build again for the zoom the map comes to rest at, when the mesh was built for another,
     * so dashes are not left stretched by up to the `zoomEpsilon` margin. Default false. See
     * `restBuildPending`.
     */
    restBuild?: boolean;
    /** With `restBuild`: how long the zoom must hold still before that build, ms. Default 60. */
    restDelay?: number;
    /**
     * Dissolve dashed lanes from the last build's pattern into the new one over this many ms,
     * when a build for another zoom lands; solid lanes are untouched. Default 0, which snaps.
     */
    dashFade?: number;
}

/** What one finished build covers (see `LaneLayer.getBuildInfo`). */
export interface LaneBuildInfo {
    /** Counts the layer's finished builds, from 1. */
    readonly build: number;
    /** The zoom the mesh was built for. */
    readonly zoom: number;
    /** The Mercator bounds it was culled to, or null when it covers everything. */
    readonly bounds: Bounds | null;
    readonly stats: Layout['stats'];
    /**
     * What the build cost, ms. `renderThreadMs` is only the upload after a worker build.
     * `fadeMs` is this thread's part of starting a dash fade, and `fadeReadMs` what reading the
     * last build's phase cost, in the worker after a worker build.
     */
    readonly timings: {layoutMs: number; meshMs: number; renderThreadMs: number; fadeMs?: number; fadeReadMs?: number};
}

export interface LaneFeatureOptions {
    /** Zoom the lane positions are computed for. Default: the map's current zoom, else the last build's. */
    zoom?: number;
    /** Only these routes. Default: every route. */
    routes?: Iterable<string>;
    /**
     * 'built' (default): the last build's lanes, culled around the viewport.
     * 'full': every lane of the graph, laid out for `zoom`, cached per zoom
     * and routes.
     */
    extent?: 'built' | 'full';
}

/** A width in pixels, or a width per zoom. */
export type HighlightWidth = number | ((zoom: number) => number);

export interface HighlightStyle {
    /** Halo around the highlighted lanes (CSS color). Default '#ffb700'; null draws none. */
    halo?: string | null;
    /**
     * Halo width beyond the outline, px per side. Default 4. The halo covers
     * any lane within `width / 2 + casingWidth + outlineWidth + haloWidth`
     * of the lane's center; a reach wider than `spacing` hides neighbors.
     */
    haloWidth?: HighlightWidth;
    /** Width of the halo's soft outer edge, px. Default 3. */
    haloBlur?: HighlightWidth;
    /** Outline between the halo and the lane (CSS color). Default '#000'; null draws none. */
    outline?: string | null;
    /** Outline width beyond the casing, px per side. Default 1.5. */
    outlineWidth?: HighlightWidth;
    /** Opacity factor for the routes that are not highlighted. Default 1 (unchanged). */
    dim?: number;
    /**
     * Graph edges whose lanes keep full opacity under `dim`, though their
     * routes are not highlighted. They get no halo and no outline, and stay
     * where they are in the drawing order. Default none.
     */
    bright?: Iterable<number>;
}

interface ResolvedHighlight {
    halo: Float32Array | null;
    haloWidth: HighlightWidth;
    haloBlur: HighlightWidth;
    outline: Float32Array | null;
    outlineWidth: HighlightWidth;
    dim: number;
    bright: Set<number>;
}

/** The build a dash fade dissolves from. */
interface FadeFrom {
    /** Its zoom, pixels per Mercator unit there, and lane width, which sized its dashes. */
    zoom: number;
    scale: number;
    width: number;
    /** The worker request that built it, which the worker keeps; null for a build on this thread. */
    request: number | null;
    /** Its lanes, for a fade read on this thread; null when the worker holds them. */
    paths: readonly LanePath[] | null;
}

/** A dash fade: from what, since when and for how long (ms, `performance.now`). */
interface Fade {
    from: FadeFrom;
    start: number;
    duration: number;
}

/** Per group of a run, the index ranges drawn dimmed and bright, ribbon and dots. */
interface RunSplit {
    dimmed: [number, number][];
    bright: [number, number][];
    dotsDimmed: [number, number][];
    dotsBright: [number, number][];
}

function widthAt(w: HighlightWidth, zoom: number): number {
    return typeof w === 'function' ? w(zoom) : w;
}

/** The render arguments common to MapLibre 5.x (no `getProjectionData`) and 6.x. */
export interface LaneRenderArgs {
    shaderData: CustomRenderMethodInput['shaderData'];
    getProjectionData?: CustomRenderMethodInput['getProjectionData'];
}

/** A WebGL context as either MapLibre version hands it to a custom layer; the layer needs WebGL2. */
export type AnyGlContext = WebGLRenderingContext | WebGL2RenderingContext;

/** What the layer uses of the map, structural so a MapLibre 5.x or 6.x `Map` fits. */
export interface LaneMap {
    getZoom(): number;
    getPixelRatio(): number;
    triggerRepaint(): void;
    getTerrain(): unknown;
    getBounds(): {getWest(): number; getSouth(): number; getEast(): number; getNorth(): number};
    unproject(point: [number, number] | {x: number; y: number}): {lng: number; lat: number};
    /** Both versions have it; optional so a stub without it still fits. */
    getLayersOrder?(): string[];
    /** For the globe's scale; optional so a stub without it still fits. */
    getCenter?(): {lat: number};
    /** For `restBuild`; optional so a stub without them still fits. */
    on?(type: 'zoom' | 'moveend', listener: () => void): unknown;
    off?(type: 'zoom' | 'moveend', listener: () => void): unknown;
}

export interface LaneHit {
    /** The route whose lane is nearest. */
    readonly route: string;
    readonly name?: string;
    readonly distancePx: number;
    /** The nearest point on that lane, for anchoring a popup on the lane itself. */
    readonly lngLat: [number, number];
    /** Whether the nearest piece is an edge's lane or a connector across a node. */
    readonly kind: 'lane' | 'connector';
    /** The graph edge (for a connector, the edge on its side of the node). */
    readonly edge: number;
    /** Every route on that edge, in lane order from left to right traveling a-to-b. */
    readonly routes: string[];
    /** The edge's `uniformProperties` values, if the graph was built with any. */
    readonly properties: Record<string, unknown>;
}

export class LaneLayer implements CustomLayerInterface {
    readonly id: string;
    readonly type = 'custom' as const;
    readonly renderingMode = '2d' as const;

    private map: LaneMap | null = null;
    private gl: WebGL2RenderingContext | null = null;
    /** Per projection variant; null for one that failed to build, so it is not tried every frame. */
    private programs = new Map<string, ProgramEntry | null>();
    private shader = new ShaderState();
    private vbo: WebGLBuffer | null = null;
    private cbo: WebGLBuffer | null = null;
    private ibo: WebGLBuffer | null = null;
    /** The last build's distance along per vertex, while a dash fade is under way. */
    private obo: WebGLBuffer | null = null;
    private mesh: Mesh | null = null;
    /** Materialized from `packed` on demand. */
    private layout: Layout | null = null;
    /** A worker's answer, kept as typed arrays until something asks for paths. */
    private packed: LayoutResponse | null = null;
    /** `request` is the worker request that built it, null for a build on this thread. */
    private built: {zoom: number; bounds: Bounds | null; width: number; request: number | null} | null = null;
    private restBuild: boolean;
    private restDelay: number;
    private restTimer: ReturnType<typeof setTimeout> | null = null;
    /** The zoom has held still at another zoom than the build's: build for it. */
    private restPending = false;
    /**
     * The zoom has held still since it last moved. A build that was in flight when it settled
     * lands for another zoom with no event left to come, so it asks for the rest build itself.
     */
    private zoomAtRest = false;
    private onZoomEvent = () => this.zoomMoved();
    private onMoveEnd = () => this.zoomSettled();
    private dashFade: number;
    private fade: Fade | null = null;
    private inFlight: {id: number} | null = null;
    private session = nextSession++;
    private sentGraph = false;
    private looksDirty = true;
    private layoutCache = new LayoutCache();
    private meshCache = new TessellateCache();
    /**
     * A tile the size of the graph, at its northwest corner. Anchors are in
     * its local units, so float32 keeps sub-pixel precision at high zoom.
     */
    private tile = {z: 0, x: 0, y: 0};
    private origin: [number, number] = [0, 0];
    private unitsPerMercator = EXTENT;
    /**
     * What the uploaded mesh and the last build were made from. After `setGraph` the old
     * mesh keeps drawing until the new build lands, so it needs its own tile, and queries
     * on the old layout need the old graph's edges.
     */
    private builtWith: {graph: LineGraph; tile: {z: number; x: number; y: number}; origin: [number, number]; unitsPerMercator: number} | null = null;
    private dirty = true;
    private graph: LineGraph;
    private sizes: SizesAtZoom;
    private casing: Float32Array | null;
    private opacity: number;
    private zoomEpsilon: number;
    private smooth: boolean;
    private openFolds: boolean;
    private laneStyle: LaneStyle | null;
    private arrows: ResolvedArrows | null;
    private arrowsFor: ArrowsFor | null;
    /** The caller's answers for a graph, kept until it is to be asked again. */
    private arrowPlan: {graph: LineGraph; plan: ArrowPlan} | null = null;
    /** The arrows of the mesh on screen, placed again when it or what they show changes. */
    private arrowMesh: ArrowMesh | null = null;
    private arrowsUploaded = false;
    private arrowBuffers: {vertices: WebGLBuffer; indices: WebGLBuffer} | null = null;
    private arrowPrograms = new Map<string, ArrowProgram | null>();
    private cull: boolean;
    private cullMargin: number;
    private useWorker: boolean;
    private onBuild: ((info: LaneBuildInfo) => void) | null;
    private builds = 0;
    private fullFeatures: {graph: LineGraph; key: string; fc: GeoJSON.FeatureCollection} | null = null;
    /** By cache key, so repeat calls share one request. */
    private fullPending = new Map<string, Promise<GeoJSON.FeatureCollection>>();
    /** Bumped by every setter a full-extent answer depends on, so one asked before it is not kept. */
    private generation = 0;
    private highlight: string[] = [];
    private highlightStyle: ResolvedHighlight | null = null;
    /** Each group's bright split, kept until the mesh or the highlight changes. */
    private brightSplit: {mesh: Mesh; style: ResolvedHighlight; groups: (RunSplit | null)[]} | null = null;
    /** The ids of the routes drawn in more than one tier, kept until the mesh changes (see `OWN_SOFT`). */
    private ownIds: {mesh: Mesh; graph: LineGraph; ids: Map<string, number>; cased: boolean} | null = null;
    private timings = {layoutMs: 0, meshMs: 0, renderThreadMs: 0, fadeMs: 0, fadeReadMs: 0};
    /** What starting the newest mesh's fade cost this thread, and what reading the phase cost, ms. */
    private fadeMs = 0;
    private fadeReadMs = 0;
    /** The depth MapLibre gave this layer for the frame being drawn. */
    private depthBase = 1 - DEPTH_GAP;
    /** The layer's index in the style when `depthBase` was read, or -1. */
    private depthPlace = -1;

    constructor(opts: LaneLayerOptions) {
        this.id = opts.id;
        this.graph = opts.graph;
        // Refused here so a bad option does not surface inside MapLibre's render loop.
        requireGraph(opts.graph);
        requireSizesFunction(opts.sizes);
        this.sizes = opts.sizes;
        this.opacity = Math.max(0, Math.min(1, finite('opacity', opts.opacity ?? 1)));
        this.zoomEpsilon = opts.zoomEpsilon ?? 0.25;
        this.smooth = opts.smooth ?? true;
        this.openFolds = opts.openFolds ?? true;
        this.laneStyle = opts.laneStyle ?? null;
        this.arrows = opts.arrows ? resolveArrows(opts.arrows) : null;
        this.arrowsFor = opts.arrowsFor ?? null;
        this.cull = opts.cull ?? true;
        this.cullMargin = opts.cullMargin ?? 0.5;
        this.useWorker = opts.worker ?? true;
        this.onBuild = opts.onBuild ?? null;
        this.restBuild = opts.restBuild ?? false;
        this.restDelay = Math.max(0, finite('restDelay', opts.restDelay ?? 60));
        this.dashFade = Math.max(0, finite('dashFade', opts.dashFade ?? 0));
        const casingCss = opts.casingColor === undefined ? '#333333' : opts.casingColor;
        this.casing = casingCss === null ? null : rgba(parseColor(casingCss));
        this.computeOrigin();
    }

    /** Replace the graph (e.g. after re-ordering or filtering routes). */
    setGraph(graph: LineGraph): void {
        requireGraph(graph);
        this.graph = graph;
        this.generation++;
        this.layoutCache.clear();
        this.meshCache.clear();
        this.fullFeatures = null;
        this.fullPending.clear();
        this.closeSession();
        this.session = nextSession++;
        this.sentGraph = false;
        this.looksDirty = true;
        // The same graph object is asked about again. Another graph's plan is dropped when
        // its lanes land; until then the old lanes keep the arrows they were asked for.
        if (this.arrowPlan?.graph === graph) this.arrowPlan = null;
        this.computeOrigin();
        this.dirty = true;
        this.map?.triggerRepaint();
    }

    /** Change the sizes per zoom (see `LaneLayerOptions.sizes`). */
    setSizes(sizes: SizesAtZoom): void {
        requireSizesFunction(sizes);
        this.sizes = sizes;
        this.generation++;
        this.fullFeatures = null;
        this.fullPending.clear();
        this.dirty = true;
        this.map?.triggerRepaint();
    }

    /** Restyle the direction arrows, or with null turn them off. The lanes are not rebuilt. */
    setArrows(arrows: ArrowOptions | null): void {
        this.arrows = arrows ? resolveArrows(arrows) : null;
        this.arrowMesh = null;
        this.map?.triggerRepaint();
    }

    /**
     * Change or remove the function that says which edges have arrows. It is asked again for
     * every edge, also when it is the function already set: what it reads may have changed.
     * The lanes are not rebuilt.
     */
    setArrowsFor(arrowsFor: ArrowsFor | null): void {
        this.arrowsFor = arrowsFor;
        this.arrowPlan = null;
        this.arrowMesh = null;
        this.map?.triggerRepaint();
    }

    /** The arrows of the mesh on screen: those of the built area, not only of the viewport. */
    getArrows(): Arrow[] {
        return this.placedArrows()?.arrows ?? [];
    }

    private placedArrows(): ArrowMesh | null {
        const frame = this.builtWith;
        if (!this.arrows || !this.arrowsFor || !frame || !this.built) return null;
        if (!this.arrowMesh) {
            const layout = this.getLayout();
            if (!layout) return null;
            if (this.arrowPlan?.graph !== frame.graph) {
                // After `setGraph`, the lanes on screen are the old graph's until the new ones
                // are built. The function is the caller's for the graph now set, so it is not
                // asked about that old graph's edges: no arrows until the new lanes land.
                if (frame.graph !== this.graph) return null;
                let plan: ArrowPlan;
                try {
                    plan = planArrows(frame.graph, this.arrowsFor);
                } catch (err) {
                    // This runs in the middle of a frame. Thrown on, the error would leave
                    // the GL state half set for MapLibre's next layer, on every frame.
                    console.error('maplibre-gl-lanes: `arrowsFor` threw, so no arrows are drawn:', err);
                    plan = new Map();
                }
                this.arrowPlan = {graph: frame.graph, plan};
            }
            const place = (style: ResolvedArrows) => placeArrows(layout.paths, frame.graph, this.arrowPlan!.plan, style, {
                zoom: this.built!.zoom, scale: layout.scale, origin: frame.origin, unitsPerMercator: frame.unitsPerMercator,
            });
            try {
                this.arrowMesh = place(this.arrows);
            } catch (err) {
                // The caller's `size` function runs in there, in the middle of a frame, as
                // `arrowsFor` does above. A size of 0 from here on keeps it from being called,
                // and reported, again on every build until `setArrows`.
                console.error('maplibre-gl-lanes: the arrow `size` function threw, so no arrows are drawn:', err);
                this.arrows = {...this.arrows, size: () => 0};
                this.arrowMesh = place(this.arrows);
            }
            this.arrowsUploaded = false;
        }
        return this.arrowMesh;
    }

    /** Change or remove the per-edge styling (see `LaneLayerOptions.laneStyle`). */
    setLaneStyle(laneStyle: LaneStyle | null): void {
        this.laneStyle = laneStyle;
        this.generation++;
        // The caches key on the function, and the same function may now answer differently.
        this.layoutCache.clear();
        this.meshCache.clear();
        this.fullFeatures = null;
        this.fullPending.clear();
        this.looksDirty = true;
        this.dirty = true;
        this.map?.triggerRepaint();
    }

    /** Change the opacity of the whole layer, 0 to 1, without a rebuild. */
    setOpacity(opacity: number): void {
        this.opacity = Math.max(0, Math.min(1, finite('opacity', opacity)));
        this.map?.triggerRepaint();
    }

    /** Change the casing color (see `LaneLayerOptions.casingColor`); null removes the casing. */
    setCasingColor(css: string | null): void {
        this.casing = css === null ? null : rgba(parseColor(css));
        this.map?.triggerRepaint();
    }

    /**
     * Lift one route, or several: their lanes are drawn last, with a halo
     * and an outline, and the rest can be dimmed. It draws inside this
     * layer, so layers above it cover it. Pass null, or an empty list, to
     * clear.
     */
    setHighlight(route: string | string[] | null, style: HighlightStyle = {}): void {
        this.highlight = route === null ? [] : typeof route === 'string' ? [route] : [...route];
        this.highlightStyle = this.highlight.length === 0 ? null : {
            halo: style.halo === null ? null : rgba(parseColor(style.halo ?? '#ffb700')),
            haloWidth: style.haloWidth ?? 4,
            haloBlur: style.haloBlur ?? 3,
            outline: style.outline === null ? null : rgba(parseColor(style.outline ?? '#000000')),
            outlineWidth: style.outlineWidth ?? 1.5,
            dim: style.dim ?? 1,
            bright: new Set(style.bright ?? []),
        };
        this.map?.triggerRepaint();
    }

    /** The highlighted routes, in the order they were given; empty when none. */
    getHighlight(): string[] {
        return [...this.highlight];
    }

    /** Change the dash fade, ms; 0 snaps. A fade under way keeps its own length. */
    setDashFade(ms: number): void {
        this.dashFade = Math.max(0, finite('dashFade', ms));
    }

    /**
     * Whether a rest build is still to come: `restBuild` is on and the last build is for another
     * zoom than the map's. It lands, with `onBuild`, once the zoom holds still.
     */
    restBuildPending(): boolean {
        return this.restBuild && !!this.map && !!this.built && Math.abs(this.built.zoom - this.map.getZoom()) > 1e-9;
    }

    private zoomMoved(): void {
        this.restPending = false;
        this.zoomAtRest = false;
        if (this.restTimer !== null) clearTimeout(this.restTimer);
        // A wheel zoom holds its moveend some 200 ms past its last frame; an ease or a pinch
        // ends with moveend in the frame of its last zoom, where the timer has not yet run.
        this.restTimer = setTimeout(() => this.zoomSettled(), this.restDelay);
    }

    private zoomSettled(): void {
        if (this.restTimer !== null) clearTimeout(this.restTimer);
        this.restTimer = null;
        this.zoomAtRest = true;
        if (!this.restBuildPending()) return;
        this.restPending = true;
        this.map!.triggerRepaint();
    }

    /**
     * What the last build covers, without its geometry. Cheap enough to call
     * every frame, unlike `getLayout`.
     */
    getBuildInfo(): LaneBuildInfo | null {
        const l = this.layout ?? this.packed;
        return l ? {build: this.builds, zoom: l.zoom, bounds: l.bounds, stats: l.stats, timings: this.timings} : null;
    }

    /**
     * Listen for finished builds; refresh sources derived from
     * `laneFeatures` here, not on `idle`, which can arrive before a worker
     * build. One listener, which this replaces; null clears it.
     */
    setOnBuild(listener: ((info: LaneBuildInfo) => void) | null): void {
        this.onBuild = listener;
    }

    /**
     * The lane geometry of the last build, in world pixels at `layout.zoom`.
     * The first call after a worker build unpacks it, so do not call it
     * every frame.
     */
    getLayout(): Layout | null {
        if (this.layout) return this.layout;
        const p = this.packed;
        if (!p) return null;
        this.layout = {
            zoom: p.zoom, scale: p.scale, paths: unpackPaths(p.paths), drawOrder: p.drawOrder,
            bounds: p.bounds, mergedEdges: p.mergedEdges, stats: p.stats,
        };
        return this.layout;
    }

    /**
     * Lane geometry as GeoJSON LineStrings, one per lane piece, with
     * properties `route`, `name`, `color`, `direction`, `kind`, `edge`,
     * `lanes`, `routes` and the graph's `uniformProperties` (see
     * docs/api.md). Lane positions depend on the zoom and on the build,
     * so refresh on `moveend` and from `setOnBuild`.
     */
    laneFeatures(opts: LaneFeatureOptions = {}): GeoJSON.FeatureCollection {
        if (opts.extent === 'full') return this.fullLaneFeatures(opts);
        const layout = this.getLayout();
        const features: GeoJSON.Feature[] = [];
        if (!layout) return {type: 'FeatureCollection', features};
        const z = opts.zoom ?? this.map?.getZoom() ?? layout.zoom;
        const only = opts.routes ? new Set(opts.routes) : null;
        const {scale} = layout;
        const nowScale = 512 * Math.pow(2, z);
        for (const p of layout.paths) {
            if (only && !only.has(p.route)) continue;
            const coords: [number, number][] = [];
            for (let i = 0; i < p.coords.length; i += 2) {
                const x = (p.anchors[i] + (p.coords[i] - p.anchors[i]) * (scale / nowScale)) / scale;
                const y = (p.anchors[i + 1] + (p.coords[i + 1] - p.anchors[i + 1]) * (scale / nowScale)) / scale;
                coords.push([x * 360 - 180, (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI]);
            }
            if (coords.length < 2) continue;
            features.push(this.laneFeature(p, coords, this.builtWith?.graph ?? this.graph));
        }
        return {type: 'FeatureCollection', features};
    }

    /**
     * `laneFeatures` with `extent: 'full'` laid out in the worker. Without a
     * worker, or for the built extent, it resolves with `laneFeatures`.
     */
    laneFeaturesAsync(opts: LaneFeatureOptions = {}): Promise<GeoJSON.FeatureCollection> {
        if (opts.extent !== 'full' || !this.useWorker) return Promise.resolve(this.laneFeatures(opts));
        const z = opts.zoom ?? this.map?.getZoom() ?? this.built?.zoom ?? 0;
        const routes = opts.routes ? [...opts.routes].sort() : null;
        const key = `${z}|${routes ? routes.join('\0') : '*'}`;
        const cached = this.fullFeatures;
        if (cached && cached.graph === this.graph && cached.key === key) return Promise.resolve(cached.fc);
        const waiting = this.fullPending.get(key);
        if (waiting) return waiting;
        const wanted = this.requestFullFeatures(z, routes, key);
        this.fullPending.set(key, wanted);
        // A setter may have cleared this entry and a newer request taken the key.
        const settle = () => {
            if (this.fullPending.get(key) === wanted) this.fullPending.delete(key);
        };
        void wanted.then(settle, settle);
        return wanted;
    }

    private async requestFullFeatures(z: number, routes: string[] | null, key: string): Promise<GeoJSON.FeatureCollection> {
        let graph = this.graph;
        let generation = this.generation;
        // A second try covers a worker that lost the graph, or a graph or style replaced meanwhile.
        for (let attempt = 0; attempt < 2; attempt++) {
            const req = this.layoutRequest(z, null, 'full', routes);
            const sent = sendToWorker<LayoutResponse>(req);
            if (!sent) {
                this.unsent(req);
                break;
            }
            const res = await sent;
            if (res.needGraph) {
                this.sentGraph = false;
                continue;
            }
            if (res.error) {
                console.warn('maplibre-gl-lanes: lane features in the worker failed, building on this thread:', res.error);
                break;
            }
            if (res.session !== this.session || graph !== this.graph || generation !== this.generation) {
                graph = this.graph;
                generation = this.generation;
                continue;
            }
            const fc = this.featureCollection(unpackPaths(res.paths), res.scale, graph);
            this.fullFeatures = {graph, key, fc};
            return fc;
        }
        return this.fullLaneFeatures({zoom: z, routes: routes ?? undefined, extent: 'full'});
    }

    private laneFeature(p: LanePath, coords: [number, number][], graph: LineGraph): GeoJSON.Feature {
        const meta = graph.routes.get(p.route);
        const edge = p.edge;
        const e = graph.edges[edge];
        if (p.travel === -1) coords.reverse();
        const properties: GeoJSON.GeoJsonProperties = {
            ...e?.properties,
            route: p.route,
            name: meta?.name ?? p.route,
            color: p.look.color,
            direction: p.travel === 0 ? 0 : 1,
            kind: p.kind,
            edge,
            lanes: e?.routes.length ?? 1,
            routes: e ? (e.order.length === e.routes.length ? e.order : e.routes).slice() : [p.route],
        };
        return {type: 'Feature', geometry: {type: 'LineString', coordinates: coords}, properties};
    }

    private fullLaneFeatures(opts: LaneFeatureOptions): GeoJSON.FeatureCollection {
        const z = opts.zoom ?? this.map?.getZoom() ?? this.built?.zoom ?? 0;
        const routes = opts.routes ? [...opts.routes].sort() : null;
        const key = `${z}|${routes ? routes.join('\0') : '*'}`;
        const cached = this.fullFeatures;
        if (cached && cached.graph === this.graph && cached.key === key) return cached.fc;
        const layout = layoutAtZoom(this.graph, z, this.sizes, {smooth: this.smooth, openFolds: this.openFolds, routes: routes ?? undefined, laneStyle: this.laneStyle ?? undefined});
        const fc = this.featureCollection(layout.paths, layout.scale, this.graph);
        this.fullFeatures = {graph: this.graph, key, fc};
        return fc;
    }

    private featureCollection(paths: LanePath[], scale: number, graph: LineGraph): GeoJSON.FeatureCollection {
        const features: GeoJSON.Feature[] = [];
        for (const p of paths) {
            const coords: [number, number][] = [];
            for (let i = 0; i < p.coords.length; i += 2) {
                const x = p.coords[i] / scale;
                const y = p.coords[i + 1] / scale;
                coords.push([x * 360 - 180, (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI]);
            }
            if (coords.length < 2) continue;
            features.push(this.laneFeature(p, coords, graph));
        }
        return {type: 'FeatureCollection', features};
    }

    /**
     * The lane nearest to a screen point, within `tolerancePx` (default 6),
     * or null. Only the last build is searched.
     */
    queryLane(point: {x: number; y: number}, tolerancePx = 6): LaneHit | null {
        if (!this.map) return null;
        const lngLat = this.map.unproject([point.x, point.y]);
        return this.queryLaneAt([lngLat.lng, lngLat.lat], this.map.getZoom(), tolerancePx);
    }

    /** `queryLane` for a geographic point, with the zoom that sets the pixel tolerance. */
    queryLaneAt(lngLat: [number, number], zoom: number, tolerancePx = 6): LaneHit | null {
        const layout = this.getLayout();
        if (!layout) return null;
        const merc = lngLatToMercator(lngLat[0], lngLat[1]);
        const nowScale = 512 * Math.pow(2, zoom);
        const px: [number, number] = [merc[0] * nowScale, merc[1] * nowScale];
        const ratio = layout.scale / nowScale;
        let best: LanePath | null = null;
        let bestD2 = tolerancePx * tolerancePx;
        let bestX = 0, bestY = 0;
        for (const p of layout.paths) {
            const c = p.coords, a = p.anchors;
            let prevX = 0, prevY = 0;
            for (let i = 0; i < c.length; i += 2) {
                const x = a[i] / ratio + (c[i] - a[i]);
                const y = a[i + 1] / ratio + (c[i + 1] - a[i + 1]);
                if (i > 0) {
                    const [d2, cx, cy] = segNearest(px[0], px[1], prevX, prevY, x, y);
                    if (d2 < bestD2) {
                        bestD2 = d2;
                        best = p;
                        bestX = cx;
                        bestY = cy;
                    }
                }
                prevX = x;
                prevY = y;
            }
        }
        if (!best) return null;
        const edgeId = best.edge;
        const graph = this.builtWith?.graph ?? this.graph;
        const e = graph.edges[edgeId];
        return {
            route: best.route,
            name: graph.routes.get(best.route)?.name,
            distancePx: Math.sqrt(bestD2),
            lngLat: mercatorToLngLat(bestX / nowScale, bestY / nowScale),
            kind: best.kind,
            edge: edgeId,
            routes: e ? (e.order.length === e.routes.length ? e.order : e.routes).slice() : [best.route],
            properties: e?.properties ?? {},
        };
    }

    private dashColor(css: string): Float32Array {
        let c = dashColorCache.get(css);
        if (!c) dashColorCache.set(css, (c = rgba(parseColor(css))));
        return c;
    }

    private computeOrigin(): void {
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const node of this.graph.nodes) {
            // `filterGraph` keeps the nodes of the routes it hides, with nothing at them: sized
            // to those, a few routes of a wide graph would get the wide graph's coarse tile.
            if (!node.ports.length) continue;
            if (node.x < minX) minX = node.x;
            if (node.x > maxX) maxX = node.x;
            if (node.y < minY) minY = node.y;
            if (node.y > maxY) maxY = node.y;
        }
        if (!Number.isFinite(minX)) {
            this.tile = {z: 0, x: 0, y: 0};
            this.origin = [0, 0];
            this.unitsPerMercator = EXTENT;
            return;
        }
        // The tile is sized to the graph, not chosen to contain it: anchors may run past its far
        // edge, which the projection extends linearly. A float32 anchor rounds in proportion to
        // its size in tile units, so a containing tile, which is z0 for a graph across lon 0 or
        // the equator, put lanes 16 px off at z20.
        const span = Math.max(maxX - minX, maxY - minY);
        const z = span > 0 ? Math.max(0, Math.min(22, Math.floor(-Math.log2(span)))) : 22;
        const n = Math.pow(2, z);
        this.tile = {z, x: Math.min(n - 1, Math.floor(minX * n)), y: Math.min(n - 1, Math.floor(minY * n))};
        this.origin = [this.tile.x / n, this.tile.y / n];
        this.unitsPerMercator = EXTENT * n;
    }

    onAdd(map: LaneMap, anyGl: AnyGlContext): void {
        // MapLibre calls onRemove from removeLayer only: setStyle and map.remove drop the style
        // without it, and the layer comes back here still holding the last context's buffers,
        // which its vertex arrays would go on reading.
        if (this.map) this.onRemove(this.map, anyGl);
        // MapLibre 5.x can still hand over WebGL1 on very old browsers.
        if (!isWebGL2(anyGl)) {
            console.error('maplibre-gl-lanes: this map has a WebGL1 context; the lane layer needs WebGL2 and will not draw.');
            this.map = map;
            return;
        }
        const gl = anyGl;
        this.map = map;
        this.gl = gl;
        const share = offscreens.get(gl);
        if (share) share.users++;
        else {
            const made: OffscreenShare = {users: 1, target: null, composite: undefined, refused: null, onLost: () => {
                made.target = null;
                made.composite = undefined;
                made.refused = null;
            }};
            offscreens.set(gl, made);
            (gl.canvas as HTMLCanvasElement).addEventListener?.('webglcontextlost', made.onLost);
        }
        if (map.getTerrain()) {
            console.warn('maplibre-gl-lanes: 3D terrain is enabled; lanes are drawn at ' +
                'sea level and will be hidden under raised terrain.');
        }
        this.vbo = gl.createBuffer();
        this.cbo = gl.createBuffer();
        this.ibo = gl.createBuffer();
        this.obo = gl.createBuffer();
        this.dirty = true;
        if (this.restBuild && map.on) {
            map.on('zoom', this.onZoomEvent);
            map.on('moveend', this.onMoveEnd);
        }
    }

    onRemove(map: LaneMap, anyGl: AnyGlContext): void {
        map.off?.('zoom', this.onZoomEvent);
        map.off?.('moveend', this.onMoveEnd);
        if (this.restTimer !== null) clearTimeout(this.restTimer);
        this.restTimer = null;
        this.restPending = false;
        this.zoomAtRest = false;
        this.fade = null;
        const gl = this.gl;
        if (!gl) {
            this.map = null;
            return;
        }
        void anyGl;
        for (const p of this.programs.values()) {
            if (!p) continue;
            gl.deleteProgram(p.program);
            gl.deleteVertexArray(p.vao);
        }
        this.programs.clear();
        for (const b of [this.vbo, this.cbo, this.ibo, this.obo]) if (b) gl.deleteBuffer(b);
        this.vbo = this.cbo = this.ibo = this.obo = null;
        for (const p of this.arrowPrograms.values()) {
            if (!p) continue;
            gl.deleteProgram(p.program);
            gl.deleteVertexArray(p.vao);
        }
        this.arrowPrograms.clear();
        if (this.arrowBuffers) for (const b of Object.values(this.arrowBuffers)) gl.deleteBuffer(b);
        this.arrowBuffers = null;
        const share = offscreens.get(gl);
        if (share && --share.users <= 0) {
            if (share.target) releaseOffscreen(gl, share.target);
            if (share.composite) {
                gl.deleteProgram(share.composite.program);
                gl.deleteVertexArray(share.composite.vao);
            }
            (gl.canvas as HTMLCanvasElement).removeEventListener?.('webglcontextlost', share.onLost);
            offscreens.delete(gl);
        }
        this.layoutCache.clear();
        this.meshCache.clear();
        this.closeSession();
        this.mesh = null;
        this.map = null;
        this.gl = null;
        // The depth is read again: the same place in another style or map is another depth.
        this.depthPlace = -1;
    }

    /** A failure is logged once and draws nothing, rather than throwing every frame. */
    private programFor(gl: WebGL2RenderingContext, shaderData: CustomRenderMethodInput['shaderData'], kind: ShaderVariant): ProgramEntry | null {
        const name = `${shaderData.variantName}/${kind}`;
        if (this.programs.has(name)) return this.programs.get(name)!;
        let entry = null;
        try {
            entry = this.buildProgram(gl, shaderData, kind);
        } catch (err) {
            console.error(`maplibre-gl-lanes: lanes will not draw in the ${shaderData.variantName} projection:`, err);
        }
        this.programs.set(name, entry);
        return entry;
    }

    private buildProgram(gl: WebGL2RenderingContext, shaderData: CustomRenderMethodInput['shaderData'], kind: ShaderVariant): ProgramEntry {
        const vsSource = `#version 300 es\nprecision highp float;\n${shaderData.vertexShaderPrelude}\n${shaderData.define}\n${VERTEX_SHADER_BODY}`;
        const fsSource = fragmentSource(shaderData.define, kind);
        const vs = compile(gl, gl.VERTEX_SHADER, vsSource);
        const fs = compile(gl, gl.FRAGMENT_SHADER, fsSource);
        const program = gl.createProgram()!;
        gl.attachShader(program, vs);
        gl.attachShader(program, fs);
        gl.linkProgram(program);
        gl.deleteShader(vs);
        gl.deleteShader(fs);
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
            const log = gl.getProgramInfoLog(program);
            gl.deleteProgram(program);
            throw new Error(`program link failed: ${log}`);
        }
        const uniforms: Record<string, WebGLUniformLocation | null> = {};
        for (const u of ['u_units_per_px', 'u_outset', 'u_trim', 'u_blur', 'u_override', 'u_opacity', 'u_dash', 'u_cap', 'u_dash_grow', 'u_along_scale', 'u_cover',
            'u_dash_old', 'u_along_scale_old', 'u_fade',
            'u_projection_matrix', 'u_projection_tile_mercator_coords', 'u_projection_clipping_plane', 'u_projection_transition', 'u_projection_fallback_matrix']) {
            uniforms[u] = gl.getUniformLocation(program, u);
        }
        const vao = gl.createVertexArray()!;
        gl.bindVertexArray(vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
        const stride = FLOATS_PER_VERTEX * 4;
        const attribs: [string, number, number][] = [['a_anchor', 0, 2], ['a_delta', 8, 2], ['a_extrude', 16, 2], ['a_normal', 24, 2], ['a_along', 32, 1], ['a_trim', 36, 1]];
        for (const [name, offset, size] of attribs) {
            const loc = gl.getAttribLocation(program, name);
            if (loc < 0) continue;
            gl.enableVertexAttribArray(loc);
            gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride, offset);
        }
        const aCol = gl.getAttribLocation(program, 'a_color');
        gl.bindBuffer(gl.ARRAY_BUFFER, this.cbo);
        gl.enableVertexAttribArray(aCol);
        gl.vertexAttribPointer(aCol, 4, gl.UNSIGNED_BYTE, true, 4, 0);
        // Enabled only while a fade is under way; the constant [0, 0] reads as no match.
        const alongOld = gl.getAttribLocation(program, 'a_along_old');
        if (alongOld >= 0) {
            gl.bindBuffer(gl.ARRAY_BUFFER, this.obo);
            gl.vertexAttribPointer(alongOld, 2, gl.FLOAT, false, 8, 0);
        }
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo);
        gl.bindVertexArray(null);
        return {program, vao, uniforms, alongOld};
    }

    private viewBounds(): Bounds | null {
        if (!this.cull || !this.map) return null;
        const b = this.map.getBounds();
        const sw = lngLatToMercator(b.getWest(), b.getSouth());
        const ne = lngLatToMercator(b.getEast(), b.getNorth());
        const minX = Math.min(sw[0], ne[0]), maxX = Math.max(sw[0], ne[0]);
        const minY = Math.min(sw[1], ne[1]), maxY = Math.max(sw[1], ne[1]);
        // A view that reaches a pole is infinitely tall, and infinity times a margin of 0 is NaN,
        // which no edge is inside.
        const mx = this.cullMargin ? (maxX - minX) * this.cullMargin : 0;
        const my = this.cullMargin ? (maxY - minY) * this.cullMargin : 0;
        return {minX: minX - mx, minY: minY - my, maxX: maxX + mx, maxY: maxY + my};
    }

    private viewInside(built: Bounds | null): boolean {
        if (!built) return true;
        const b = this.map!.getBounds();
        const sw = lngLatToMercator(b.getWest(), b.getSouth());
        const ne = lngLatToMercator(b.getEast(), b.getNorth());
        return Math.min(sw[0], ne[0]) >= built.minX && Math.max(sw[0], ne[0]) <= built.maxX &&
            Math.min(sw[1], ne[1]) >= built.minY && Math.max(sw[1], ne[1]) <= built.maxY;
    }

    private serves(build: {zoom: number; bounds: Bounds | null}, zoom: number): boolean {
        const dz = zoom - build.zoom;
        return dz >= -this.zoomEpsilon && dz <= 2 * this.zoomEpsilon && this.viewInside(build.bounds);
    }

    /**
     * Only one build is ever in flight: a pan that outruns the worker asks
     * again once its answer lands, rather than queueing a request per frame.
     */
    private rebuild(zoom: number): void {
        if (this.inFlight) return;
        const bounds = this.viewBounds();
        if (this.useWorker && this.sendLayout(zoom, bounds)) {
            this.dirty = false;
            return;
        }
        const from = this.fadeSource(zoom, true);
        const t0 = performance.now();
        const layout = layoutAtZoom(this.graph, zoom, this.sizes, {bounds, smooth: this.smooth, openFolds: this.openFolds, laneStyle: this.laneStyle ?? undefined, cache: this.layoutCache});
        const t1 = performance.now();
        // A view into buffers the cache reuses: upload now, never read again.
        const {width, casingWidth} = checkedSizes(this.sizes, zoom);
        const mesh = tessellate(layout.paths, {scale: layout.scale, origin: this.origin, unitsPerMercator: this.unitsPerMercator, drawOrder: layout.drawOrder, width, casingWidth, cache: this.meshCache});
        const t2 = performance.now();
        this.upload(mesh);
        this.fadeReadMs = 0;
        this.startFade(from, zoom, (f) => {
            const t = performance.now();
            const along = f.paths ? alongFromSource(mesh, {paths: f.paths, zoom: f.zoom, scale: f.scale}, zoom, this.origin, this.unitsPerMercator) : null;
            this.fadeReadMs = performance.now() - t;
            return along;
        });
        this.layout = layout;
        this.packed = null;
        this.built = {zoom, bounds, width, request: null};
        this.dirty = false;
        this.timings = {layoutMs: t1 - t0, meshMs: t2 - t1, renderThreadMs: performance.now() - t0, fadeMs: this.fadeMs, fadeReadMs: this.fadeReadMs};
        this.finished();
    }

    private layoutRequest(zoom: number, bounds: Bounds | null, extent: 'built' | 'full', routes?: string[] | null): LayoutRequest {
        const req: LayoutRequest = {
            kind: 'layout', id: nextRequestId(), session: this.session, zoom, style: checkedSizes(this.sizes, zoom),
            smooth: this.smooth, openFolds: this.openFolds, bounds, extent,
        };
        if (routes) req.routes = routes;
        if (!this.sentGraph) {
            req.graph = toTransfer(this.graph);
            req.origin = this.origin;
            req.unitsPerMercator = this.unitsPerMercator;
            // A fresh session starts without looks, so they go with the graph.
            this.looksDirty = true;
            this.sentGraph = true;
        }
        if (this.looksDirty) {
            req.looks = this.lookTable();
            this.looksDirty = false;
        }
        return req;
    }

    private unsent(req: LayoutRequest): void {
        if (req.graph) this.sentGraph = false;
        if (req.looks !== undefined) this.looksDirty = true;
    }

    private sendLayout(zoom: number, bounds: Bounds | null): boolean {
        const req = this.layoutRequest(zoom, bounds, 'built');
        if (this.dashFade) req.keepPhase = true;
        if (this.dashFade || this.fade) {
            const from = this.fadeCandidates(zoom);
            if (from.length) req.fadeFrom = from;
        }
        const sent = sendToWorker<LayoutResponse>(req);
        if (!sent) {
            // Stay on this thread rather than serialize the graph on every rebuild.
            this.unsent(req);
            this.useWorker = false;
            return false;
        }
        this.inFlight = {id: req.id};
        sent.then((res) => this.onLayout(res));
        return true;
    }

    private onLayout(res: LayoutResponse): void {
        if (!this.inFlight || res.id !== this.inFlight.id) return;
        this.inFlight = null;
        if (res.session !== this.session) {
            // Overtaken by a new graph; nothing else will ask again.
            this.dirty = true;
            this.map?.triggerRepaint();
            return;
        }
        if (res.needGraph) {
            this.sentGraph = false;
            this.dirty = true;
            this.map?.triggerRepaint();
            return;
        }
        if (res.error) {
            console.warn('maplibre-gl-lanes: layout in the worker failed, building on the main thread:', res.error);
            this.useWorker = false;
            this.dirty = true;
            this.map?.triggerRepaint();
            return;
        }
        if (this.dirty) {
            // Changed while in flight: the next frame asks again.
            this.map?.triggerRepaint();
            return;
        }
        if (!this.gl) return;
        const from = this.fadeSource(res.zoom, false);
        const t0 = performance.now();
        this.upload(res);
        this.fadeReadMs = res.fadeMs ?? 0;
        this.startFade(from, res.zoom, (f) => {
            const i = f.request === null || !res.fadeFrom ? -1 : res.fadeFrom.indexOf(f.request);
            return i < 0 ? null : res.along![i];
        });
        this.packed = res;
        this.layout = null;
        this.built = {zoom: res.zoom, bounds: res.bounds, width: checkedSizes(this.sizes, res.zoom).width, request: res.id};
        this.timings = {layoutMs: res.layoutMs, meshMs: res.meshMs, renderThreadMs: performance.now() - t0, fadeMs: this.fadeMs, fadeReadMs: this.fadeReadMs};
        this.finished();
        if (this.zoomAtRest && this.restBuildPending()) this.restPending = true;
        this.map?.triggerRepaint();
    }

    /** The listener runs in a microtask, never inside the render call. */
    private finished(): void {
        this.builds++;
        const listener = this.onBuild;
        if (!listener) return;
        const info = this.getBuildInfo()!;
        queueMicrotask(() => {
            if (this.map) listener(info);
        });
    }

    /** In the worker's reading order: edges, then each edge's routes. */
    private lookTable(): (LaneAppearance | null)[] | null {
        const laneStyle = this.laneStyle;
        if (!laneStyle) return null;
        const out: (LaneAppearance | null)[] = [];
        for (const e of this.graph.edges) for (const r of e.routes) out.push(laneStyle(e, r) ?? null);
        return out;
    }

    private closeSession(): void {
        this.fullPending.clear();
        this.inFlight = null;
        if (!this.sentGraph) return;
        this.sentGraph = false;
        sendToWorker({kind: 'dispose', id: nextRequestId(), session: this.session});
    }

    /**
     * What a build for `zoom` would fade from, and since when. Mid-fade, a build at the same zoom
     * (a pan) or one landing in the first half carries the fade on, from where it stands; one in
     * the second half fades afresh from the mesh on screen. Either way the pattern jumps by at most
     * half a fade. Null for no fade: none asked, nothing drawn yet, the same zoom, or a new graph,
     * whose mesh has its own tile. `withPaths` is for a build on this thread, which reads the phase
     * itself; a worker reads it from the build it kept.
     */
    private fadeSource(zoom: number, withPaths: boolean): Fade | null {
        if (!this.built || !this.builtWith || this.builtWith.graph !== this.graph) return null;
        const f = this.fade;
        // Before the test of `dashFade`: set to 0 mid-fade, it is for the fades to come.
        if (f && (this.built.zoom === zoom || (performance.now() - f.start) / f.duration < 0.5)) return f;
        if (!this.dashFade || this.built.zoom === zoom) return null;
        const layout = withPaths ? this.getLayout() : null;
        if (withPaths && !layout) return null;
        const from: FadeFrom = {
            zoom: this.built.zoom, width: this.built.width, request: this.built.request,
            scale: layout ? layout.scale : 512 * Math.pow(2, this.built.zoom), paths: layout ? layout.paths : null,
        };
        // NaN: a fresh fade, which starts once its phase is read, so a slow read does not eat into it.
        return {from, start: NaN, duration: this.dashFade};
    }

    /**
     * The builds a worker build for `zoom` may fade from, as `fadeSource` will choose when it
     * lands: the source of a fade under way, and the build on screen. Both are read when both may
     * be chosen, because which one depends on when the build lands.
     */
    private fadeCandidates(zoom: number): number[] {
        const out: number[] = [];
        if (!this.built || !this.builtWith || this.builtWith.graph !== this.graph) return out;
        const f = this.fade;
        if (f && f.from.request !== null) out.push(f.from.request);
        if (this.built.zoom !== zoom && this.built.request !== null && !out.includes(this.built.request)) out.push(this.built.request);
        return out;
    }

    /** `read` gives the fade's source phase per vertex of the new mesh, uploaded already. */
    private startFade(fade: Fade | null, zoom: number, read: (from: FadeFrom) => Float32Array | null): void {
        this.fade = null;
        this.fadeMs = 0;
        if (!fade || fade.from.zoom === zoom || !this.gl) return;
        const t0 = performance.now();
        const along = read(fade.from);
        if (!along) return;
        const gl = this.gl;
        gl.bindVertexArray(null);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.obo);
        gl.bufferData(gl.ARRAY_BUFFER, along, gl.DYNAMIC_DRAW);
        this.fade = Number.isNaN(fade.start) ? {...fade, start: performance.now()} : fade;
        this.fadeMs = performance.now() - t0;
    }

    private upload(mesh: Mesh): void {
        this.arrowMesh = null;
        const gl = this.gl!;
        // Between frames MapLibre's last VAO is still bound and would take the index buffer.
        gl.bindVertexArray(null);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
        gl.bufferData(gl.ARRAY_BUFFER, mesh.vertices, gl.DYNAMIC_DRAW);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.cbo);
        gl.bufferData(gl.ARRAY_BUFFER, mesh.colors, gl.DYNAMIC_DRAW);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.DYNAMIC_DRAW);
        this.mesh = mesh;
        // Both callers upload only builds of the current graph: onLayout drops other sessions.
        this.builtWith = {graph: this.graph, tile: this.tile, origin: this.origin, unitsPerMercator: this.unitsPerMercator};
    }

    render(anyGl: AnyGlContext, args: LaneRenderArgs): void {
        const gl = this.gl;
        if (!this.map || !this.vbo || !gl) return;
        void anyGl;
        const zoom = this.map.getZoom();
        if (this.restPending && this.built && this.built.zoom === zoom) this.restPending = false;
        if (this.dirty || !this.built || !this.serves(this.built, zoom) || this.restPending) this.rebuild(zoom);
        const mesh = this.mesh;
        const frame = this.builtWith;
        if (!mesh || !mesh.indexCount || !frame) return;

        // The uniforms are set through `shader`, which holds them for whichever of the
        // programs a draw then needs.
        const shader = this.shader;
        shader.begin(gl, (kind) => this.programFor(gl, args.shaderData, kind));
        if (!shader.use('solid')) return;
        // MapLibre 6 passes `getProjectionData`; 5.x has it on the transform.
        // Both read only `canonical` and `wrap`, so a literal tile id serves.
        const tileID = {canonical: frame.tile, wrap: 0};
        const pd: ProjectionData = args.getProjectionData
            ? args.getProjectionData({tileID, applyGlobeMatrix: true})
            : (this.map as unknown as {transform: {getProjectionData: (p: object) => ProjectionData}}).transform
                .getProjectionData({overscaledTileID: tileID, applyGlobeMatrix: true});
        const dpr = this.map.getPixelRatio();
        const style = checkedSizes(this.sizes, zoom);
        // Dashes are sized at the build zoom, as the mesh's distance along is,
        // or the pattern would slide as the zoom moved between rebuilds.
        const built = this.built ? this.built.zoom : zoom;
        const dashStyle = built === zoom ? style : checkedSizes(this.sizes, built);
        const alongScale = Math.pow(2, zoom - built);
        // On the globe MapLibre sizes the sphere so the map's center has Mercator's scale at this
        // zoom, and its prelude widens by 1 / cos(latitude) at each vertex. Its own line layer
        // divides by the same at the center (`transform.getPixelScale()`, not public), eased by
        // the same transition; without that, lanes at 60 N sat twice as far apart as asked.
        const centerLat = pd.projectionTransition > 0 && this.map.getCenter ? this.map.getCenter().lat : 0;
        const globeScale = 1 + (1 / Math.cos((centerLat * Math.PI) / 180) - 1) * pd.projectionTransition;
        const unitsPerPx = frame.unitsPerMercator / (512 * Math.pow(2, zoom)) / globeScale;

        shader.matrix('u_projection_matrix', pd.mainMatrix as Float32List);
        shader.matrix('u_projection_fallback_matrix', pd.fallbackMatrix as Float32List);
        shader.set4('u_projection_tile_mercator_coords', ...pd.tileMercatorCoords);
        shader.set4('u_projection_clipping_plane', ...pd.clippingPlane);
        shader.set1('u_projection_transition', pd.projectionTransition);
        shader.set1('u_units_per_px', unitsPerPx);
        shader.set1('u_along_scale', alongScale);
        shader.set1('u_blur', 1 / dpr);
        // A stretch stands in for a neighbor's casing to lie over its edge: with no casing drawn
        // it keeps its width.
        shader.set1('u_trim', this.casing ? 1 : 0);
        shader.set1('u_opacity', this.opacity);
        shader.set1('u_cover', COVER_ALL);
        // A fade belongs to the mesh it was read for, and ends on its own clock.
        let fade = this.fade;
        const fadeT = fade ? (performance.now() - fade.start) / fade.duration : 1;
        if (fade && !(fadeT < 1)) fade = this.fade = null;
        shader.fading(!!fade);
        shader.set1('u_fade', fade ? Math.max(0, fadeT) : 1);
        if (fade) shader.set1('u_along_scale_old', Math.pow(2, zoom - fade.from.zoom));
        // Every draw is set out from the depth MapLibre gave this layer, and restored to it. That
        // depth follows from the layer's place in the style, and reading it is a round trip to the
        // GPU process, so it is read again only when the place changes. Or when terrain comes or
        // goes: with terrain MapLibre draws every layer in order with the depth test off, the
        // range is what a 3D pass left, from 0, and kept after terrain went it would put the
        // lanes over every opaque layer above them.
        const order = this.map.getLayersOrder ? this.map.getLayersOrder().indexOf(this.id) : -1;
        const place = order < 0 ? -1 : order * 2 + (this.map.getTerrain() ? 1 : 0);
        if (place < 0 || place !== this.depthPlace) {
            const range = gl.getParameter(gl.DEPTH_RANGE) as Float32Array | null;
            this.depthBase = range ? range[0] : 1 - DEPTH_GAP;
            this.depthPlace = place;
        }
        this.depthAt(gl, 0);
        gl.enable(gl.DEPTH_TEST);
        gl.depthFunc(gl.LEQUAL);
        gl.depthMask(false);
        gl.disable(gl.STENCIL_TEST);
        gl.disable(gl.CULL_FACE);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

        const aa = 0.5 / dpr;
        // A run is one route's adjacent groups of one tier, drawn together: all their casings,
        // then all their fills, so pieces that lie side by side never show a seam. A highlighted
        // route is lifted out of the tiers and goes last, all its pieces as one run.
        shader.set2('u_dash', 0, 0);
        shader.set1('u_cap', 0);
        shader.set1('u_dash_grow', 0);
        const hl = this.highlightStyle;
        const liftedRuns: number[][] = [];
        const lifted = new Set<number>();
        if (hl) {
            for (const route of this.highlight) {
                const run: number[] = [];
                for (let gi = 0; gi < mesh.groupRoutes.length; gi++) if (mesh.groupRoutes[gi] === route && mesh.groups[gi][1]) run.push(gi);
                if (!run.length) continue;
                liftedRuns.push(run);
                for (const gi of run) lifted.add(gi);
            }
        }
        const runs: number[][] = [];
        for (let gi = 0, tier = -1, route = ''; gi < mesh.groupRoutes.length; gi++) {
            if (!mesh.groups[gi][1] || lifted.has(gi)) continue;
            if (mesh.groupTiers[gi] !== tier || mesh.groupRoutes[gi] !== route) runs.push([]);
            tier = mesh.groupTiers[gi];
            route = mesh.groupRoutes[gi];
            runs[runs.length - 1].push(gi);
        }
        // The dim follows the highlight, not the lifted route's presence in this build.
        const dimmed = !!hl && hl.dim < 1;
        const translucent = this.opacity < 1 || dimmed;
        // Only a casing that lets the map through needs blending once.
        let once = !!this.casing && (this.casing[3] < 1 || translucent);
        let marks = once || translucent;
        // A route in more than one tier must know its own fill under a casing, and under a fill
        // that would blend with it (see `OWN_SOFT`).
        const tiered = this.casing || translucent ? this.tieredRoutes(mesh) : null;
        let ids = tiered && tiered.ids.size && (translucent || tiered.cased) ? tiered.ids : null;
        // The marks and the ids need a buffer of the layer's own; without one the look blends as
        // it comes.
        const offscreen = marks || ids ? acquireOffscreen(gl) : null;
        if (!offscreen) {
            once = marks = false;
            ids = null;
        }
        let mapFramebuffer: WebGLFramebuffer | null = null;
        if (offscreen) {
            mapFramebuffer = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
            gl.bindFramebuffer(gl.FRAMEBUFFER, offscreen.target.framebuffer);
            // Depth 1 is no mark anywhere: every mark value lies nearer. A clear obeys the depth
            // mask, which MapLibre leaves off for a 2D layer.
            gl.clearColor(0, 0, 0, 0);
            gl.clearDepth(1);
            gl.depthMask(true);
            if (ids) {
                // Only ever with the layer's own buffer bound. MapLibre sets its own stencil
                // state again after a custom layer, and the test is off again before its
                // framebuffer comes back.
                gl.clearStencil(0);
                gl.stencilMask(0xff);
                gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
                gl.enable(gl.STENCIL_TEST);
                gl.stencilFunc(gl.ALWAYS, 0, 0xff);
                gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
            } else {
                gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
            }
            gl.depthMask(false);
        }
        const split = dimmed && hl!.bright.size > 0 ? this.splitFor(mesh, hl!) : null;
        const restOpacity = dimmed ? this.opacity * hl!.dim : this.opacity;
        const opacities = split ? {dimmed: restOpacity, bright: this.opacity, split} : null;
        if (dimmed) shader.set1('u_opacity', restOpacity);
        // A route's first run has nothing of its own under it, and its last nothing over it.
        const lastRun = new Map<string, number>();
        if (ids) for (let i = 0; i < runs.length; i++) lastRun.set(mesh.groupRoutes[runs[i][0]], i);
        const begun = new Set<string>();
        for (let i = 0; i < runs.length; i++) {
            const route = mesh.groupRoutes[runs[i][0]];
            const own = ids ? ids.get(route) ?? 0 : -1;
            const tiers = own > 0 ? (begun.has(route) ? OWN_BELOW : 0) | (lastRun.get(route) !== i ? OWN_ABOVE : 0) : 0;
            begun.add(route);
            // Only a run with bright pieces asks what its route draws over it (see `OWN_HOLD`).
            const above: number[] = [];
            if (split && tiers & OWN_ABOVE && runs[i].some((gi) => split[gi])) {
                for (let j = i + 1; j < runs.length; j++) if (mesh.groupRoutes[runs[j][0]] === route) above.push(...runs[j]);
            }
            this.drawRoute(gl, shader, runs[i], style, dashStyle, aa, once, marks, own, tiers, restOpacity, opacities, above);
        }
        if (hl && liftedRuns.length) {
            shader.set1('u_opacity', this.opacity);
            // A lifted route lies over every lane beside it, so its stretches keep their width.
            shader.set1('u_trim', 0);
            const outlineEdge = style.width / 2 + style.casingWidth + widthAt(hl.outlineWidth, zoom);
            // Every halo, then every outline, then the lanes, or one route's
            // halo would wash over the next lifted lane. Both clear the mark,
            // in a second draw without color, so the color stays under a layer above.
            // Under its own cap, so the outline of a lane with square dash caps ends square too
            // and their corners stay inside it.
            const liftGroup = (gi: number) => {
                shader.set1('u_cap', capOf(mesh.groupLooks[gi]));
                if (!shader.use(cutsDashes(mesh.groupLooks[gi]) ? 'ends' : 'solid')) return;
                gl.drawElements(gl.TRIANGLES, mesh.groups[gi][1], gl.UNSIGNED_INT, mesh.groups[gi][0] * 4);
            };
            const lift = () => {
                for (const gi of lifted) liftGroup(gi);
                if (!once) return;
                gl.depthFunc(gl.ALWAYS);
                gl.depthMask(true);
                this.depthAt(gl, DEPTH_CLEAR);
                gl.colorMask(false, false, false, false);
                for (const gi of lifted) liftGroup(gi);
                gl.colorMask(true, true, true, true);
                gl.depthMask(false);
                gl.depthFunc(gl.LEQUAL);
                this.depthAt(gl, 0);
            };
            if (hl.halo) {
                // The blur spans the fade, so the opaque core never doubles on overlap.
                shader.set1('u_blur', Math.max(1 / dpr, widthAt(hl.haloBlur, zoom)));
                shader.set1('u_outset', outlineEdge + widthAt(hl.haloWidth, zoom) + aa);
                shader.set4v('u_override', hl.halo);
                lift();
                shader.set1('u_blur', 1 / dpr);
            }
            if (hl.outline) {
                shader.set1('u_outset', outlineEdge + aa);
                shader.set4v('u_override', hl.outline);
                lift();
            }
            // A lifted route is drawn in one go, whatever tiers its pieces are in.
            for (const run of liftedRuns) this.drawRoute(gl, shader, run, style, dashStyle, aa, once, marks, ids ? 0 : -1, 0, this.opacity);
        }
        if (offscreen) {
            if (ids) gl.disable(gl.STENCIL_TEST);
            // The marks are cleared next frame anyway: a tiled GPU need not write them out.
            gl.invalidateFramebuffer(gl.FRAMEBUFFER, [gl.DEPTH_STENCIL_ATTACHMENT]);
            // Laid on the map once, at the layer's depth, under whatever MapLibre drew nearer.
            gl.bindFramebuffer(gl.FRAMEBUFFER, mapFramebuffer);
            gl.useProgram(offscreen.composite.program);
            gl.bindVertexArray(offscreen.composite.vao);
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, offscreen.target.color);
            gl.uniform1i(offscreen.composite.color, 0);
            gl.depthFunc(gl.LEQUAL);
            gl.depthMask(false);
            this.depthAt(gl, 0);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
        }
        this.drawArrows(gl, args.shaderData, pd, unitsPerPx, dpr);
        // As MapLibre set it, since the next layer may be another custom layer.
        gl.depthFunc(gl.LEQUAL);
        gl.depthMask(false);
        gl.depthRange(this.depthBase, this.depthBase);
        gl.bindVertexArray(null);
        if (fade) this.map.triggerRepaint();
    }

    /**
     * The arrows go over every lane, in one draw: each is a square whose fragments measure
     * their distance to the arrowhead's outline, so the halo follows it at one width with round
     * corners, and both edges are smooth at any size.
     */
    private drawArrows(gl: WebGL2RenderingContext, shaderData: CustomRenderMethodInput['shaderData'], pd: ProjectionData, unitsPerPx: number, dpr: number): void {
        const style = this.arrows;
        const mesh = this.placedArrows();
        if (!style || !mesh || !mesh.arrows.length) return;
        if (!this.arrowBuffers) {
            this.arrowBuffers = {vertices: gl.createBuffer()!, indices: gl.createBuffer()!};
            this.arrowsUploaded = false;
        }
        const buffers = this.arrowBuffers;
        if (!this.arrowsUploaded) {
            gl.bindVertexArray(null);
            gl.bindBuffer(gl.ARRAY_BUFFER, buffers.vertices);
            gl.bufferData(gl.ARRAY_BUFFER, mesh.vertices, gl.DYNAMIC_DRAW);
            gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buffers.indices);
            gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.DYNAMIC_DRAW);
            this.arrowsUploaded = true;
        }
        const name = shaderData.variantName;
        let entry = this.arrowPrograms.get(name);
        if (entry === undefined) {
            entry = null;
            try {
                entry = buildArrowProgram(gl, shaderData, buffers);
            } catch (err) {
                console.error(`maplibre-gl-lanes: arrows will not draw in the ${name} projection:`, err);
            }
            this.arrowPrograms.set(name, entry);
        }
        if (!entry) return;
        gl.useProgram(entry.program);
        const u = entry.uniforms;
        gl.uniformMatrix4fv(u.u_projection_matrix, false, pd.mainMatrix as Float32List);
        gl.uniformMatrix4fv(u.u_projection_fallback_matrix, false, pd.fallbackMatrix as Float32List);
        gl.uniform4f(u.u_projection_tile_mercator_coords, ...pd.tileMercatorCoords);
        gl.uniform4f(u.u_projection_clipping_plane, ...pd.clippingPlane);
        gl.uniform1f(u.u_projection_transition, pd.projectionTransition);
        gl.uniform1f(u.u_units_per_px, unitsPerPx);
        gl.uniform1f(u.u_size, mesh.size);
        gl.uniform1f(u.u_halo, style.haloWidth * mesh.size);
        gl.uniform4fv(u.u_fill, rgba(style.color));
        gl.uniform4fv(u.u_halo_color, rgba(style.haloColor));
        gl.uniform1f(u.u_blur, 1 / dpr);
        gl.uniform1f(u.u_opacity, this.opacity);
        gl.uniform4fv(u.u_shape, style.shape);
        gl.uniform1i(u.u_count, style.shape.length / 4);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.depthFunc(gl.LEQUAL);
        gl.depthMask(false);
        this.depthAt(gl, 0);
        gl.bindVertexArray(entry.vao);
        gl.drawElements(gl.TRIANGLES, mesh.indices.length, gl.UNSIGNED_INT, 0);
        gl.bindVertexArray(null);
    }

    /** Draw at an offset behind this layer's depth, in units of the gap (see `DEPTH_GAP`). */
    private depthAt(gl: WebGL2RenderingContext, offset: number): void {
        const d = this.depthBase + offset * DEPTH_GAP;
        gl.depthRange(d, d);
    }

    /** The id of every route with pieces in more than one tier, worked out once per mesh. */
    private tieredRoutes(mesh: Mesh): {ids: Map<string, number>; cased: boolean} {
        const graph = this.builtWith?.graph ?? this.graph;
        const cached = this.ownIds;
        if (cached && cached.mesh === mesh && cached.graph === graph) return cached;
        const ids = tieredRouteIds(mesh, graph);
        let cased = false;
        for (const route of ids.keys()) cased ||= graph.routes.get(route)?.casing !== false;
        this.ownIds = {mesh, graph, ids, cased};
        return this.ownIds;
    }

    /** The bright split of every group, worked out once per mesh and highlight. */
    private splitFor(mesh: Mesh, hl: ResolvedHighlight): (RunSplit | null)[] {
        const cached = this.brightSplit;
        if (cached && cached.mesh === mesh && cached.style === hl) return cached.groups;
        const groups: (RunSplit | null)[] = [];
        for (let gi = 0; gi < mesh.groups.length; gi++) {
            const ribbon = splitRanges(mesh.groups[gi], mesh.groupPieces[gi], hl.bright);
            const dots = splitRanges(mesh.groupDots[gi], mesh.groupDotPieces[gi], hl.bright);
            groups.push(ribbon.bright.length || dots.bright.length
                ? {dimmed: ribbon.dimmed, bright: ribbon.bright, dotsDimmed: dots.dimmed, dotsBright: dots.bright}
                : null);
        }
        this.brightSplit = {mesh, style: hl, groups};
        return groups;
    }

    /**
     * Every casing before any fill, or a group's casing would seam over its
     * neighbor's fill. `dashStyle` is in the mesh's build pixels.
     *
     * With `opacities`, the pieces on bright edges draw at full opacity in
     * the same passes as the rest of the route, so they keep its place in
     * the drawing order and its once-only casing. Their casings go after
     * the dimmed ones: where a bright cap reaches into a dimmed neighbor,
     * the neighbor's own casing already holds the mark, so a full-strength
     * casing never shows through the neighbor's translucent fill. Their
     * fills go last, so they cover the dimmed caps that reach into them.
     *
     * A translucent fill paints each pixel once (`DEPTH_FILL`), over all of
     * one side's groups, and the mark is cleared only after them, so a
     * connector meeting a lane of another look counts as one too. The groups
     * go last first, since the first full fragment keeps its pixel, so the
     * one on top stays the one on top.
     *
     * `own` is the route's id where its pieces are in more than one tier, 0
     * where they are not, and negative when no pixel is named this frame (see
     * `OWN_SOFT`). `tiers` says whether the route has runs before this one
     * (`OWN_BELOW`), whose fill this one's casing and fill must find, and
     * after it (`OWN_ABOVE`), which must find this one's. A bright fill
     * neither asks for its route's name nor leaves the whole one: it goes
     * over the dimmed caps of its own run, which the name cannot tell from a
     * lower tier's. So where the layer is translucent as well, two bright
     * pieces of one route in two tiers still blend twice where they overlap.
     *
     * `above` is the route's groups in later runs, given to a run with
     * bright pieces: their dimmed casings hold the mark against this run's
     * bright ones, as this run's own dimmed casings do (see `OWN_HOLD`).
     */
    private drawRoute(gl: WebGL2RenderingContext, shader: ShaderState, run: number[], style: {width: number; casingWidth: number}, dashStyle: {width: number}, aa: number, once: boolean,
        marks: boolean, own: number, tiers: number, opacity: number, opacities: {dimmed: number; bright: number; split: (RunSplit | null)[]} | null = null,
        above: number[] = []): void {
        const mesh = this.mesh!;
        const routes = (this.builtWith?.graph ?? this.graph).routes;
        const cased = (gi: number) => routes.get(mesh.groupRoutes[gi])?.casing !== false;
        const shows = (gi: number) => {
            const look = mesh.groupLooks[gi];
            return this.dashColor(look.color)[3] > 0 || (!!look.dashColor && this.dashColor(look.dashColor)[3] > 0);
        };
        const periodOf = (look: LaneLook): [number, number] =>
            look.dash ? [look.dash[0] * dashStyle.width, look.dash[1] * dashStyle.width] : [0, 0];
        const fade = this.fade;
        // A pass is one side of the bright split, or the whole route when nothing is bright.
        type Pass = 'all' | 'dimmed' | 'bright';
        const split = opacities ? opacities.split : null;
        const ribbon = (gi: number, pass: Pass): [number, number][] => {
            const sp = split && split[gi];
            if (!sp) return pass === 'bright' ? [] : [mesh.groups[gi]];
            return pass === 'bright' ? sp.bright : sp.dimmed;
        };
        const dotRanges = (gi: number, pass: Pass): [number, number][] => {
            const sp = split && split[gi];
            if (!sp) return pass === 'bright' ? [] : [mesh.groupDots[gi]];
            return pass === 'bright' ? sp.dotsBright : sp.dotsDimmed;
        };
        const drawAll = (ranges: [number, number][], kind: ShaderKind) => {
            if (!shader.use(kind)) return;
            for (const [first, count] of ranges) if (count) gl.drawElements(gl.TRIANGLES, count, gl.UNSIGNED_INT, first * 4);
        };
        // A look with open gaps holds its ends in its vertices, which only one program reads,
        // pattern or none.
        const draw = (gi: number, pass: Pass, patterned = false) =>
            drawAll(ribbon(gi, pass), cutsDashes(mesh.groupLooks[gi]) ? 'ends' : patterned ? 'dash' : 'solid');
        // Dots are the mesh's own quads: cut from the ribbon they are round only where it is straight.
        // `casing` is the casing width when the draw is the casing of a dash (see `u_dash_grow`).
        const drawDashes = (gi: number, look: LaneLook, pass: Pass, casing = 0) => {
            const dots = mesh.groupDots[gi];
            // Mid-fade, dots are cut from the ribbon, which carries both patterns.
            if (look.dash![0] === 0 && dots && dots[1] && !fade) {
                drawAll(dotRanges(gi, pass), 'solid');
                return;
            }
            const period = periodOf(look);
            // Set here, not by the fill alone: the casing and the clearing of the marks are cut
            // to the same dashes.
            shader.set1('u_cap', capOf(look));
            // A square cap is half the lane wide on screen, as a round one is, whatever zoom the
            // dashes were sized at.
            const grow = look.dash![0] === 0 || look.dashCap === 'round' ? 0 : casing + (look.dashCap === 'square' ? style.width / 2 : 0);
            if (grow) shader.set1('u_dash_grow', grow);
            shader.set2('u_dash', period[0], period[1]);
            if (fade) shader.set2('u_dash_old', look.dash![0] * fade.from.width, look.dash![1] * fade.from.width);
            draw(gi, pass, true);
            shader.set2('u_dash', 0, 0);
            if (grow) shader.set1('u_dash_grow', 0);
        };
        const lit = !!split && run.some((gi) => split[gi]);
        const passes: Pass[] = lit ? ['dimmed', 'bright'] : ['all'];
        const setOpacity = (pass: Pass) => {
            if (lit) shader.set1('u_opacity', pass === 'bright' ? opacities!.bright : opacities!.dimmed);
        };
        if (this.casing && run.some(cased)) {
            shader.set1('u_outset', style.width / 2 + style.casingWidth + aa);
            shader.set4v('u_override', this.casing);
            if (own >= 0) {
                // Not on the route's own fill. Where it is drawn, or already shows, the pixel is
                // no fill's any more, so a later piece of the route below is cased over it.
                gl.stencilFunc(tiers & OWN_BELOW ? gl.NOTEQUAL : gl.ALWAYS, own, OWN_ID);
                gl.stencilOp(gl.KEEP, gl.ZERO, gl.ZERO);
                if (!once) shader.set1('u_cover', COVER_ANY);
            }
            // With no color between them, dots are cased dot by dot and dashes dash by dash,
            // ends as well as sides: a solid casing would show through the gaps as a line.
            // The casing takes its width from each end of the gap, so the dashes keep
            // their length.
            const casingOf = (gi: number, pass: Pass) => {
                const look = mesh.groupLooks[gi];
                if (look.dash && !look.dashColor) drawDashes(gi, look, pass, style.casingWidth);
                else draw(gi, pass);
            };
            // The dimmed casings the route draws in later tiers (see `OWN_HOLD`). Only where a
            // casing sets a mark at all, which a dim always asks for when it has a buffer.
            const held = once && own > 0 && lit ? above.filter(cased) : [];
            const hold = (on: boolean) => {
                gl.colorMask(false, false, false, false);
                gl.stencilMask(OWN_HOLD);
                gl.depthMask(true);
                shader.set1('u_cover', COVER_FULL);
                if (on) {
                    // As a dimmed casing takes the mark, and no nearer one is touched.
                    gl.stencilFunc(gl.ALWAYS, OWN_HOLD, 0xff);
                    gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
                    gl.depthFunc(gl.LESS);
                    this.depthAt(gl, DEPTH_MARK);
                } else {
                    gl.stencilFunc(gl.EQUAL, OWN_HOLD, OWN_HOLD);
                    gl.stencilOp(gl.KEEP, gl.ZERO, gl.ZERO);
                    gl.depthFunc(gl.ALWAYS);
                    this.depthAt(gl, DEPTH_CLEAR);
                }
                for (const gi of held) casingOf(gi, 'dimmed');
                gl.depthMask(false);
                shader.set1('u_cover', COVER_ALL);
                gl.stencilMask(0xff);
                gl.colorMask(true, true, true, true);
                gl.stencilFunc(tiers & OWN_BELOW ? gl.NOTEQUAL : gl.ALWAYS, own, OWN_ID);
                // A casing the hold refuses is over no casing that shows: the name under it stays.
                gl.stencilOp(gl.KEEP, on ? gl.KEEP : gl.ZERO, gl.ZERO);
            };
            for (const pass of passes) {
                const holding = pass === 'bright' && held.length > 0;
                if (holding) hold(true);
                for (const gi of run) {
                    if (!cased(gi) || (pass === 'bright' && !split![gi])) continue;
                    setOpacity(pass);
                    if (once) {
                        // Full fragments set the mark, partial ones only test it.
                        gl.depthFunc(gl.LESS);
                        this.depthAt(gl, DEPTH_MARK);
                        gl.depthMask(true);
                        shader.set1('u_cover', COVER_FULL);
                        casingOf(gi, pass);
                        gl.depthMask(false);
                        shader.set1('u_cover', COVER_PARTIAL);
                        casingOf(gi, pass);
                        shader.set1('u_cover', COVER_ALL);
                    } else {
                        casingOf(gi, pass);
                    }
                }
                if (holding) hold(false);
            }
            if (own >= 0) {
                gl.stencilFunc(gl.ALWAYS, 0, 0xff);
                gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
                if (!once) shader.set1('u_cover', COVER_ALL);
            }
        }
        if (once) {
            gl.depthFunc(gl.LEQUAL);
            this.depthAt(gl, 0);
        }
        shader.set1('u_outset', style.width / 2 + aa);
        const fillPasses: Pass[] = lit ? ['dimmed', 'bright'] : ['all'];
        for (const pass of fillPasses) {
            const groups = pass === 'bright' ? run.filter((gi) => split![gi]) : run;
            const paintOnce = marks && (pass === 'all' ? opacity : pass === 'bright' ? opacities!.bright : opacities!.dimmed) < 1;
            // Full fragments set the fill mark, partial ones only test it, as for the casing.
            const fill = (paint: () => void, depth: number) => {
                if (!paintOnce) {
                    paint();
                    return;
                }
                gl.depthFunc(gl.LESS);
                this.depthAt(gl, depth);
                gl.depthMask(true);
                shader.set1('u_cover', COVER_FULL);
                paint();
                gl.depthMask(false);
                shader.set1('u_cover', COVER_PARTIAL);
                paint();
                shader.set1('u_cover', COVER_ALL);
            };
            setOpacity(pass);
            // With no mark to clear after it, the fill names its pixels as it paints them.
            const naming = own >= 0 && !once && !paintOnce;
            // Mid-fade a dash that has barely begun to show would name its pixels too: there the
            // names wait for a draw of their own, which keeps the fragments half covered or more.
            const direct = naming && !fade;
            // Only a fill that blends minds what its route has filled already.
            const blends = paintOnce && pass !== 'bright';
            const sparing = blends && (tiers & OWN_BELOW) !== 0;
            // A fill that shows nothing is on top of nothing: named, it would let a casing of
            // the route under it through, onto that route's own fill.
            const named = own >= 0 ? groups.filter(shows) : groups;
            const unnamed = named.length < groups.length ? groups.filter((gi) => !shows(gi)) : [];
            const shape = (list: number[]) => {
                for (const gi of list) {
                    const look = mesh.groupLooks[gi];
                    if (look.dash && !look.dashColor) drawDashes(gi, look, pass);
                    else draw(gi, pass);
                }
            };
            if (direct) {
                gl.stencilFunc(gl.ALWAYS, own | OWN_SOFT, 0xff);
                gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
                shader.set1('u_cover', COVER_ANY);
            } else if (sparing) {
                gl.stencilFunc(gl.NOTEQUAL, own, 0xff);
            }
            for (const gi of paintOnce ? [...groups].reverse() : groups) {
                const look = mesh.groupLooks[gi];
                const dash = look.dash;
                if (direct && unnamed.length) gl.stencilOp(gl.KEEP, gl.KEEP, shows(gi) ? gl.REPLACE : gl.KEEP);
                if (dash && look.dashColor && paintOnce) {
                    // The dashes claim their pixels before the dash color, which
                    // would show through them; their soft edges go over it after.
                    gl.depthFunc(gl.LESS);
                    this.depthAt(gl, DEPTH_FILL);
                    gl.depthMask(true);
                    shader.set1('u_cover', COVER_FULL);
                    shader.set4('u_override', 0, 0, 0, -1);
                    drawDashes(gi, look, pass);
                    shader.set4v('u_override', this.dashColor(look.dashColor));
                    fill(() => draw(gi, pass), DEPTH_FILL);
                    this.depthAt(gl, DEPTH_FILL_OVER);
                    shader.set1('u_cover', COVER_PARTIAL);
                    shader.set4('u_override', 0, 0, 0, -1);
                    drawDashes(gi, look, pass);
                    shader.set1('u_cover', COVER_ALL);
                } else if (dash && look.dashColor) {
                    shader.set4v('u_override', this.dashColor(look.dashColor));
                    draw(gi, pass);
                    shader.set4('u_override', 0, 0, 0, -1);
                    drawDashes(gi, look, pass);
                } else if (dash) {
                    shader.set4('u_override', 0, 0, 0, -1);
                    fill(() => drawDashes(gi, look, pass), DEPTH_FILL);
                } else {
                    shader.set4('u_override', 0, 0, 0, -1);
                    fill(() => draw(gi, pass), DEPTH_FILL);
                }
            }
            if (direct) {
                gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
                shader.set1('u_cover', COVER_ALL);
            } else if (naming) {
                gl.stencilFunc(gl.ALWAYS, own | OWN_SOFT, 0xff);
                gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
                gl.colorMask(false, false, false, false);
                shader.set1('u_cover', COVER_HALF);
                shape(named);
                shader.set1('u_cover', COVER_ALL);
                gl.colorMask(true, true, true, true);
            }
            if (once || paintOnce) {
                // Clear both marks in the fill's shape; uncolored dash gaps still show casing.
                // The same draw names the pixels.
                gl.depthFunc(gl.ALWAYS);
                gl.colorMask(false, false, false, false);
                gl.depthMask(true);
                this.depthAt(gl, DEPTH_CLEAR);
                shader.set1('u_cover', COVER_HALF);
                if (own >= 0) gl.stencilFunc(gl.ALWAYS, own | OWN_SOFT, 0xff);
                shape(unnamed);
                if (own >= 0) gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
                shape(named);
                gl.depthMask(false);
                if (blends && tiers & OWN_ABOVE) {
                    // And once more where the fill is whole, which keeps a later piece off it.
                    gl.stencilFunc(gl.ALWAYS, own, 0xff);
                    shader.set1('u_cover', COVER_FULL);
                    shape(named);
                }
                shader.set1('u_cover', COVER_ALL);
                gl.colorMask(true, true, true, true);
                gl.depthFunc(gl.LEQUAL);
                this.depthAt(gl, 0);
            }
            if (own >= 0) {
                gl.stencilFunc(gl.ALWAYS, 0, 0xff);
                gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
            }
        }
        // The caller draws the next route at the dimmed opacity it set.
        if (lit) shader.set1('u_opacity', opacities!.dimmed);
    }

}

/** `u_cap` of a square dash cap: under 0.5 with butt, since both end a dash flat. */
const CAP_SQUARE = 0.25;
function capOf(look: LaneLook): number {
    return look.dashCap === 'round' ? 1 : look.dashCap === 'square' ? CAP_SQUARE : 0;
}

/**
 * Which fragment shader a draw needs: `solid` has no pattern, `dash` cuts one, and `ends` also
 * reads the ends of a look with open gaps from its vertices (see `END_STEP` in tessellate.ts).
 * Mid-fade, the two with a pattern are compiled with the last build's pattern as well.
 *
 * Several programs, not one with branches: a software rasterizer that shades several pixels
 * at a time runs both sides of a branch and keeps one result, so in one program every solid
 * lane paid for the pattern, the ends and the fade it has not got.
 */
type ShaderKind = 'solid' | 'dash' | 'ends';
type ShaderVariant = ShaderKind | 'dash-fade' | 'ends-fade';

/** Every way the fragment shader is compiled. */
export const SHADER_VARIANTS: ShaderVariant[] = ['solid', 'dash', 'ends', 'dash-fade', 'ends-fade'];

type ProjectionData = ReturnType<CustomRenderMethodInput['getProjectionData']>;

interface ArrowProgram {
    program: WebGLProgram;
    vao: WebGLVertexArrayObject;
    uniforms: Record<string, WebGLUniformLocation | null>;
}

const ARROW_VERTEX_BODY = `
in vec2 a_anchor;
in vec2 a_delta;
in vec2 a_local;
uniform float u_units_per_px;
out vec2 v_local;
out float v_depth;
void main() {
    float thickness = projectLineThickness(a_anchor.y);
    gl_Position = projectTile(a_anchor + a_delta * (u_units_per_px * thickness));
    v_depth = gl_Position.z / gl_Position.w;
    v_local = a_local;
}`;

const ARROW_FRAGMENT_BODY = `
in vec2 v_local;
in float v_depth;
uniform vec4 u_fill;
uniform vec4 u_halo_color;
uniform vec4 u_shape[${MAX_SHAPE_POINTS}];
uniform int u_count;
uniform float u_size;
uniform float u_halo;
uniform float u_blur;
uniform float u_opacity;
out vec4 fragColor;
// Signed distance to the shape, in units of the size. A point is inside when a line from it
// crosses the sides an odd number of times, so an outline within another is a hole.
float outline(vec2 p) {
    float d = 1e9;
    float s = 1.0;
    for (int i = 0; i < ${MAX_SHAPE_POINTS}; i++) {
        if (i >= u_count) break;
        vec2 vi = u_shape[i].xy;
        vec2 vj = u_shape[i].zw;
        vec2 e = vj - vi;
        vec2 w = p - vi;
        vec2 b = w - e * clamp(dot(w, e) / dot(e, e), 0.0, 1.0);
        d = min(d, dot(b, b));
        bvec3 c = bvec3(p.y >= vi.y, p.y < vj.y, e.x * w.y > e.y * w.x);
        if (all(c) || all(not(c))) s = -s;
    }
    return s * sqrt(d);
}
void main() {
#ifdef GLOBE
    if (v_depth > 1.0) discard;
#endif
    float d = outline(v_local) * u_size;
    float fill = clamp(0.5 - d / u_blur, 0.0, 1.0);
    float cover = clamp(0.5 - (d - u_halo) / u_blur, 0.0, 1.0);
    // The halo is what is covered and not filled, each color with its own alpha: so no halo
    // color shows at the edge of an arrowhead with no halo, or through a translucent one.
    vec4 color = vec4(u_fill.rgb * u_fill.a, u_fill.a) * fill
        + vec4(u_halo_color.rgb * u_halo_color.a, u_halo_color.a) * max(cover - fill, 0.0);
    fragColor = color * u_opacity;
}`;

/** The arrow shaders as they are compiled, for a check that they compile. */
export function arrowSources(shaderData: {vertexShaderPrelude: string; define: string}): {vertex: string; fragment: string} {
    return {
        vertex: `#version 300 es\nprecision highp float;\n${shaderData.vertexShaderPrelude}\n${shaderData.define}\n${ARROW_VERTEX_BODY}`,
        fragment: `#version 300 es\nprecision highp float;\n${shaderData.define}\n${ARROW_FRAGMENT_BODY}`,
    };
}

function buildArrowProgram(gl: WebGL2RenderingContext, shaderData: CustomRenderMethodInput['shaderData'], buffers: {vertices: WebGLBuffer; indices: WebGLBuffer}): ArrowProgram {
    const src = arrowSources(shaderData);
    const vs = compile(gl, gl.VERTEX_SHADER, src.vertex);
    let fs: WebGLShader;
    try {
        fs = compile(gl, gl.FRAGMENT_SHADER, src.fragment);
    } catch (err) {
        gl.deleteShader(vs);
        throw err;
    }
    const program = gl.createProgram()!;
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        const log = gl.getProgramInfoLog(program);
        gl.deleteProgram(program);
        throw new Error(`program link failed: ${log}`);
    }
    const uniforms: Record<string, WebGLUniformLocation | null> = {};
    for (const u of ['u_units_per_px', 'u_size', 'u_halo', 'u_blur', 'u_opacity', 'u_shape', 'u_count', 'u_fill', 'u_halo_color',
        'u_projection_matrix', 'u_projection_tile_mercator_coords', 'u_projection_clipping_plane', 'u_projection_transition', 'u_projection_fallback_matrix']) {
        uniforms[u] = gl.getUniformLocation(program, u);
    }
    const vao = gl.createVertexArray()!;
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffers.vertices);
    const stride = ARROW_FLOATS * 4;
    for (const [name, offset] of [['a_anchor', 0], ['a_delta', 8], ['a_local', 16]] as [string, number][]) {
        const loc = gl.getAttribLocation(program, name);
        if (loc < 0) continue;
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, stride, offset);
    }
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buffers.indices);
    gl.bindVertexArray(null);
    return {program, vao, uniforms};
}

/**
 * The fragment shader of one variant. Exported for `scripts/smoke-pages.mjs`, which compiles
 * each in a browser: no test here has a GLSL compiler, and a variant that fails to compile
 * draws nothing only where a map needs it, as a dotted lane does mid-fade.
 */
export function fragmentSource(define: string, kind: ShaderVariant): string {
    const defines = (kind === 'solid' ? '' : '#define DASH\n') + (kind.startsWith('ends') ? '#define ENDS\n' : '') + (kind.endsWith('-fade') ? '#define FADE\n' : '');
    return `#version 300 es\nprecision highp float;\n${define}\n${defines}${FRAGMENT_SHADER_BODY}`;
}

interface ProgramEntry {
    program: WebGLProgram;
    vao: WebGLVertexArrayObject;
    uniforms: Record<string, WebGLUniformLocation | null>;
    alongOld: number;
}

/**
 * The uniforms of a frame, held so that they can follow the draws from one program to
 * another: a uniform belongs to the program it was set on, and the draws of one route may
 * need all three.
 */
class ShaderState {
    private gl: WebGL2RenderingContext | null = null;
    private pick: ((kind: ShaderVariant) => ProgramEntry | null) | null = null;
    private entry: ProgramEntry | null = null;
    private values = new Map<string, {n: number; v: number[] | Float32List}>();
    private fade = false;

    /** Starts a frame: nothing is bound, and nothing of the last frame is kept. */
    begin(gl: WebGL2RenderingContext, pick: (kind: ShaderVariant) => ProgramEntry | null): void {
        this.gl = gl;
        this.pick = pick;
        this.entry = null;
        this.values.clear();
        this.fade = false;
    }

    /** Binds the program of `kind` with every uniform as last set. False if it failed to build. */
    use(kind: ShaderKind): boolean {
        const gl = this.gl!;
        const entry = this.pick!(this.fade && kind !== 'solid' ? `${kind}-fade` : kind);
        if (!entry) return false;
        if (entry === this.entry) return true;
        this.entry = entry;
        gl.useProgram(entry.program);
        gl.bindVertexArray(entry.vao);
        this.bindFade(entry);
        for (const [name, value] of this.values) this.send(entry.uniforms[name], value);
        return true;
    }

    /** Whether a fade is under way, set before the frame's first draw: the last build's distances are read only then. */
    fading(on: boolean): void {
        this.fade = on;
        if (this.entry) this.bindFade(this.entry);
    }

    set1(name: string, a: number): void { this.set(name, 1, a, 0, 0, 0); }
    set2(name: string, a: number, b: number): void { this.set(name, 2, a, b, 0, 0); }
    set4(name: string, a: number, b: number, c: number, d: number): void { this.set(name, 4, a, b, c, d); }
    set4v(name: string, v: Float32List): void { this.keep(name, VECTOR, v); }
    matrix(name: string, m: Float32List): void { this.keep(name, MATRIX, m); }

    private set(name: string, n: number, a: number, b: number, c: number, d: number): void {
        let value = this.values.get(name);
        if (!value || value.n !== n) this.values.set(name, value = {n, v: [0, 0, 0, 0]});
        const v = value.v as number[];
        v[0] = a;
        v[1] = b;
        v[2] = c;
        v[3] = d;
        if (this.entry) this.send(this.entry.uniforms[name], value);
    }

    private keep(name: string, n: number, v: Float32List): void {
        const value = {n, v};
        this.values.set(name, value);
        if (this.entry) this.send(this.entry.uniforms[name], value);
    }

    private send(loc: WebGLUniformLocation | null | undefined, value: {n: number; v: number[] | Float32List}): void {
        const gl = this.gl!, v = value.v;
        if (loc == null) return;
        if (value.n === 1) gl.uniform1f(loc, v[0]);
        else if (value.n === 2) gl.uniform2f(loc, v[0], v[1]);
        else if (value.n === 4) gl.uniform4f(loc, v[0], v[1], v[2], v[3]);
        else if (value.n === VECTOR) gl.uniform4fv(loc, v);
        else gl.uniformMatrix4fv(loc, false, v);
    }

    private bindFade(entry: ProgramEntry): void {
        const gl = this.gl!;
        if (entry.alongOld < 0) return;
        if (this.fade) gl.enableVertexAttribArray(entry.alongOld);
        else {
            gl.disableVertexAttribArray(entry.alongOld);
            gl.vertexAttrib2f(entry.alongOld, 0, 0);
        }
    }
}
const VECTOR = 5, MATRIX = 16;

const EXTENT = 8192;
let nextSession = 1;
const dashColorCache = new Map<string, Float32Array>();

/** Squared distance from p to segment ab, and the nearest point. */
function segNearest(px: number, py: number, ax: number, ay: number, bx: number, by: number): [number, number, number] {
    const dx = bx - ax, dy = by - ay;
    const l2 = dx * dx + dy * dy;
    const t = l2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
    const x = ax + dx * t, y = ay + dy * t;
    return [(px - x) * (px - x) + (py - y) * (py - y), x, y];
}

function isWebGL2(gl: AnyGlContext): gl is WebGL2RenderingContext {
    return typeof (gl as WebGL2RenderingContext).createVertexArray === 'function';
}

/**
 * An id from 1 to `OWN_ID` for every route the mesh draws in more than one tier (see
 * `OWN_SOFT`). With more such routes than ids, routes that meet at no node share one: their
 * pieces lie together only where two paths cross without a node, and there the casing of one
 * is left off the other's fill, and its fill too if it is translucent. Of the ids none of the
 * routes it meets has, a route takes the one fewest routes have, so two routes that do cross
 * that way seldom share one. A route that meets more routes than there are ids takes the id
 * fewest of them have.
 *
 * @internal
 */
export function tieredRouteIds(mesh: Pick<Mesh, 'groups' | 'groupRoutes' | 'groupTiers'>, graph: Pick<LineGraph, 'nodes' | 'edges'>): Map<string, number> {
    const first = new Map<string, number>();
    const tiered = new Set<string>();
    for (let gi = 0; gi < mesh.groups.length; gi++) {
        if (!mesh.groups[gi][1]) continue;
        const route = mesh.groupRoutes[gi];
        const tier = first.get(route);
        if (tier === undefined) first.set(route, mesh.groupTiers[gi]);
        else if (tier !== mesh.groupTiers[gi]) tiered.add(route);
    }
    const ids = new Map<string, number>();
    if (tiered.size <= OWN_ID) {
        for (const route of tiered) ids.set(route, ids.size + 1);
        return ids;
    }
    const met = new Map<string, Set<string>>();
    for (const route of tiered) met.set(route, new Set());
    for (const node of graph.nodes) {
        const here = new Set<string>();
        for (const port of node.ports) for (const route of graph.edges[port.edge].routes) if (tiered.has(route)) here.add(route);
        for (const a of here) for (const b of here) if (a !== b) met.get(a)!.add(b);
    }
    const taken = new Uint32Array(OWN_ID + 1);
    const used = new Uint32Array(OWN_ID + 1);
    for (const route of tiered) {
        taken.fill(0);
        for (const other of met.get(route)!) {
            const id = ids.get(other);
            if (id) taken[id]++;
        }
        let best = 1;
        for (let id = 2; id <= OWN_ID; id++) {
            if (taken[id] < taken[best] || (taken[id] === taken[best] && used[id] < used[best])) best = id;
        }
        ids.set(route, best);
        used[best]++;
    }
    return ids;
}

/** The context's offscreen target at the drawing buffer's size, made or remade as needed, or null. */
function acquireOffscreen(gl: WebGL2RenderingContext): {target: Offscreen; composite: Composite} | null {
    const share = offscreens.get(gl);
    if (!share) return null;
    const width = gl.drawingBufferWidth, height = gl.drawingBufferHeight;
    let target = share.target;
    const stale = target && (target.width !== width || target.height !== height);
    if (target && stale) {
        releaseOffscreen(gl, target);
        target = share.target = null;
    }
    if (!target && !(share.refused && share.refused[0] === width && share.refused[1] === height)) {
        target = share.target = createOffscreen(gl, width, height);
        share.refused = target ? null : [width, height];
    }
    if (share.composite === undefined) share.composite = buildComposite(gl);
    return target && share.composite ? {target, composite: share.composite} : null;
}

function createOffscreen(gl: WebGL2RenderingContext, width: number, height: number): Offscreen | null {
    const color = gl.createTexture();
    const depth = gl.createRenderbuffer();
    const framebuffer = gl.createFramebuffer();
    if (!color || !depth || !framebuffer) return null;
    gl.bindTexture(gl.TEXTURE_2D, color);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindRenderbuffer(gl.RENDERBUFFER, depth);
    // Two depth values a hair apart need more than the 16 bits some buffers have. The stencil
    // bits name each pixel's route (see `OWN_SOFT`).
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH24_STENCIL8, width, height);
    const bound = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, color, 0);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.RENDERBUFFER, depth);
    const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, bound);
    const target = {framebuffer, color, depth, width, height};
    if (complete) return target;
    releaseOffscreen(gl, target);
    return null;
}

function releaseOffscreen(gl: WebGL2RenderingContext, target: Offscreen): void {
    gl.deleteFramebuffer(target.framebuffer);
    gl.deleteTexture(target.color);
    gl.deleteRenderbuffer(target.depth);
}

function buildComposite(gl: WebGL2RenderingContext): Composite | null {
    try {
        const vs = compile(gl, gl.VERTEX_SHADER, COMPOSITE_VERTEX_SHADER);
        const fs = compile(gl, gl.FRAGMENT_SHADER, COMPOSITE_FRAGMENT_SHADER);
        const program = gl.createProgram()!;
        gl.attachShader(program, vs);
        gl.attachShader(program, fs);
        gl.linkProgram(program);
        gl.deleteShader(vs);
        gl.deleteShader(fs);
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
            gl.deleteProgram(program);
            return null;
        }
        // The triangle comes from the vertex index, so the array object holds nothing.
        const vao = gl.createVertexArray()!;
        return {program, vao, color: gl.getUniformLocation(program, 'u_color')};
    } catch {
        return null;
    }
}

function requireGraph(graph: unknown): void {
    if (!graph || !Array.isArray((graph as {edges?: unknown}).edges)) throw new TypeError('maplibre-gl-lanes: `graph` must be a line graph from `buildLineGraph`');
}

/** Max and min pass NaN through, and as a uniform it draws nothing, with no error. */
function finite(name: string, value: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError(`maplibre-gl-lanes: \`${name}\` must be a finite number, got ${String(value)}`);
    return value;
}

function rgba(c: Uint8Array): Float32Array {
    return new Float32Array([c[0] / 255, c[1] / 255, c[2] / 255, c[3] / 255]);
}

function compile(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        const log = gl.getShaderInfoLog(s);
        gl.deleteShader(s);
        throw new Error(`shader compile failed: ${log}`);
    }
    return s;
}
