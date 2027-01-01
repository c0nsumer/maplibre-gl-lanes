/**
 * Lane polylines to a triangle mesh whose width is applied in the vertex
 * shader, as in MapLibre's line bucket. Caps are round, and so are joins
 * sharper than the miter limit. Where a dashed look with open gaps ends, the
 * cap is a quad and the vertices carry their place from the end, for the
 * fragment shader to cut the dashes by (see `END_STEP`).
 */

import {liftable, type LaneLook, type LanePath} from '../core/layout.js';
import type {Polyline, Vec} from '../core/geometry.js';

export interface Mesh {
    /**
     * Interleaved per vertex: ax, ay (anchor, in tile-local units of the
     * layer's reference tile), dx, dy (anchor-to-vertex, px), ex, ey
     * (extrude, px per unit width), nx, ny (unit normal for anti-aliasing;
     * where a dashed look with open gaps ends, the place across the lane and
     * from the end instead, see `END_STEP`), s (distance along the route, px; of
     * the end, for those).
     */
    vertices: Float32Array;
    colors: Uint8Array;
    indices: Uint32Array;
    vertexCount: number;
    indexCount: number;
    /** Index ranges per draw pass, in drawing order: [firstIndex, count]. */
    groups: [number, number][];
    /**
     * Route id of each group. Within a tier, a route's groups are next to each other, in the
     * drawing order of the routes.
     */
    groupRoutes: string[];
    /**
     * The tier of each group, rising (see `LanePath.tier`): a tier is drawn before the next, each
     * route of it in a pass of its own, casings and then fills.
     */
    groupTiers: number[];
    groupLooks: LaneLook[];
    /** Per group, the index range of its dot quads, [start, 0] where it has none. */
    groupDots: [number, number][];
    /**
     * Per group, its index range cut by graph edge, in index order:
     * [firstIndex, count, edge]. The pieces tile `groups[gi]` exactly, so
     * a draw can leave some edges out, or draw them apart, without a seam
     * in the dashes, whose phase is in the vertices.
     */
    groupPieces: Piece[][];
    /** The same cut of `groupDots[gi]`; empty where the group has no dots. */
    groupDotPieces: Piece[][];
}

/** An index range and the graph edge its triangles belong to: [firstIndex, count, edge]. */
export type Piece = [number, number, number];

/** Appends a piece, merged into the last one when it continues the same edge. */
function addPiece(pieces: Piece[], first: number, count: number, edge: number): void {
    if (count <= 0) return;
    const last = pieces[pieces.length - 1];
    if (last && last[2] === edge && last[0] + last[1] === first) last[1] += count;
    else pieces.push([first, count, edge]);
}

/**
 * A group's index range split by whether each piece's edge is in `bright`,
 * with neighbors on the same side merged so each side is as few draws as it
 * can be. Without a bright piece the whole range is dimmed, untouched.
 */
export function splitRanges(group: [number, number], pieces: Piece[], bright: ReadonlySet<number>): {dimmed: [number, number][]; bright: [number, number][]} {
    if (!pieces.some((p) => bright.has(p[2]))) return {dimmed: group[1] ? [[group[0], group[1]]] : [], bright: []};
    const out = {dimmed: [] as [number, number][], bright: [] as [number, number][]};
    for (const [first, count, edge] of pieces) {
        const side = bright.has(edge) ? out.bright : out.dimmed;
        const last = side[side.length - 1];
        if (last && last[0] + last[1] === first) last[1] += count;
        else side.push([first, count]);
    }
    return out;
}

const MITER_LIMIT = 2;
const DEG_PER_TRIANGLE = 15;
/**
 * Anchor, delta, extrude and normal as two floats each, then the distance along, then the trim:
 * how far, in px, this vertex stands in from where its extrusion would put it (see `Trim`).
 */
export const FLOATS_PER_VERTEX = 10;
/**
 * Near an end of a piece of a look with open gaps, the vertices carry their place in the piece
 * where a unit normal would be: nx is the place across the lane, -1 to 1, and ny is a code,
 * signed as the distance along the route runs outward of the end. No unit normal reaches 1.5,
 * so the fragment shader knows them by it. All of them give the end's distance along the route
 * as their own.
 *
 * The code is `END_STEP` times a whole number, plus a place. The place is `END_CAP` to
 * `END_CAP + END_CAP_SPAN` across the cap past the end, and `END_RIBBON` plus the px back along
 * the path on the ribbon before it. The whole number is one more than a kind (`END_` below)
 * plus four times a limit, and nx carries a second limit as `END_ACROSS` times a whole number.
 * A place never comes near a multiple of its step, so the shader reads the whole numbers
 * exactly, whatever the interpolation does to the last bits.
 *
 * Which dashes are drawn is decided here, once per dash, for all the pieces that carry one
 * pattern on from each other (see `endRules`). The codes say how the shader is to tell: it
 * compares one point of each dash with a threshold, and the two are chosen so that no dash
 * has the point near the threshold.
 *
 * - Where the pattern stops (`END_STOP_`), a dash is drawn if its middle lies inside the end
 *   (`_GAP`: the end falls in a gap), if its inner end does (`_KEEP`: the end cuts a dash
 *   that is drawn), or only if all of it does (`_DROP`: the end cuts a dash that is not). A
 *   cut dash is closed at the end.
 * - Where the next piece carries the pattern on (`END_JOIN`), the dashes beyond the end are
 *   drawn too, as far as the second limit: both pieces must know them, for a dash's cap and
 *   casing reach across the joint. Each draws up to just past it.
 * - Inward, a dash is drawn as far as the first limit.
 *
 * A limit is how far from the end, px, the middle of a dash may lie, plus `END_LIMIT_ZERO`, or
 * `END_NO_LIMIT`. It matters on a short run, whose other end leaves out a dash of its own.
 */
export const END_STEP = 128;
export const END_CAP = 8;
export const END_CAP_SPAN = 8;
export const END_RIBBON = 32;
export const END_ACROSS = 4;
/**
 * The furthest back a coded vertex may lie, px: the place must stay clear of the next step,
 * and a limit must reach beyond whatever a fragment this far back can be covered by.
 */
const END_MAX_BACK = 72;
export const END_JOIN = 0, END_STOP_GAP = 1, END_STOP_KEEP = 2, END_STOP_DROP = 3;
export const END_LIMIT_ZERO = 16;
export const END_NO_LIMIT = 127;
/** How far a vertex added for the codes stays from the vertices beside it, px, so that it never lands inside a join. */
const END_CLEAR = 12;

/**
 * How far back from an end the ribbon carries a code, px at the layout zoom: further than a
 * square dash's cap and casing reach, for a lane `width` px wide and its casing (a quarter of
 * the width where none is given), at any zoom before the rebuild. Half a lane and its casing
 * over 26 px is more than a code can hold.
 */
function endBack(width: number | undefined, casing: number | undefined): number {
    const w = width ?? 0;
    return Math.min(44, Math.max(24, (w / 2 + (casing ?? w / 4)) / 0.6));
}

/** An end's codes as one number: the kind and the inward limit, and the outward limit. */
function endCode(kind: number, inward: number, outward: number): number {
    return 1 + kind + 4 * inward + END_OUT * outward;
}
const END_OUT = 1024;

/**
 * What a vertex's normal says of its place at an end, or null for a plain normal: `from` is the
 * px back along the path on the ribbon, and 0 to 1 across the cap; the limits are null for none.
 * @internal
 */
export function decodeEnd(nx: number, ny: number): {kind: number; inward: number | null; outward: number | null; start: number; cap: boolean; from: number; across: number} | null {
    const code = Math.abs(ny);
    if (code <= 1.5) return null;
    const whole = Math.floor(code / END_STEP), place = code - whole * END_STEP;
    const cap = place < (END_CAP + END_CAP_SPAN + END_RIBBON) / 2;
    const inward = Math.floor((whole - 1) / 4), outward = Math.floor((nx + END_ACROSS / 2) / END_ACROSS);
    const kind = (whole - 1) % 4;
    return {
        kind,
        inward: inward === END_NO_LIMIT ? null : inward - END_LIMIT_ZERO,
        // Where the pattern stops, the second number is how far inside the end it starts.
        outward: outward === END_NO_LIMIT || kind !== END_JOIN ? null : outward - END_LIMIT_ZERO,
        start: kind !== END_JOIN && outward !== END_NO_LIMIT ? outward : 0,
        cap,
        from: cap ? (place - END_CAP) / END_CAP_SPAN : place - END_RIBBON,
        across: nx - outward * END_ACROSS,
    };
}

/**
 * A vertex's own distance along its route, px, from the mesh's floats at offset `o`: for a
 * coded vertex of the ribbon, its end's distance and how far back the code says it lies.
 * @internal
 */
export function vertexAlong(v: Float32Array, o: number): number {
    const end = decodeEnd(v[o + 6], v[o + 7]);
    return end && !end.cap ? v[o + 8] - Math.sign(v[o + 7]) * end.from : v[o + 8];
}

/**
 * Whether a look's end caps must carry the dash pattern on: its dashes are cut from the ribbon
 * and nothing fills the gaps. Under a dash color the cap is solid anyway, and stays a fan.
 */
export function cutsDashes(look: LaneLook): boolean {
    return !!look.dash && look.dash[0] > 0 && !look.dashColor;
}

class MeshBuilder {
    v: Float32Array;
    c: Uint8Array;
    i: Uint32Array;
    nv = 0;
    ni = 0;
    constructor(vertexCapacity: number, indexCapacity: number) {
        this.v = new Float32Array(vertexCapacity * FLOATS_PER_VERTEX);
        this.c = new Uint8Array(vertexCapacity * 4);
        this.i = new Uint32Array(indexCapacity);
    }
    reset() {
        this.nv = 0;
        this.ni = 0;
    }
    reserve(vertices: number, indices: number) {
        while ((this.nv + vertices) * FLOATS_PER_VERTEX > this.v.length) this.growV();
        while (this.ni + indices > this.i.length) this.growI();
    }
    private growV() {
        const v = new Float32Array(this.v.length * 2);
        v.set(this.v);
        this.v = v;
        const c = new Uint8Array(this.c.length * 2);
        c.set(this.c);
        this.c = c;
    }
    private growI() {
        const i = new Uint32Array(this.i.length * 2);
        i.set(this.i);
        this.i = i;
    }
    vertex(ax: number, ay: number, dx: number, dy: number, ex: number, ey: number, nx: number, ny: number, s: number, color: Uint8Array, trim = 0): number {
        if ((this.nv + 1) * FLOATS_PER_VERTEX > this.v.length) this.growV();
        const o = this.nv * FLOATS_PER_VERTEX;
        this.v[o] = ax;
        this.v[o + 1] = ay;
        this.v[o + 2] = dx;
        this.v[o + 3] = dy;
        this.v[o + 4] = ex;
        this.v[o + 5] = ey;
        this.v[o + 6] = nx;
        this.v[o + 7] = ny;
        this.v[o + 8] = s;
        this.v[o + 9] = trim;
        // Four stores beat a typed-array `set` call for a color this short.
        const co = this.nv * 4;
        this.c[co] = color[0];
        this.c[co + 1] = color[1];
        this.c[co + 2] = color[2];
        this.c[co + 3] = color[3];
        return this.nv++;
    }
    tri(a: number, b: number, c: number) {
        if (this.ni + 3 > this.i.length) this.growI();
        this.i[this.ni++] = a;
        this.i[this.ni++] = b;
        this.i[this.ni++] = c;
    }
    quad(a1: number, a2: number, b1: number, b2: number) {
        this.tri(a1, a2, b1);
        this.tri(a2, b2, b1);
    }
}

/**
 * A CSS color as the browser reads it: its normal form when that is hex or `rgb()`, else
 * the one pixel it paints, as `rgb()`. Colors such as `oklch()` and `color(display-p3 ...)`
 * keep their own notation as fillStyle. Null without a canvas (Node) or for a non-color.
 */
function normalizeColor(css: string): string | null {
    const ctx = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(1, 1).getContext('2d', {willReadFrequently: true})
        : typeof document !== 'undefined' ? document.createElement('canvas').getContext('2d', {willReadFrequently: true}) : null;
    if (!ctx) return null;
    // An invalid color leaves fillStyle as it was, so two different starts tell it apart.
    ctx.fillStyle = '#000000';
    ctx.fillStyle = css;
    const a = ctx.fillStyle;
    ctx.fillStyle = '#ffffff';
    ctx.fillStyle = css;
    if (a !== ctx.fillStyle || typeof a !== 'string') return null;
    if (/^(#|rgba?\()/i.test(a)) return a;
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, bl, al] = ctx.getImageData(0, 0, 1, 1).data;
    return `rgba(${r}, ${g}, ${bl}, ${al / 255})`;
}

/** RGBA bytes of a CSS color; gray where it cannot be read. `normalized` stops a second canvas round. */
export function parseColor(css: string, normalized = false): Uint8Array {
    const out = new Uint8Array([136, 136, 136, 255]);
    const hex = css.trim();
    const m = /^#([0-9a-f]{3,8})$/i.exec(hex);
    if (m) {
        const h = m[1];
        if (h.length === 3 || h.length === 4) {
            out[0] = parseInt(h[0] + h[0], 16);
            out[1] = parseInt(h[1] + h[1], 16);
            out[2] = parseInt(h[2] + h[2], 16);
            out[3] = h.length === 4 ? parseInt(h[3] + h[3], 16) : 255;
        } else if (h.length === 6 || h.length === 8) {
            out[0] = parseInt(h.slice(0, 2), 16);
            out[1] = parseInt(h.slice(2, 4), 16);
            out[2] = parseInt(h.slice(4, 6), 16);
            out[3] = h.length === 8 ? parseInt(h.slice(6, 8), 16) : 255;
        }
        return out;
    }
    const named: Record<string, string> = {
        black: '#000000', white: '#ffffff', red: '#ff0000', green: '#008000', blue: '#0000ff', yellow: '#ffff00',
        orange: '#ffa500', purple: '#800080', gray: '#808080', grey: '#808080', silver: '#c0c0c0', navy: '#000080',
        magenta: '#ff00ff', fuchsia: '#ff00ff', lime: '#00ff00', brown: '#a52a2a', teal: '#008080', maroon: '#800000',
        transparent: '#00000000',
    };
    if (named[hex.toLowerCase()]) return parseColor(named[hex.toLowerCase()]);
    const rgb = /^rgba?\(([^)]+)\)$/i.exec(hex);
    if (rgb) {
        const parts = rgb[1].split(/[\s,/]+/).filter((s) => s.length);
        // `none` is 0 in CSS. Anything else that is not a number (a var(), a typo) is no color
        // read here: as NaN it would have drawn black, or with no alpha at all.
        const vals = parts.map((s) => (s.toLowerCase() === 'none' ? 0 : /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?%?$/i.test(s) ? parseFloat(s) / (s.endsWith('%') ? 100 : 1) : NaN));
        if ((vals.length === 3 || vals.length === 4) && vals.every((v) => Number.isFinite(v))) {
            for (let i = 0; i < 3; i++) {
                const v = parts[i].endsWith('%') ? vals[i] * 255 : vals[i];
                out[i] = Math.round(Math.max(0, Math.min(255, v)));
            }
            if (vals.length > 3) out[3] = Math.round(Math.max(0, Math.min(1, vals[3])) * 255);
            return out;
        }
    }
    const norm = normalized ? null : normalizeColor(hex);
    return norm ? parseColor(norm, true) : out;
}

interface Chunk {
    vertices: Float32Array;
    colors: Uint8Array;
    /** Local to this chunk, from 0. */
    indices: Uint32Array;
    vertexCount: number;
    startDistance: number;
    color: string;
    /** The seam directions it was built with, as `seamKey` writes them. */
    seams: string;
    /** How its ends were built: 0, or the codes of a look with open gaps (see `endRules`). */
    ends: number;
    /** How far back its ends carry their codes (see `endBack`). */
    back: number;
    /** The lane and casing widths its coded ends were built for: a start inside an end reaches by them. */
    sizes: string;
    /** The cuts it was built with, and for a part of a lane, which stretch and trim. */
    cutStart: Cut | null;
    cutEnd: Cut | null;
    from: number;
    to: number;
    trim: Trim | null;
}

/**
 * Per-path meshes kept between builds, keyed on the `LanePath` object a
 * `LayoutCache` hands back unchanged. A cached build's mesh is a view into
 * buffers the cache reuses: upload or copy it before the next call.
 */
export class TessellateCache {
    /** null marks a path met once: its triangles are kept from the second build on. */
    private chunks = new WeakMap<LanePath, Chunk | null>();
    /** The same, for a lane built in parts (see `partsOf`): one entry a part. */
    private partChunks = new WeakMap<LanePath, (Chunk | null | undefined)[]>();
    /** The parts themselves: they follow from the path alone. */
    private parts = new WeakMap<LanePath, Part[] | null>();
    private out: MeshBuilder | null = null;
    private key = '';

    clear(): void {
        this.chunks = new WeakMap();
        this.partChunks = new WeakMap();
        this.parts = new WeakMap();
        this.out = null;
        this.key = '';
    }

    /** @internal */
    partsFor(p: LanePath): Part[] | null {
        if (!p.liftStart && !p.liftEnd) return null;
        let parts = this.parts.get(p);
        if (parts === undefined) this.parts.set(p, (parts = partsOf(p)));
        return parts;
    }

    /** @internal */
    builderFor(opts: TessellateOptions, estimate: number): MeshBuilder {
        const key = `${opts.scale}|${opts.origin[0]}|${opts.origin[1]}|${opts.unitsPerMercator ?? 1}`;
        if (key !== this.key) {
            this.chunks = new WeakMap();
            this.partChunks = new WeakMap();
            this.parts = new WeakMap();
            this.key = key;
        }
        if (!this.out) this.out = new MeshBuilder(Math.max(64, estimate * 3), Math.max(192, estimate * 9));
        this.out.reset();
        return this.out;
    }

    /** @internal */
    emit(b: MeshBuilder, p: LanePath, color: Uint8Array, opts: TessellateOptions, before: Vec | null = null, after: Vec | null = null, ends = 0, back = 0, cutStart: Cut | null = null, cutEnd: Cut | null = null, part: Part | null = null): void {
        let parts: (Chunk | null | undefined)[] | undefined;
        if (part) {
            parts = this.partChunks.get(p);
            if (!parts) this.partChunks.set(p, (parts = []));
        }
        const hit = part ? parts![part.index] : this.chunks.get(p);
        // The cuts and the part are compared number by number: written into the key, they were
        // sixteen numbers turned to text for every piece of every build.
        const seams = before || after ? seamKey(before, after) : NO_SEAMS;
        const sizes = ends ? `${opts.width}|${opts.casingWidth}` : '';
        if (hit && hit.startDistance === p.startDistance && hit.color === p.look.color && hit.seams === seams && hit.ends === ends && (!ends || (hit.back === back && hit.sizes === sizes))
            && sameNumbers(hit.cutStart, cutStart) && sameNumbers(hit.cutEnd, cutEnd) && (!part || (hit.from === part.from && hit.to === part.to && sameNumbers(hit.trim, part.trim)))) {
            appendChunk(b, hit);
            return;
        }
        const nv = b.nv;
        const ni = b.ni;
        if (part) emitSlice(b, p, part, color, opts, cutStart, cutEnd);
        else tessellatePath(b, p.coords, p.anchors, color, p.startDistance, opts, before, after, ends, back, cutStart, cutEnd);
        if (hit === undefined) {
            if (part) parts![part.index] = null;
            else this.chunks.set(p, null);
            return;
        }
        const indices = new Uint32Array(b.ni - ni);
        for (let k = 0; k < indices.length; k++) indices[k] = b.i[ni + k] - nv;
        const chunk: Chunk = {
            vertices: b.v.slice(nv * FLOATS_PER_VERTEX, b.nv * FLOATS_PER_VERTEX),
            colors: b.c.slice(nv * 4, b.nv * 4),
            indices,
            vertexCount: b.nv - nv,
            startDistance: p.startDistance,
            color: p.look.color,
            seams,
            ends,
            back,
            sizes,
            cutStart,
            cutEnd,
            from: part ? part.from : 0,
            to: part ? part.to : 0,
            trim: part ? part.trim : null,
        };
        if (part) parts![part.index] = chunk;
        else this.chunks.set(p, chunk);
    }
}

/** The tier a piece is in at one of its ends. */
function tierAtEnd(p: LanePath, atEnd: boolean): number {
    const lift = atEnd ? p.liftEnd : p.liftStart;
    return lift && liftable(p.look) ? lift[0] : p.tier ?? 0;
}

/** A stretch of a lane and the tier it is drawn in: from and to are px along the lane. */
interface Part {
    tier: number;
    from: number;
    to: number;
    /** The cut it starts and ends on, where the lane goes on in another part. */
    cutStart: Cut | null;
    cutEnd: Cut | null;
    trim: Trim | null;
    /** Which part of its lane it is, from 0. */
    index: number;
    /** Where on the lane it starts, or null at the lane's own start, and where it ends. */
    start: Place | null;
    end: Place;
}

/** A point on a polyline: the index of the first coordinate of its segment, and how far into it. */
interface Place {
    i: number;
    t: number;
}

/**
 * How far the two edges of a part stand in, px: on the side of `(uy, -ux)` for a part that runs
 * along `(ux, uy)`, on the other side, and whether that grows from nothing at the part's start
 * to this at its end (1) or falls from this to nothing (0). See `LanePath.trimStart`.
 */
type Trim = [number, number, 0 | 1];

/** Parts under this long, px, are not worth a cut: the lane goes whole to one side of it. */
const MIN_PART = 0.5;

/** The least distance, px, from a cut on a lane to the first vertex of the upper part (see `partsOf`). */
const CUT_ROOM = 1.5;

/**
 * The parts of a lane with a stretch that goes up at an end (see `LanePath.liftStart`), in the
 * lane's order, or null for a piece drawn whole. Where two parts meet the lane is cut square,
 * and both hold the same cut (see `Cut`).
 */
function partsOf(p: LanePath): Part[] | null {
    if ((!p.liftStart && !p.liftEnd) || !liftable(p.look)) return null;
    const c = p.coords;
    if (c.length < 4) return null;
    // Measured once: the cuts and the ends of every part are found in it.
    const run = [0];
    for (let i = 2; i < c.length; i += 2) run.push(run[run.length - 1] + Math.hypot(c[i] - c[i - 2], c[i + 1] - c[i - 1]));
    const total = run[run.length - 1];
    // A cut leans into the upper part (see `CUT_STEP`), so it is put where that part's first
    // vertex is `CUT_ROOM` away: nearer, the lean would fold the part's first quad over. The
    // stretch grows to find the room, as far as `limit` px of the lane.
    const roomy = (reach: number, limit: number): number => {
        for (let k = 1; k < run.length; k++) {
            const at = Math.max(reach, run[k - 1] + CUT_ROOM);
            if (at > limit) break;
            if (at <= run[k]) return at;
        }
        return reach;
    };
    const fromEnd = (reach: number, limit: number): number => {
        for (let k = run.length - 1; k > 0; k--) {
            const at = Math.max(reach, total - run[k] + CUT_ROOM);
            if (at > limit) break;
            if (total - at >= run[k - 1]) return at;
        }
        return reach;
    };
    let a = p.liftStart ? Math.min(p.liftStart[1], total) : 0;
    let z = p.liftEnd ? Math.min(p.liftEnd[1], total - a) : 0;
    if (p.liftStart && p.liftEnd && total - a - z < MIN_PART) {
        // The two stretches meet: the one cut between them is placed for the upper of the two.
        if (p.liftEnd[0] > p.liftStart[0]) {
            z = fromEnd(z, total);
            a = total - z;
        } else {
            a = roomy(a, total);
            z = total - a;
        }
    } else {
        if (p.liftStart) a = roomy(a, total - z);
        if (p.liftEnd) z = fromEnd(z, total - a);
    }
    const base = p.tier ?? 0;
    const spans: [number, number, number][] = [];
    if (a >= MIN_PART) spans.push([p.liftStart![0], 0, a]);
    if (total - z - a >= MIN_PART) spans.push([base, a >= MIN_PART ? a : 0, z >= MIN_PART ? total - z : total]);
    if (z >= MIN_PART) spans.push([p.liftEnd![0], total - z, total]);
    if (!spans.length) return null;
    // Each starts where the one before it ends, and together they are the whole lane.
    spans[0][1] = 0;
    spans[spans.length - 1][2] = total;
    for (let k = 1; k < spans.length; k++) spans[k][1] = spans[k - 1][2];
    const parts: Part[] = [];
    for (const [tier, from, to] of spans) {
        const last = parts[parts.length - 1];
        if (last && last.tier === tier) last.to = to;
        else parts.push({tier, from, to, cutStart: null, cutEnd: null, trim: null, index: parts.length, start: null, end: NO_PLACE});
    }
    // Only a stretch that ends on the lane's own middle is trimmed: where the two stretches
    // meet, the lane lies over its neighbors, or under them, on both sides of the cut.
    if (parts.length > 1 && total - z - a >= MIN_PART) {
        const s = p.trimStart, e = p.trimEnd;
        if (s && a >= MIN_PART && (s[0] > 0 || s[1] > 0)) parts[0].trim = [s[0], s[1], 1];
        if (e && z >= MIN_PART && (e[0] > 0 || e[1] > 0)) parts[parts.length - 1].trim = [e[0], e[1], 0];
    }
    for (let k = 1; k < parts.length; k++) {
        const place = placeAt(c, run, parts[k].from);
        const cut = cutAcross(p, place, parts[k].tier > parts[k - 1].tier);
        parts[k - 1].cutEnd = cut;
        parts[k - 1].end = place;
        parts[k].cutStart = cut;
        parts[k].start = place;
    }
    parts[parts.length - 1].end = placeAt(c, run, total);
    return parts;
}

const NO_PLACE: Place = {i: 0, t: 0};

/**
 * The point `at` px along a polyline, `run` being the distance along at each of its points: in
 * the first segment that ends past `at`, or in the last one that has a length. A line with no
 * length holds no point, and the answer is its start.
 */
function placeAt(c: Polyline, run: number[], at: number): Place {
    const n = run.length;
    let lo = 1, hi = n;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (run[mid] > at) hi = mid;
        else lo = mid + 1;
    }
    let k = lo < n ? lo : n - 1;
    // A line may end on a repeated point: its end is the end of the segment before.
    while (k > 1 && run[k] === run[k - 1]) k--;
    const i = k * 2 - 2;
    const l = Math.hypot(c[i + 2] - c[i], c[i + 3] - c[i + 1]);
    return l > 0 ? {i, t: Math.max(0, Math.min(1, (at - run[k - 1]) / l))} : NO_PLACE;
}

/** The square cut of a lane at a place on it, leaning forward where the part after it is the upper one. */
function cutAcross(p: LanePath, place: Place, forward: boolean): Cut {
    const c = p.coords, a = p.anchors;
    const {i, t} = place;
    const dx = c[i + 2] - c[i], dy = c[i + 3] - c[i + 1];
    const l = Math.hypot(dx, dy) || 1;
    const ux = dx / l, uy = dy / l;
    const lean = forward ? CUT_STEP : -CUT_STEP;
    return [uy, -ux, uy, -ux, lean * ux, lean * uy, a[i] + (a[i + 2] - a[i]) * t, a[i + 1] + (a[i + 3] - a[i + 1]) * t];
}

/** Builds one part of a lane: its stretch of the line, with the point at each end that a cut needs. */
function emitSlice(b: MeshBuilder, p: LanePath, part: Part, color: Uint8Array, opts: TessellateOptions, cutStart: Cut | null, cutEnd: Cut | null): void {
    const c = p.coords, a = p.anchors;
    const s = part.start, e = part.end;
    // The lane's points from the segment the part starts in to the one it ends in, with the
    // first and the last moved to the part's own ends.
    const from = s ? s.i : 0;
    const whole = e.i >= from;
    const coords = whole ? c.slice(from, e.i + 4) : [0, 0, 0, 0], anchors = whole ? a.slice(from, e.i + 4) : [0, 0, 0, 0];
    const move = (at: number, i: number, t: number) => {
        coords[at] = c[i] + (c[i + 2] - c[i]) * t;
        coords[at + 1] = c[i + 1] + (c[i + 3] - c[i + 1]) * t;
        anchors[at] = a[i] + (a[i + 2] - a[i]) * t;
        anchors[at + 1] = a[i + 1] + (a[i + 3] - a[i + 1]) * t;
    };
    if (s) {
        move(0, s.i, s.t);
    } else if (!whole) {
        coords[0] = c[0];
        coords[1] = c[1];
        anchors[0] = a[0];
        anchors[1] = a[1];
    }
    // The lane's own last point as it is: a piece that joins there holds the same numbers.
    if (!(e.t > 1 - 1e-9)) {
        move(coords.length - 2, e.i, e.t);
    } else if (!whole) {
        coords[2] = c[e.i + 2];
        coords[3] = c[e.i + 3];
        anchors[2] = a[e.i + 2];
        anchors[3] = a[e.i + 3];
    }
    // The distance along runs on from the lane's start, so a pattern laid over the fill does too.
    tessellatePath(b, coords, anchors, color, p.startDistance, opts, null, null, 0, 0, cutStart, cutEnd, part.from, part.trim);
}

function appendChunk(b: MeshBuilder, chunk: Chunk): void {
    b.reserve(chunk.vertexCount, chunk.indices.length);
    b.v.set(chunk.vertices, b.nv * FLOATS_PER_VERTEX);
    b.c.set(chunk.colors, b.nv * 4);
    const base = b.nv;
    for (let k = 0; k < chunk.indices.length; k++) b.i[b.ni + k] = chunk.indices[k] + base;
    b.nv += chunk.vertexCount;
    b.ni += chunk.indices.length;
}

export interface TessellateOptions {
    /** Pixels per Mercator unit at the layout zoom. */
    scale: number;
    /** Mercator position mapped to anchor (0, 0): the reference tile's corner. */
    origin: [number, number];
    /** Anchor units per Mercator unit (EXTENT * 2^tileZoom). Default 1. */
    unitsPerMercator?: number;
    /** Route ids in drawing order; each becomes one index range. Default: one range for everything. */
    drawOrder?: string[];
    /**
     * Lane fill width at the layout zoom, px. With it, a dotted look gets
     * one quad per dot, which stays round at a bend.
     */
    width?: number;
    /** The casing's width at the layout zoom, px: how far a dash's casing reaches past it. */
    casingWidth?: number;
    cache?: TessellateCache;
}

export function tessellate(paths: LanePath[], opts: TessellateOptions): Mesh {
    let est = 0;
    for (const p of paths) est += p.coords.length;
    const cache = opts.cache ?? null;
    const b = cache ? cache.builderFor(opts, est) : new MeshBuilder(Math.max(64, est * 3), Math.max(192, est * 9));
    const colorCache = new Map<string, Uint8Array>();
    const groups: [number, number][] = [];
    const groupRoutes: string[] = [];
    const groupLooks: LaneLook[] = [];
    const groupDots: [number, number][] = [];
    const groupPieces: Piece[][] = [];
    const groupDotPieces: Piece[][] = [];
    const groupTiers: number[] = [];
    // A group per look, since the dash is a uniform; within a tier a route's groups stay
    // adjacent, in the drawing order.
    const byRoute = new Map<string, Map<LaneLook, LanePath[]>>();
    const tierSet = new Set<number>();
    /** The lanes built in parts. */
    const split = new Map<LanePath, Part[]>();
    for (const p of paths) {
        let byLook = byRoute.get(p.route);
        if (!byLook) byRoute.set(p.route, (byLook = new Map()));
        let l = byLook.get(p.look);
        if (!l) byLook.set(p.look, (l = []));
        l.push(p);
        tierSet.add(p.tier ?? 0);
        const parts = cache ? cache.partsFor(p) : partsOf(p);
        if (parts) {
            split.set(p, parts);
            for (const part of parts) tierSet.add(part.tier);
        }
    }
    const tiers = [...tierSet].sort((x, y) => x - y);
    const cuts = tiers.length > 1 ? tierCuts(paths) : null;
    const order = opts.drawOrder ?? [...byRoute.keys()];
    const back = endBack(opts.width, opts.casingWidth);
    // What each piece is built with, worked out over all the pieces of its route's look: the
    // dashes of a route run on from tier to tier, so their ends are settled before the pieces
    // are dealt out to their tiers.
    // `byTier`: which of the list each tier holds a piece or a part of, so a tier reads its own
    // pieces and not every piece of the map.
    interface Planned {
        look: LaneLook; color: Uint8Array; list: LanePath[]; before: (Vec | null)[]; after: (Vec | null)[]; ends: number[];
        parts: (Part[] | undefined)[]; cuts: ([Cut | null, Cut | null] | undefined)[]; byTier: Map<number, number[]>;
    }
    const planned = new Map<string, Planned[]>();
    for (const rid of order) {
        const byLook = byRoute.get(rid);
        if (!byLook || planned.has(rid)) continue;
        const plans: Planned[] = [];
        planned.set(rid, plans);
        for (const [look, list] of byLook) {
            let c = colorCache.get(look.color);
            if (!c) colorCache.set(look.color, (c = parseColor(look.color)));
            const rules = cutsDashes(look) ? endRules(list, look, opts.width, opts.casingWidth, back) : null;
            const plan: Planned = {look, color: c, list, before: [], after: [], ends: [], parts: [], cuts: [], byTier: new Map()};
            const inTier = (tier: number, k: number) => {
                const ks = plan.byTier.get(tier);
                if (!ks) plan.byTier.set(tier, [k]);
                else if (ks[ks.length - 1] !== k) ks.push(k);
            };
            for (let k = 0; k < list.length; k++) {
                const p = list[k];
                let cut = cuts?.get(p);
                const parts = split.get(p);
                plan.parts.push(parts);
                plan.cuts.push(cut);
                if (parts) for (const part of parts) inTier(part.tier, k);
                else inTier(p.tier ?? 0, k);
                const before = k > 0 ? seamDirection(list[k - 1], p, true) : null;
                const after = k + 1 < list.length ? seamDirection(p, list[k + 1], false) : null;
                // A seam is joined as a vertex inside a path is, with no cap. Where the pattern
                // runs on across it, it keeps its code: the next piece may be a short one that
                // leaves a dash out, and this one must leave it out too.
                // So must an end the pattern starts inside, or before (see `forkStarts`).
                const seam = (e: number) => rules!.forced[e] || ((rules!.codes[e] % END_OUT) - 1) % 4 === END_JOIN ? rules!.codes[e] : 0;
                // An end the pattern stops at keeps its cap, and so its dash's own end and
                // casing: a cut there would leave the dash chopped off flat.
                if (cut && rules) {
                    const stops = (e: number) => rules!.codes[e] !== 0 && seam(e) === 0;
                    const s0 = !!cut[0] && !before && stops(k * 2), s1 = !!cut[1] && !after && stops(k * 2 + 1);
                    if (s0 || s1) cut = [s0 ? null : cut[0], s1 ? null : cut[1]];
                    plan.cuts[plan.cuts.length - 1] = cut;
                }
                plan.before.push(before);
                plan.after.push(after);
                plan.ends.push(!rules ? 0 : (before || cut?.[0] ? seam(k * 2) : rules.codes[k * 2]) * ENDS_SHIFT + (after || cut?.[1] ? seam(k * 2 + 1) : rules.codes[k * 2 + 1]));
            }
            plans.push(plan);
        }
    }
    for (const tier of tiers) {
        for (const rid of order) {
            for (const plan of planned.get(rid) ?? []) {
                const {look, color: c, list} = plan;
                const held = plan.byTier.get(tier);
                if (!held) continue;
                const start = b.ni;
                const pieces: Piece[] = [];
                for (const k of held) {
                    const p = list[k];
                    const parts = plan.parts[k];
                    const from = b.ni;
                    const cut = plan.cuts[k];
                    if (parts) {
                        for (let q = 0; q < parts.length; q++) {
                            const part = parts[q];
                            if (part.tier !== tier) continue;
                            // The lane's own ends are cut as any piece's are, where a piece of another tier joins.
                            const cutStart = q === 0 ? cut?.[0] ?? null : part.cutStart;
                            const cutEnd = q === parts.length - 1 ? cut?.[1] ?? null : part.cutEnd;
                            if (cache) cache.emit(b, p, c, opts, null, null, 0, 0, cutStart, cutEnd, part);
                            else emitSlice(b, p, part, c, opts, cutStart, cutEnd);
                        }
                    } else if (cache) {
                        cache.emit(b, p, c, opts, plan.before[k], plan.after[k], plan.ends[k], back, cut?.[0] ?? null, cut?.[1] ?? null);
                    } else {
                        tessellatePath(b, p.coords, p.anchors, c, p.startDistance, opts, plan.before[k], plan.after[k], plan.ends[k], back, cut?.[0] ?? null, cut?.[1] ?? null);
                    }
                    if (b.ni > from) addPiece(pieces, from, b.ni - from, p.edge);
                }
                if (b.ni > start) {
                    groups.push([start, b.ni - start]);
                    groupRoutes.push(rid);
                    groupLooks.push(look);
                    groupTiers.push(tier);
                    groupPieces.push(pieces);
                    const dots = b.ni;
                    const dotPieces: Piece[] = [];
                    if (opts.width && look.dash && look.dash[0] === 0 && look.dash[1] > 0) {
                        for (const p of list) {
                            if ((p.tier ?? 0) !== tier) continue;
                            const from = b.ni;
                            dotsOnPath(b, p.coords, p.anchors, c, p.startDistance, look.dash[1] * opts.width, opts);
                            addPiece(dotPieces, from, b.ni - from, p.edge);
                        }
                    }
                    groupDots.push([dots, b.ni - dots]);
                    groupDotPieces.push(dotPieces);
                }
            }
        }
    }
    return {
        vertices: b.v.subarray(0, b.nv * FLOATS_PER_VERTEX),
        colors: b.c.subarray(0, b.nv * 4),
        indices: b.i.subarray(0, b.ni),
        vertexCount: b.nv,
        indexCount: b.ni,
        groups,
        groupRoutes,
        groupTiers,
        groupLooks,
        groupDots,
        groupPieces,
        groupDotPieces,
    };
}

/**
 * One quad per dot, centered where the fragment shader would put it so
 * consecutive pieces keep one rhythm. Corner normals are the unit square's
 * corners, so the shader draws a disc however the path bends.
 */
function dotsOnPath(b: MeshBuilder, px: Polyline, anchorsPx: Polyline, color: Uint8Array, startDistance: number, period: number, opts: TessellateOptions): void {
    const n = px.length / 2;
    if (n < 2) return;
    let total = 0;
    for (let i = 1; i < n; i++) total += Math.hypot(px[i * 2] - px[i * 2 - 2], px[i * 2 + 1] - px[i * 2 - 1]);
    if (total <= 0) return;
    const back = startDistance < 0;
    const s0 = Math.abs(startDistance);
    const lo = back ? s0 - total : s0;
    const {scale, origin} = opts;
    const upm = opts.unitsPerMercator ?? 1;
    let seg = 1, before = 0, len = Math.hypot(px[2] - px[0], px[3] - px[1]);
    // Half open, so a dot on the joint of two pieces belongs to one of them.
    const first = Math.ceil((lo - period / 2) / period);
    const count = Math.max(0, Math.ceil((lo + total - period / 2) / period) - first);
    for (let k = 0; k < count; k++) {
        const center = period / 2 + (back ? first + count - 1 - k : first + k) * period;
        const at = back ? s0 - center : center - s0;
        while (seg < n - 1 && at > before + len) {
            before += len;
            seg++;
            len = Math.hypot(px[seg * 2] - px[seg * 2 - 2], px[seg * 2 + 1] - px[seg * 2 - 1]);
        }
        const t = len > 0 ? Math.max(0, Math.min(1, (at - before) / len)) : 0;
        const i = (seg - 1) * 2, j = seg * 2;
        const x = px[i] + (px[j] - px[i]) * t, y = px[i + 1] + (px[j + 1] - px[i + 1]) * t;
        const gx = anchorsPx[i] + (anchorsPx[j] - anchorsPx[i]) * t, gy = anchorsPx[i + 1] + (anchorsPx[j + 1] - anchorsPx[i + 1]) * t;
        const ax = (gx / scale - origin[0]) * upm, ay = (gy / scale - origin[1]) * upm;
        const v0 = b.vertex(ax, ay, x - gx, y - gy, -1, -1, -1, -1, center, color);
        const v1 = b.vertex(ax, ay, x - gx, y - gy, 1, -1, 1, -1, center, color);
        const v2 = b.vertex(ax, ay, x - gx, y - gy, 1, 1, 1, 1, center, color);
        const v3 = b.vertex(ax, ay, x - gx, y - gy, -1, 1, -1, 1, center, color);
        b.tri(v0, v1, v2);
        b.tri(v0, v2, v3);
    }
}

function seamKey(before: Vec | null, after: Vec | null): string {
    return `${before ? before.join() : ''}|${after ? after.join() : ''}`;
}

/** `seamKey` of a piece with no seam. */
const NO_SEAMS = '|';

/** Whether two cuts, or two trims, hold the same numbers, or are both none. */
function sameNumbers(a: readonly number[] | null, b: readonly number[] | null): boolean {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) return false;
    return true;
}

/**
 * The cut an end of a piece is drawn with, where the route goes on in another tier: the join
 * of the two pieces as a vertex inside one path would have it, as the vector from the cut
 * point to its corner on the piece's left, the unit normal along it, the step (see `CUT_STEP`)
 * and the anchor of the cut point, in px. Every piece at the joint holds the same numbers, the
 * first two vectors with its own sign, so the two corners of the cut are the same vertices in
 * each and the pieces tile: no pixel of the cut is drawn by two of them or by none. A round cap
 * would reach back over the piece in the lower tier, and the casing of the upper piece's cap
 * would be drawn across the lower piece's fill.
 */
type Cut = [number, number, number, number, number, number, number, number];

/**
 * How far a cut leans into the piece of the upper tier, as a share of what is drawn's half
 * width. A casing is wider than its fill, so its cut lies further in than the fill's: the upper
 * piece's casing starts under that piece's own fill, by this share of the casing's width. On
 * one line, the two would end on edges the rasterizer does not hold equal, and a pixel of the
 * upper casing left bare by its fill is a dark hairline across the lower piece.
 */
const CUT_STEP = 0.1;

/** The unit direction a piece leaves by at an end, out through that end, read past repeated points. */
function outwardAt(c: Polyline, atEnd: boolean): Vec | null {
    const n = c.length;
    if (n < 4) return null;
    if (atEnd) {
        let i = n - 4;
        while (i > 0 && Math.abs(c[i] - c[n - 2]) < 1e-6 && Math.abs(c[i + 1] - c[n - 1]) < 1e-6) i -= 2;
        const dx = c[n - 2] - c[i], dy = c[n - 1] - c[i + 1], l = Math.hypot(dx, dy);
        return l < 1e-6 ? null : [dx / l, dy / l];
    }
    let j = 2;
    while (j + 2 < n && Math.abs(c[j] - c[0]) < 1e-6 && Math.abs(c[j + 1] - c[1]) < 1e-6) j += 2;
    const dx = c[0] - c[j], dy = c[1] - c[j + 1], l = Math.hypot(dx, dy);
    return l < 1e-6 ? null : [dx / l, dy / l];
}

/**
 * A piece is cut where it runs within this of the way through its joint, as a dot product: one
 * that leaves to the side keeps its cap, as a cut would shear it.
 */
const CUT_STRAIGHT = 0.5;

/**
 * The cuts of the pieces that meet a piece of the same route in another tier, at a point both
 * hold exactly (the layout snaps a connector's ends to its lanes'). The cut is the miter between
 * the piece in the lowest tier there and the first piece of another tier, and takes the lowest
 * piece's anchor: a lane's cut end is anchored at its node and a connector's need not be, and
 * between two builds two anchors would draw the one point apart. A turn too sharp to miter
 * keeps its caps.
 */
export function tierCuts(paths: LanePath[]): Map<LanePath, [Cut | null, Cut | null]> | null {
    // A lane that is in tier 0 but for a stretch at an end counts: that end may meet a piece
    // of tier 0, where the route ends inside a merged junction.
    const lifted = new Set<string>();
    for (const p of paths) if ((p.tier ?? 0) > 0 || tierAtEnd(p, false) > 0 || tierAtEnd(p, true) > 0) lifted.add(p.route);
    if (!lifted.size) return null;
    // An end is the piece and whether it is its last point; `y` and `done` are for the grouping.
    interface End {p: LanePath; atEnd: boolean; y: number; done: boolean}
    const tierOf = (e: End) => tierAtEnd(e.p, e.atEnd);
    // Piece ends by the x of their exact point. The few that share one are told apart after, by
    // route and y: a map for each of the three cost more than the cuts they found.
    // Only where an end above tier 0 lies can two tiers meet, and most ends are not near one.
    const ends = new Map<number, End[]>();
    for (const p of paths) {
        if (!lifted.has(p.route) || p.coords.length < 4) continue;
        const c = p.coords;
        if (tierAtEnd(p, false) > 0 && !ends.has(c[0])) ends.set(c[0], []);
        if (tierAtEnd(p, true) > 0 && !ends.has(c[c.length - 2])) ends.set(c[c.length - 2], []);
    }
    for (const p of paths) {
        if (!lifted.has(p.route) || p.coords.length < 4) continue;
        const c = p.coords, n = c.length;
        for (let at = 0; at < 2; at++) {
            const list = ends.get(at ? c[n - 2] : c[0]);
            if (list) list.push({p, atEnd: at === 1, y: at ? c[n - 1] : c[1], done: false});
        }
    }
    const cuts = new Map<LanePath, [Cut | null, Cut | null]>();
    const cutAt = (list: End[]) => {
        let low = list[0], mixed = false;
        for (const e of list) {
            if (tierOf(e) !== tierOf(list[0])) mixed = true;
            if (tierOf(e) < tierOf(low)) low = e;
        }
        if (!mixed) return;
        const arrive = outwardAt(low.p.coords, low.atEnd);
        if (!arrive) return;
        // The way through the joint, out of the lowest piece and into the piece of another tier
        // that goes on straightest from it: at a fork, whichever came first could be the branch
        // that turns too sharply to miter, and the straight one would keep its cap for it.
        const nPrevX = arrive[1], nPrevY = -arrive[0];
        let jx = 0, jy = 0, cosHalf = 0;
        for (const e of list) {
            if (tierOf(e) === tierOf(low)) continue;
            const away = outwardAt(e.p.coords, e.atEnd);
            if (!away) continue;
            const nNextX = -away[1], nNextY = away[0];
            const x = nPrevX + nNextX, y = nPrevY + nNextY;
            const l = Math.hypot(x, y);
            if (l < 1e-9) continue;
            const cos = (x * nNextX + y * nNextY) / l;
            if (cos > cosHalf) {
                cosHalf = cos;
                jx = x / l;
                jy = y / l;
            }
        }
        if (!(cosHalf > 1e-6) || 1 / cosHalf > MITER_LIMIT) return;
        const miter = 1 / cosHalf;
        // The through direction: its left normal is the join.
        const tx = -jy, ty = jx;
        const a = low.p.anchors, an = a.length;
        const ax = low.atEnd ? a[an - 2] : a[0], ay = low.atEnd ? a[an - 1] : a[1];
        for (const e of list) {
            const own = outwardAt(e.p.coords, e.atEnd);
            if (!own) continue;
            // The piece's direction of travel at the joint, against the way through it.
            const along = (e.atEnd ? 1 : -1) * (own[0] * tx + own[1] * ty);
            if (Math.abs(along) < CUT_STRAIGHT) continue;
            const sign = along > 0 ? 1 : -1;
            let pair = cuts.get(e.p);
            if (!pair) cuts.set(e.p, (pair = [null, null]));
            pair[e.atEnd ? 1 : 0] = [sign * jx * miter, sign * jy * miter, sign * jx, sign * jy, CUT_STEP * tx, CUT_STEP * ty, ax, ay];
        }
    };
    for (const shared of ends.values()) {
        if (shared.length < 2) continue;
        for (const first of shared) {
            if (first.done) continue;
            // The ends at this one's point, of its route, in the order the pieces came: nearly
            // always all that share the x.
            let list = shared;
            for (const e of shared) {
                if (e.y === first.y && e.p.route === first.p.route) continue;
                list = shared.filter((o) => o.y === first.y && o.p.route === first.p.route);
                break;
            }
            for (const e of list) e.done = true;
            if (list.length > 1) cutAt(list);
        }
    }
    return cuts;
}

/**
 * Cuts the segment that runs from within `back` px of an end of a line to beyond `END_MAX_BACK`
 * of it, `END_CLEAR` or more from both its vertices. Only a long segment is cut, in its
 * straight run, so no join changes shape.
 */
function splitNearEnd(pts: number[], anc: number[], last: boolean, back: number): void {
    const n = pts.length / 2;
    let at = 0;
    for (let k = 1; k < n; k++) {
        // From the end backward: i is the vertex nearer the end, o the one further.
        const i = last ? n - k : k - 1, o = last ? n - k - 1 : k;
        const l = Math.hypot(pts[o * 2] - pts[i * 2], pts[o * 2 + 1] - pts[i * 2 + 1]);
        if (at >= back) return;
        if (at + l > END_MAX_BACK) {
            // back is at most 44, so the cut lies under 56 back, and the further vertex over 72.
            const t = (Math.max(back, at + END_CLEAR) - at) / l;
            const mix = (a: number[], c: number) => a[i * 2 + c] + (a[o * 2 + c] - a[i * 2 + c]) * t;
            const where = Math.max(i, o) * 2;
            const px = mix(pts, 0), py = mix(pts, 1), ax = mix(anc, 0), ay = mix(anc, 1);
            pts.splice(where, 0, px, py);
            anc.splice(where, 0, ax, ay);
            return;
        }
        at += l;
    }
}

/**
 * Cuts the segment that holds the middle of a line there, if it reaches within `back` px of
 * both ends: a segment tells its fragments of one end, and on a piece of one or two segments
 * the other end's run would have no ribbon. The middle of a segment is as far from its joins as
 * a point of it can be, so no join changes shape. A piece too short to cut stays whole: the
 * far limit in its codes keeps its one run and its caps to the same dashes.
 */
function splitMiddle(pts: number[], anc: number[], backStart: number, backEnd: number, ownStart: number, ownEnd: number): void {
    const n = pts.length / 2;
    let total = 0;
    for (let i = 1; i < n; i++) total += Math.hypot(pts[i * 2] - pts[i * 2 - 2], pts[i * 2 + 1] - pts[i * 2 - 1]);
    const middle = meetingPlace(total, ownStart, ownEnd);
    let at = 0;
    for (let i = 1; i < n; i++) {
        const l = Math.hypot(pts[i * 2] - pts[i * 2 - 2], pts[i * 2 + 1] - pts[i * 2 - 1]);
        if (at + l > middle) {
            const t = (middle - at) / l;
            // A vertex there already, or near enough, serves.
            if (at >= backStart || total - at - l >= backEnd || t * l < 1 || (1 - t) * l < 1) return;
            const mix = (a: number[], k: number) => a[i * 2 - 2 + k] + (a[i * 2 + k] - a[i * 2 - 2 + k]) * t;
            pts.splice(i * 2, 0, mix(pts, 0), mix(pts, 1));
            anc.splice(i * 2, 0, mix(anc, 0), mix(anc, 1));
            return;
        }
        at += l;
    }
}

/**
 * Where along a piece `total` long the ribbon stops telling of its start and tells of its end:
 * the middle, unless the pattern starts inside one end (see `forkStarts`). That end tells as far
 * as its start reaches, `ownStart` or `ownEnd` px, for the other end knows no start.
 */
function meetingPlace(total: number, ownStart: number, ownEnd: number): number {
    let at = total / 2;
    if (ownStart > 0) at = Math.max(at, Math.min(total, ownStart));
    if (ownEnd > 0) at = Math.min(at, Math.max(0, total - ownEnd));
    return at;
}

/** The two codes of a piece, its start's and its end's, as one number. */
const ENDS_SHIFT = 2 ** 18;

/**
 * How near two ends lie to be one point, px, and the cells they are sought in. Pieces that
 * meet were cut at one point, so they agree far more closely; the cells beside an end's own
 * are searched too, so that no rounding of two nearly equal numbers can part them.
 */
const MEET = 1 / 64;
const MEET_CELL = 1 / 16;

function polylineLength(c: Polyline): number {
    let l = 0;
    for (let i = 2; i < c.length; i += 2) l += Math.hypot(c[i] - c[i - 2], c[i + 1] - c[i - 1]);
    return l;
}

/** Two pieces that leave a point within 60 degrees of each other lie one along the other. */
const FOLD_BACK = 0.5;

/**
 * Per end, how far inside it the pattern starts, px, where a branch leaves a fork along
 * another branch; null if no end has such a start.
 *
 * Two connectors leave the end of one lane along the same line before they part. Where the
 * route's distance runs down one and up the other, their patterns do not fit: each draws its
 * own dashes, at its own places, on ground the other also covers, and two dashes that overlap
 * at an angle show as one shape with odd corners. So the branch that the distance does not
 * carry on into from the lane gives way: its pattern starts beyond the last point at which a
 * dash of it would touch a dash of another branch or of the lane, which is where the two
 * fills come within a casing width, and a cap's reach further. A dash that start cuts is
 * closed there, as at any end.
 *
 * Only the pattern gives way. The piece keeps its geometry, so a solid pass, the highlight's,
 * is whole, and so is what a fade or a hit test reads. The start lies no further in than a
 * code can say for the whole width of the ribbon (`most`), and nothing further along the
 * branches is read, so the work at a fork does not grow with the length of its pieces.
 *
 * Branches that both carry the distance on draw their dashes at the same places and part as
 * the branches do: neither gives way.
 */
function forkStarts(list: LanePath[], look: LaneLook, width: number | undefined, casing: number | undefined, back: number, meet: Meetings): Float64Array | null {
    const w = width ?? 0, rim = casing ?? w / 4, dash = look.dash![0] * w, period = dash + look.dash![1] * w;
    const most = Math.floor(back - (w / 2 + rim + 1));
    if (!(w > 0 && dash > 0 && period > dash) || most < 1) return null;
    const {distance, facing, mates} = meet;
    const round = look.dashCap === 'round', cap = round || look.dashCap === 'square' ? w / 2 : 0;
    // How far a branch is read: to the furthest start, and as far again as a dash there reaches.
    const span = most + w + rim + cap;
    // The unit direction from an end into its piece, over its first px: a shorter segment
    // may point anywhere.
    const into = (e: number): Vec | null => {
        const c = list[e >> 1].coords, m = c.length, at = e & 1 ? m - 2 : 0, step = e & 1 ? -2 : 2;
        let dx = 0, dy = 0;
        for (let i = at + step; i >= 0 && i < m; i += step) {
            dx = c[i] - c[at];
            dy = c[i + 1] - c[at + 1];
            if (Math.hypot(dx, dy) >= 1) break;
        }
        const l = Math.hypot(dx, dy);
        return l < 1e-6 ? null : [dx / l, dy / l];
    };
    const lies = (a: number, c: number): boolean => {
        const u = into(a), v = into(c);
        return !!u && !!v && u[0] * v[0] + u[1] * v[1] > FOLD_BACK;
    };
    // The line from an end through its piece and the pieces that carry on from it, `span` long.
    const follow = (e: number): number[] => {
        const pts: number[] = [];
        const seen = new Set<number>();
        let total = 0;
        for (let g: number | undefined = e; g !== undefined && !seen.has(g >> 1) && total < span;) {
            seen.add(g >> 1);
            const c = list[g >> 1].coords, m = c.length;
            for (let i = 0; i < m && total < span; i += 2) {
                const j = g & 1 ? m - 2 - i : i;
                if (!pts.length) {
                    pts.push(c[j], c[j + 1]);
                    continue;
                }
                const ax = pts[pts.length - 2], ay = pts[pts.length - 1], l = Math.hypot(c[j] - ax, c[j + 1] - ay);
                if (l < 1e-9) continue;
                const t = Math.min(1, (span - total) / l);
                pts.push(ax + (c[j] - ax) * t, ay + (c[j + 1] - ay) * t);
                total += l * t;
            }
            const far: number = g ^ 1;
            const on: number[] = mates[far].filter((f) => facing[f] === -facing[far] && !lies(far, f));
            g = on.length === 1 ? on[0] : undefined;
        }
        return pts;
    };
    let starts: Float64Array | null = null;
    for (let e = 0; e < list.length * 2; e++) {
        const on = mates[e].filter((f) => facing[f] === -facing[e]);
        // The branches to give way to: those this end lies along, that carry on from a piece
        // before the fork. This end carries on from none.
        if (!on.length || !on.every((f) => lies(e, f))) continue;
        const others = on.filter((f) => mates[f].some((t) => t !== e && facing[t] === -facing[f] && !lies(f, t)));
        if (!others.length) continue;
        // The dashes drawn around the fork, as straight stretches: ax, ay, bx, by, and how
        // far a square cap reaches past each end.
        const drawn: number[] = [];
        const lines = new Set<number>(others);
        for (const f of others) for (const t of mates[f]) if (t !== e && facing[t] === -facing[f]) lines.add(t);
        for (const g of lines) {
            const line = follow(g), x = distance(g), way = -facing[g];
            let d = 0;
            for (let i = 2; i < line.length; i += 2) {
                const ax = line[i - 2], ay = line[i - 1], dx = line[i] - ax, dy = line[i + 1] - ay, l = Math.hypot(dx, dy);
                // The dashes that lie on this stretch, by their distances along the route.
                const s0 = x + way * d, s1 = s0 + way * l, lo = Math.min(s0, s1), hi = Math.max(s0, s1);
                for (let j = Math.floor((lo - dash) / period); j * period < hi; j++) {
                    const from = Math.max(lo, j * period), to = Math.min(hi, j * period + dash);
                    if (to - from < 1e-9) continue;
                    const t0 = (from - s0) / (s1 - s0), t1 = (to - s0) / (s1 - s0);
                    const first = Math.min(t0, t1), last = Math.max(t0, t1);
                    // A cap is at an end of the dash, not where the line bends inside it.
                    const ends = (s: number) => Math.abs(s - j * period) < 1e-6 || Math.abs(s - j * period - dash) < 1e-6 ? cap : 0;
                    drawn.push(ax + dx * first, ay + dy * first, ax + dx * last, ay + dy * last, ends(s0 + (s1 - s0) * first), ends(s0 + (s1 - s0) * last));
                }
                d += l;
            }
        }
        // How near a point lies to the fill of one of them.
        const gap = (x: number, y: number): number => {
            let best = Infinity;
            for (let i = 0; i < drawn.length; i += 6) {
                const ax = drawn[i], ay = drawn[i + 1], dx = drawn[i + 2] - ax, dy = drawn[i + 3] - ay, l = Math.hypot(dx, dy);
                if (l < 1e-9) continue;
                const u = ((x - ax) * dx + (y - ay) * dy) / l, v = Math.abs((x - ax) * dy - (y - ay) * dx) / l;
                const along = round
                    ? Math.max(0, -u, u - l)
                    : Math.max(0, -u - drawn[i + 4], u - l - drawn[i + 5]);
                best = Math.min(best, round ? Math.hypot(along, v) - w / 2 : Math.hypot(along, Math.max(0, v - w / 2)));
            }
            return best;
        };
        // The last px along this branch, as far as `most`, at which a dash of it touches one.
        const mine = follow(e), x = distance(e), way = -facing[e];
        let last = -1, d = 0;
        for (let i = 2; i < mine.length && d <= most; i += 2) {
            const ax = mine[i - 2], ay = mine[i - 1], dx = mine[i] - ax, dy = mine[i + 1] - ay, l = Math.hypot(dx, dy);
            if (l < 1e-9) continue;
            for (let t = Math.ceil(d) - d; t <= l && d + t <= most; t += 1) {
                // A square cap is part of the dash's rectangle; a round one is in its capsule.
                const at = x + way * (d + t), inDash = at - Math.floor(at / period) * period, reach = round ? 0 : cap;
                if (inDash > dash + reach && inDash < period - reach) continue;
                const px = ax + dx * t / l, py = ay + dy * t / l, nx = -dy / l * w / 2, ny = dx / l * w / 2;
                // Its middle and its two sides; a round dash is as wide only at its middle.
                const near = round ? gap(px, py) - w / 2 : Math.min(gap(px, py), gap(px + nx, py + ny), gap(px - nx, py - ny));
                if (near < rim) last = d + t;
            }
            d += l;
        }
        if (last < 0) continue;
        if (!starts) starts = new Float64Array(list.length * 2);
        // A dash the start cuts is closed there with its cap, which reaches back toward the fork.
        starts[e] = Math.min(most, Math.ceil(last + 1 + cap));
    }
    return starts;
}

/** Where the pieces of one look of a route meet. An end is twice its piece, plus one for the piece's end. */
interface Meetings {
    /** Each end's distance along the route. */
    distance: (e: number) => number;
    /** Which way along the route an end faces out of its piece: 1 up the distance, -1 down it. */
    facing: Int8Array;
    /** The ends each end meets: those of other pieces at its point, where the route's distance runs on. */
    mates: number[][];
}

function meetings(list: LanePath[]): Meetings {
    const n = list.length;
    // Each piece's reach along the route, lo to hi, whichever way it is traveled.
    const lo = new Float64Array(n), hi = new Float64Array(n);
    // The ends that take part, in cells: e is twice the piece, plus one for its end.
    const cells = new Map<string, number[]>();
    const ex = new Float64Array(n * 2), ey = new Float64Array(n * 2);
    for (let k = 0; k < n; k++) {
        const p = list[k], m = p.coords.length;
        const from = Math.abs(p.startDistance), len = m < 4 ? 0 : polylineLength(p.coords);
        const to = p.startDistance < 0 ? from - len : from + len;
        lo[k] = Math.min(from, to);
        hi[k] = Math.max(from, to);
        // A piece with no length joins nothing.
        if (len < 1e-6) continue;
        for (const e of [k * 2, k * 2 + 1]) {
            ex[e] = e & 1 ? p.coords[m - 2] : p.coords[0];
            ey[e] = e & 1 ? p.coords[m - 1] : p.coords[1];
            const key = `${Math.floor(ex[e] / MEET_CELL)},${Math.floor(ey[e] / MEET_CELL)}`;
            const cell = cells.get(key);
            if (cell) cell.push(e);
            else cells.set(key, [e]);
        }
    }
    const distance = (e: number) => (list[e >> 1].startDistance < 0) === ((e & 1) === 0) ? hi[e >> 1] : lo[e >> 1];
    const facing = new Int8Array(n * 2);
    for (let e = 0; e < n * 2; e++) facing[e] = distance(e) === hi[e >> 1] && hi[e >> 1] > lo[e >> 1] ? 1 : -1;
    const mates: number[][] = [];
    for (let e = 0; e < n * 2; e++) mates.push([]);
    for (const cell of cells.values()) {
        for (const a of cell) {
            const cx = Math.floor(ex[a] / MEET_CELL), cy = Math.floor(ey[a] / MEET_CELL);
            for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
                for (const c of cells.get(`${cx + dx},${cy + dy}`) ?? []) {
                    // Each pair once; the two ends of one piece are a loop, not a joint; and the
                    // route's distance must run on, or the two patterns do not fit each other.
                    if (c <= a || c >> 1 === a >> 1) continue;
                    if (Math.abs(ex[a] - ex[c]) > MEET || Math.abs(ey[a] - ey[c]) > MEET || Math.abs(distance(a) - distance(c)) > 0.5) continue;
                    mates[a].push(c);
                    mates[c].push(a);
                }
            }
        }
    }
    return {distance, facing, mates};
}

/**
 * The code of each end of the pieces of one look of a route, two a piece: its start's, then
 * its end's (see `END_STEP`).
 *
 * Pieces that meet at a point where the route's distance runs on carry one pattern, and form a
 * run. Where it ends, the pattern stops. A dash is drawn if enough of it lies inside the run:
 * half a lane width, or half the dash if that is less. Under it, the dash would be a sliver
 * that is nearly all casing. That is decided here, on the run, so both ends of a piece and
 * both pieces at a joint draw the same dashes. A fragment could not decide it: it knows one
 * end, and its numbers differ in the last bits from its neighbor's.
 *
 * Where a route forks, each branch is a run of its own with the pieces before the fork, so a
 * branch that ends just inside a dash leaves it out though the other branch draws it.
 *
 * Ends at one point whose distances differ, as where a loop closes on its start, are ends of
 * two patterns and each stops there.
 */
function endRules(list: LanePath[], look: LaneLook, width: number | undefined, casing?: number, back = 0): {codes: Float64Array; forced: Uint8Array} {
    const n = list.length;
    const out = new Float64Array(n * 2);
    // The ends whose code holds at a seam too (see `forkStarts`).
    const forced = new Uint8Array(n * 2);
    const meet = meetings(list);
    const {distance, facing, mates} = meet;
    // Where a branch gives way at a fork, its pattern starts inside its end. A piece that lies
    // wholly before the start draws nothing, and the rest of the way falls to the piece after.
    const starts = forkStarts(list, look, width, casing, back, meet);
    const dead = new Uint8Array(n);
    const lane = width ?? 0;
    const startRoom = (look.dashCap === 'round' || look.dashCap === 'square' ? lane / 2 : 0) + (casing ?? lane / 4) + 1;
    if (starts) {
        const lengths = new Map<number, number>();
        const length = (k: number) => {
            let l = lengths.get(k);
            if (l === undefined) lengths.set(k, (l = polylineLength(list[k].coords)));
            return l;
        };
        const queue: number[] = [];
        for (let e = 0; e < n * 2; e++) if (starts[e] > 0) queue.push(e);
        for (let e = queue.pop(); e !== undefined; e = queue.pop()) {
            // The patterns part here: neither piece carries the other's on.
            for (const f of mates[e]) mates[f] = mates[f].filter((g) => g !== e);
            const next = mates[e ^ 1].filter((f) => facing[f] === -facing[e ^ 1]);
            mates[e] = [];
            forced[e] = 1;
            const left = starts[e] - length(e >> 1);
            if (left < 0) continue;
            dead[e >> 1] = 1;
            forced[e ^ 1] = 1;
            for (const f of mates[e ^ 1]) mates[f] = mates[f].filter((g) => g !== (e ^ 1));
            mates[e ^ 1] = [];
            // The pieces after it start where it ends, with nothing before them to carry on
            // from. Past a fork of its own the rest of the start is lost: each branch there
            // begins as it would. Else the next piece has the rest, and at least room for
            // the cap and casing of a dash the start cuts: where two pieces of a connector
            // are joined, no cap lies past the end to draw them on.
            for (const f of next) forced[f] = 1;
            if (next.length === 1 && !dead[next[0] >> 1]) {
                starts[next[0]] = Math.max(starts[next[0]], Math.floor(left), Math.ceil(startRoom));
                queue.push(next[0]);
            }
        }
    }
    // Where each end's pattern stops if it stops there: at the end, or inside it at a start.
    const bound = (e: number) => distance(e) - facing[e] * (starts ? starts[e] : 0);
    /**
     * How far the pattern runs from each end, down the distance and up it: through the end's
     * own piece, or out of it into the pieces that carry on from there, and on through
     * theirs. Where the route forks, the furthest branch counts for the piece before the
     * fork, and each branch has its own reach: a short branch is not drawn as if it were the
     * long one. Ends are taken furthest first, so each finds the ones beyond it done, and the
     * pass is repeated until nothing changes: ends that meet may differ by half a px, so a
     * piece shorter than that can come before the end it runs on from.
     */
    const reach = [new Float64Array(n * 2), new Float64Array(n * 2)];
    const all = Array.from({length: n * 2}, (_, e) => e);
    for (const way of [-1, 1]) {
        const r = reach[way > 0 ? 1 : 0];
        for (let e = 0; e < n * 2; e++) r[e] = bound(e);
        const order = all.filter((e) => facing[e] === way).sort((a, c) => (bound(c) - bound(a)) * way);
        // A reach only grows, toward one of the ends' own distances, so the passes end.
        for (let changed = true; changed;) {
            changed = false;
            for (const g of order) {
                for (const f of mates[g]) {
                    if (facing[f] !== -way || (r[f ^ 1] - r[g]) * way <= 0) continue;
                    r[g] = r[f ^ 1];
                    changed = true;
                }
            }
        }
        for (let e = 0; e < n * 2; e++) if (facing[e] === -way && facing[e ^ 1] === way) r[e] = r[e ^ 1];
    }
    const dash = look.dash![0] * (width ?? 0), period = dash + look.dash![1] * (width ?? 0);
    const least = Math.min((width ?? 0) / 2, dash / 2);
    // NOTHING is no limit a code can hold: a limit of 0 is a real one, 16 px inside the end.
    const NONE = END_NO_LIMIT, NOTHING = -1;
    for (let e = 0; e < n * 2; e++) {
        // Nothing of a piece before a start is drawn, nor of the last build's pattern in a fade.
        if (dead[e >> 1]) {
            out[e] = endCode(END_STOP_DROP, 0, END_NO_LIMIT - 1);
            continue;
        }
        // The pattern runs on only into a piece that leaves the point the way this end faces.
        const joins = mates[e].some((f) => facing[f] === -facing[e]);
        // With no width the pattern is unknown: the middle of each dash decides, at each end alone.
        if (!(period > 0 && dash > 0)) {
            out[e] = endCode(joins ? END_JOIN : END_STOP_GAP, NONE, NONE);
            continue;
        }
        const c0 = reach[0][e], c1 = reach[1][e];
        // Dash j runs from j periods on for one dash length.
        const drawn = (j: number) => {
            const inside = Math.min(j * period + dash, c1) - Math.max(j * period, c0);
            return inside > 1e-9 && inside >= least - 1e-9;
        };
        const x = distance(e), outward = facing[e];
        /**
         * The limit from x toward the run's end that way: the dashes run on, all drawn, to
         * the last one drawn before that end, and the limit falls in the middle of the gap
         * beyond it, to the nearest px. That is half a period, less half a px, from the middle
         * of any dash, so a pattern under 2 px has none. The limit is held within what the
         * code can carry where that keeps it between the same two dashes: the next middle
         * beyond it lies past the run's end, which is not behind x.
         */
        const limit = (way: number): number => {
            let j = way > 0 ? Math.floor(c1 / period) : Math.floor((c0 - dash) / period) + 1;
            let tries = 0;
            while (tries < 3 && !drawn(j)) { j -= way; tries++; }
            // A dash that lies wholly in the run is drawn, so none in three is none at all.
            if (tries === 3) return NOTHING;
            if (period < 2) return NONE;
            const edge = way > 0 ? j * period + dash + (period - dash) / 2 : j * period - (period - dash) / 2;
            const away = (edge - x) * way, most = NONE - 1 - END_LIMIT_ZERO;
            if (away > most && away - period / 2 >= most - 0.5) return NONE;
            return Math.round(Math.min(most, Math.max(-END_LIMIT_ZERO, away))) + END_LIMIT_ZERO;
        };
        const inward = limit(-outward);
        if (joins) {
            const beyond = limit(outward);
            // Nothing of the pattern fits the run: no dash has its middle both sides of the end.
            out[e] = inward === NOTHING || beyond === NOTHING ? endCode(END_JOIN, 0, 0) : endCode(END_JOIN, inward, beyond);
            continue;
        }
        // The dash the end cuts, if it cuts one, or the start inside it does.
        const start = starts ? starts[e] : 0, stop = bound(e);
        const j = Math.floor(stop / period), into = stop - j * period;
        const cuts = into > 1e-9 && into < dash - 1e-9;
        // With nothing to draw, no dash lies wholly inside the end with its middle 16 px outside it.
        out[e] = inward === NOTHING ? endCode(END_STOP_DROP, 0, start > 0 ? start : NONE) : endCode(!cuts ? END_STOP_GAP : drawn(j) ? END_STOP_KEEP : END_STOP_DROP, inward, start > 0 ? start : NONE);
    }
    return {codes: out, forced};
}

/**
 * Where `q` carries on from the end of `p` as the next piece of one connector, cut at a node: the
 * unit direction of `q`'s first segment, read past repeated points as `tessellatePath` reads them.
 * Caps there would only overlap, drawing the anti-aliased casing edge twice and adding two fans
 * per cut, so the seam is joined as a vertex inside one path would be.
 */
function seamDirection(p: LanePath, q: LanePath, last: boolean): Vec | null {
    if (p.kind !== 'connector' || q.kind !== 'connector' || p.between !== q.between || p.route !== q.route) return null;
    const a = p.coords, c = q.coords, n = a.length;
    if (n < 4 || c.length < 4 || a[n - 2] !== c[0] || a[n - 1] !== c[1]) return null;
    if (last) {
        let i = n - 4;
        while (i > 0 && Math.abs(a[i] - a[n - 2]) < 1e-6 && Math.abs(a[i + 1] - a[n - 1]) < 1e-6) i -= 2;
        const dx = a[n - 2] - a[i], dy = a[n - 1] - a[i + 1], l = Math.hypot(dx, dy);
        return l < 1e-6 ? null : [dx / l, dy / l];
    }
    let j = 2;
    while (j + 2 < c.length && Math.abs(c[j] - c[0]) < 1e-6 && Math.abs(c[j + 1] - c[1]) < 1e-6) j += 2;
    const dx = c[j] - c[0], dy = c[j + 1] - c[1], l = Math.hypot(dx, dy);
    return l < 1e-6 ? null : [dx / l, dy / l];
}

/**
 * `before` and `after` are the directions of the pieces this one is joined to at its ends (see
 * `seamDirection`); without one, that end gets a round cap, or with `ends` the cap and the
 * codes of a look with open gaps (see `END_STEP`).
 */
function tessellatePath(b: MeshBuilder, px: Polyline, anchorsPx: Polyline, color: Uint8Array, startDistance: number, opts: TessellateOptions, before: Vec | null = null, after: Vec | null = null, ends = 0, back = 0, cutStart: Cut | null = null, cutEnd: Cut | null = null, alongStart = 0, trim: Trim | null = null): void {
    const pts: number[] = [];
    const anc: number[] = [];
    for (let i = 0; i < px.length; i += 2) {
        const n = pts.length;
        if (n >= 2 && Math.abs(pts[n - 2] - px[i]) < 1e-6 && Math.abs(pts[n - 1] - px[i + 1]) < 1e-6) continue;
        pts.push(px[i], px[i + 1]);
        anc.push(anchorsPx[i], anchorsPx[i + 1]);
    }
    if (pts.length < 4) return;
    // A cut end takes the anchor every piece at its joint shares (see `Cut`).
    if (cutStart) {
        anc[0] = cutStart[6];
        anc[1] = cutStart[7];
    }
    if (cutEnd) {
        anc[anc.length - 2] = cutEnd[6];
        anc[anc.length - 1] = cutEnd[7];
    }
    const endStart = Math.floor(ends / ENDS_SHIFT), endEnd = ends % ENDS_SHIFT;
    // The whole number of each end's code, and what the place across the lane carries.
    const codeStart = endStart % END_OUT, codeEnd = endEnd % END_OUT;
    const sideStart = Math.floor(endStart / END_OUT) * END_ACROSS, sideEnd = Math.floor(endEnd / END_OUT) * END_ACROSS;
    // An end the pattern starts inside (see `forkStarts`) tells the ribbon as far as a dash
    // that start leaves out can reach: half a lane of it may lie beyond the start, and its
    // cap and casing beyond that, at any zoom before the rebuild. Further in, a fragment
    // draws every dash.
    const reachOf = (code: number, side: number) => {
        const start = code && (code - 1) % 4 !== END_JOIN && side / END_ACROSS < END_NO_LIMIT - 1 ? side / END_ACROSS : 0;
        const w = opts.width ?? 0;
        return start > 0 ? Math.min(END_MAX_BACK - END_CLEAR, start + w / 2 + (w / 2 + (opts.casingWidth ?? w / 4)) / 0.6 + 1) : 0;
    };
    const ownStart = reachOf(codeStart, sideStart), ownEnd = reachOf(codeEnd, sideEnd);
    const backStart = Math.max(back, ownStart), backEnd = Math.max(back, ownEnd);
    if (ends) {
        // A segment that runs from near an end to far from it is cut, or its far vertex
        // would not fit the code.
        if (codeEnd) splitNearEnd(pts, anc, true, backEnd);
        if (codeStart) splitNearEnd(pts, anc, false, backStart);
        if (codeStart && codeEnd) splitMiddle(pts, anc, backStart, backEnd, ownStart, ownEnd);
    }
    const n = pts.length / 2;
    const {scale, origin} = opts;
    const upm = opts.unitsPerMercator ?? 1;
    const AX = (i: number) => (anc[i * 2] / scale - origin[0]) * upm;
    const AY = (i: number) => (anc[i * 2 + 1] / scale - origin[1]) * upm;
    const DX = (i: number) => pts[i * 2] - anc[i * 2];
    const DY = (i: number) => pts[i * 2 + 1] - anc[i * 2 + 1];
    // A negative startDistance means the route travels this piece backward.
    const along = new Float64Array(n);
    for (let i = 1; i < n; i++) along[i] = along[i - 1] + Math.hypot(pts[i * 2] - pts[i * 2 - 2], pts[i * 2 + 1] - pts[i * 2 - 1]);
    // `alongStart`: how far along its lane a part begins (see `emitSlice`).
    const S = (i: number) => (startDistance < 0 ? -startDistance - alongStart - along[i] : startDistance + alongStart + along[i]);

    // Which end each segment tells its fragments about: 0 none, 1 the start, 2 the end. Whole
    // segments, as they are, so no vertex is added to the line and no join changes shape.
    const total = along[n - 1];
    const tell = new Uint8Array(n - 1);
    const between = meetingPlace(total, ownStart, ownEnd);
    for (let j = 0; ends && j < n - 1; j++) {
        const s = codeStart > 0 && along[j] < backStart && along[j + 1] <= END_MAX_BACK;
        const e = codeEnd > 0 && total - along[j + 1] < backEnd && total - along[j] <= END_MAX_BACK;
        // On a piece short enough for both, each segment tells of the end it is nearer, and
        // of an end with a start as far as that end reaches: the other knows no start.
        tell[j] = s && e ? (along[j] + along[j + 1] < 2 * between ? 1 : 2) : s ? 1 : e ? 2 : 0;
    }
    // Outward of the start the distance along falls, unless the route travels the piece backward.
    const outStart = startDistance < 0 ? 1 : -1;
    /** The code of vertex i as segment `seg` holds it, or 0 for a plain normal. */
    const told = (seg: number, i: number) => {
        const t = seg >= 0 && seg < n - 1 ? tell[seg] : 0;
        return t === 1 ? outStart * (codeStart * END_STEP + END_RIBBON + along[i]) : t === 2 ? -outStart * (codeEnd * END_STEP + END_RIBBON + total - along[i]) : 0;
    };

    let lastL = -1;
    let lastR = -1;
    const trimmed = !!trim && total > 0;
    // The two corners of the ribbon at a vertex. Every vertex of every piece comes through here,
    // so the cut, which few have, is `cutPair` and not three more arguments of this.
    const pair = (i: number, ex: number, ey: number, nx: number, ny: number, connect: boolean, seg: number) => {
        let tl = 0, tr = 0;
        if (trimmed) {
            const share = trim![2] ? along[i] / total : 1 - along[i] / total;
            tl = trim![0] * share;
            tr = trim![1] * share;
        }
        const code = told(seg, i);
        // A coded vertex gives the distance along of its end, not its own: one value over the
        // whole run, which the shader can compare with the pattern without a pixel disagreeing.
        const ax = AX(i), ay = AY(i), dx = DX(i), dy = DY(i), s = code ? S(tell[seg] === 1 ? 0 : n - 1) : S(i);
        const side = code ? (tell[seg] === 1 ? sideStart : sideEnd) : 0;
        const l = code ? b.vertex(ax, ay, dx, dy, ex, ey, side + 1, code, s, color, tl) : b.vertex(ax, ay, dx, dy, ex, ey, nx, ny, s, color, tl);
        const r = code ? b.vertex(ax, ay, dx, dy, -ex, -ey, side - 1, code, s, color, tr) : b.vertex(ax, ay, dx, dy, -ex, -ey, -nx, -ny, s, color, tr);
        if (connect && lastL >= 0) b.quad(lastL, lastR, l, r);
        lastL = l;
        lastR = r;
    };
    // The same at a cut. `sx`, `sy`: the step of the cut, which moves both corners the same
    // way. `whole`: without the part's trim, as the part across the cut holds the same corners.
    const cutPair = (i: number, ex: number, ey: number, nx: number, ny: number, connect: boolean, seg: number, sx: number, sy: number, whole: boolean) => {
        const share = !trimmed || whole ? 0 : trim![2] ? along[i] / total : 1 - along[i] / total;
        const tl = share && trim![0] * share, tr = share && trim![1] * share;
        const code = told(seg, i);
        // A coded vertex gives the distance along of its end, not its own: one value over the
        // whole run, which the shader can compare with the pattern without a pixel disagreeing.
        const ax = AX(i), ay = AY(i), dx = DX(i), dy = DY(i), s = code ? S(tell[seg] === 1 ? 0 : n - 1) : S(i);
        const side = code ? (tell[seg] === 1 ? sideStart : sideEnd) : 0;
        const l = code ? b.vertex(ax, ay, dx, dy, ex + sx, ey + sy, side + 1, code, s, color, tl) : b.vertex(ax, ay, dx, dy, ex + sx, ey + sy, nx, ny, s, color, tl);
        const r = code ? b.vertex(ax, ay, dx, dy, -ex + sx, -ey + sy, side - 1, code, s, color, tr) : b.vertex(ax, ay, dx, dy, -ex + sx, -ey + sy, -nx, -ny, s, color, tr);
        if (connect && lastL >= 0) b.quad(lastL, lastR, l, r);
        lastL = l;
        lastR = r;
    };
    const fan = (i: number, fromX: number, fromY: number, toX: number, toY: number, ccwOnScreen: boolean, seg = -1) => {
        const code = told(seg, i);
        const ax = AX(i), ay = AY(i), dx = DX(i), dy = DY(i), s = code ? S(tell[seg] === 1 ? 0 : n - 1) : S(i);
        const side = code ? (tell[seg] === 1 ? sideStart : sideEnd) : 0;
        const c = b.vertex(ax, ay, dx, dy, 0, 0, side, code, s, color);
        const a0 = Math.atan2(fromY, fromX);
        let da = Math.atan2(toY, toX) - a0;
        while (da > Math.PI) da -= 2 * Math.PI;
        while (da < -Math.PI) da += 2 * Math.PI;
        // For a semicircle the short side is ambiguous; ccwOnScreen picks it.
        if (Math.abs(Math.abs(da) - Math.PI) < 1e-6) da = ccwOnScreen ? -Math.PI : Math.PI;
        const steps = Math.max(1, Math.ceil((Math.abs(da) * 180) / Math.PI / DEG_PER_TRIANGLE));
        let prev = code ? b.vertex(ax, ay, dx, dy, fromX, fromY, side + 1, code, s, color) : b.vertex(ax, ay, dx, dy, fromX, fromY, fromX, fromY, s, color);
        for (let k = 1; k <= steps; k++) {
            const a = a0 + (da * k) / steps;
            const vx = Math.cos(a), vy = Math.sin(a);
            const cur = code ? b.vertex(ax, ay, dx, dy, vx, vy, side + 1, code, s, color) : b.vertex(ax, ay, dx, dy, vx, vy, vx, vy, s, color);
            b.tri(c, prev, cur);
            prev = cur;
        }
    };

    /**
     * The cap of a look with open gaps: a quad as long as the lane's half width, past the end
     * of the path, in place of the fan. A fan holds one distance along over the whole cap, so
     * it fills with whatever the pattern holds at the end: a round bulge past a dash that
     * ends just there, or a blob of casing alone. In the quad the fragment shader knows where
     * it is across and past the end, so it gives each dash its own shape there.
     */
    const capQuad = (i: number, nx: number, ny: number, outX: number, outY: number, atStart: boolean) => {
        const ax = AX(i), ay = AY(i), dx = DX(i), dy = DY(i), s = S(i);
        const sign = atStart ? outStart : -outStart;
        const near = (atStart ? codeStart : codeEnd) * END_STEP + END_CAP, far = near + END_CAP_SPAN;
        const side = atStart ? sideStart : sideEnd;
        const l0 = b.vertex(ax, ay, dx, dy, nx, ny, side + 1, sign * near, s, color);
        const r0 = b.vertex(ax, ay, dx, dy, -nx, -ny, side - 1, sign * near, s, color);
        const l1 = b.vertex(ax, ay, dx, dy, nx + outX, ny + outY, side + 1, sign * far, s, color);
        const r1 = b.vertex(ax, ay, dx, dy, -nx + outX, -ny + outY, side - 1, sign * far, s, color);
        b.quad(l0, r0, l1, r1);
    };

    // Each segment's unit direction once: a vertex reads the segment before it and after it.
    const sdx = new Float64Array(n - 1);
    const sdy = new Float64Array(n - 1);
    for (let i = 0; i < n - 1; i++) {
        const dx = pts[i * 2 + 2] - pts[i * 2];
        const dy = pts[i * 2 + 3] - pts[i * 2 + 1];
        const l = Math.hypot(dx, dy) || 1;
        sdx[i] = dx / l;
        sdy[i] = dy / l;
    }

    for (let i = 0; i < n; i++) {
        // A cut between tiers: the two corners of the cut and nothing past them.
        // A trimmed part holds the cut whole too, and steps in from it along the cut's own line:
        // two parts that held the one edge between different corners could leave a pixel of it
        // to neither.
        if (i === 0 && cutStart) {
            cutPair(i, cutStart[0], cutStart[1], cutStart[2], cutStart[3], false, i, cutStart[4], cutStart[5], true);
            if (trim && !trim[2]) cutPair(i, cutStart[0], cutStart[1], cutStart[2], cutStart[3], true, i, cutStart[4], cutStart[5], false);
            continue;
        }
        if (i === n - 1 && cutEnd) {
            if (trim && trim[2]) cutPair(i, cutEnd[0], cutEnd[1], cutEnd[2], cutEnd[3], true, i - 1, cutEnd[4], cutEnd[5], false);
            cutPair(i, cutEnd[0], cutEnd[1], cutEnd[2], cutEnd[3], true, i - 1, cutEnd[4], cutEnd[5], true);
            continue;
        }
        const hasPrev = i > 0 || !!before;
        const hasNext = i < n - 1 || !!after;
        const dPrevX = i > 0 ? sdx[i - 1] : before ? before[0] : 0, dPrevY = i > 0 ? sdy[i - 1] : before ? before[1] : 0;
        const dNextX = i < n - 1 ? sdx[i] : after ? after[0] : 0, dNextY = i < n - 1 ? sdy[i] : after ? after[1] : 0;
        const nPrevX = dPrevY, nPrevY = -dPrevX;
        const nNextX = dNextY, nNextY = -dNextX;

        if (!hasPrev) {
            if (codeStart) capQuad(i, nNextX, nNextY, -dNextX, -dNextY, true);
            else fan(i, nNextX, nNextY, -nNextX, -nNextY, true);
            pair(i, nNextX, nNextY, nNextX, nNextY, false, i);
            continue;
        }
        if (!hasNext) {
            pair(i, nPrevX, nPrevY, nPrevX, nPrevY, true, i - 1);
            if (codeEnd) capQuad(i, nPrevX, nPrevY, dPrevX, dPrevY, false);
            else fan(i, nPrevX, nPrevY, -nPrevX, -nPrevY, false);
            continue;
        }
        // A seam with the next piece: this piece ends, and the next starts, on the join's miter.
        const seamEnd = i === n - 1, seamStart = i === 0;
        let jx = nPrevX + nNextX;
        let jy = nPrevY + nNextY;
        const jl = Math.hypot(jx, jy);
        if (jl < 1e-9) {
            if (!seamStart) {
                pair(i, nPrevX, nPrevY, nPrevX, nPrevY, true, i - 1);
                fan(i, nPrevX, nPrevY, -nPrevX, -nPrevY, false, i - 1);
            }
            if (!seamEnd) pair(i, nNextX, nNextY, nNextX, nNextY, false, i);
            continue;
        }
        jx /= jl;
        jy /= jl;
        const cosHalf = jx * nNextX + jy * nNextY;
        const miterLen = cosHalf > 1e-6 ? 1 / cosHalf : Infinity;
        if (miterLen <= MITER_LIMIT) {
            // One pair for both segments, unless they tell of different ends: then one each,
            // in the same place.
            pair(i, jx * miterLen, jy * miterLen, jx, jy, true, seamStart ? i : i - 1);
            if (!seamStart && !seamEnd && told(i - 1, i) !== told(i, i)) pair(i, jx * miterLen, jy * miterLen, jx, jy, false, i);
        } else {
            const cross = dPrevX * dNextY - dPrevY * dNextX;
            // Right turn on screen (cross > 0 in y-down): outside is the left side.
            const outsideLeft = cross > 0;
            // At a seam the piece before draws the round join, and the piece after starts past it.
            if (!seamStart) {
                pair(i, nPrevX, nPrevY, nPrevX, nPrevY, true, i - 1);
                if (outsideLeft) fan(i, nPrevX, nPrevY, nNextX, nNextY, false, i - 1);
                // Mirrored, the right side sweeps the other way round a semicircle to reach the tip.
                else fan(i, -nPrevX, -nPrevY, -nNextX, -nNextY, true, i - 1);
            }
            if (!seamEnd) pair(i, nNextX, nNextY, nNextX, nNextY, false, i);
        }
    }
}
