/**
 * Direction arrows on the drawn lanes. The caller decides them: for each edge, whether it has
 * arrows, which way they point, and whether the row is centered on the edge's lanes or sits on
 * one route's lane. This module spaces the arrows along runs of edges whose answers agree, and
 * places them on the lane paths of a layout, so they sit on the lanes wherever those are offset.
 *
 * This is not from the papers cited in docs/algorithms.md; it was worked out for this project.
 */

import {mercatorToLngLat, type GraphEdge, type LineGraph} from '../core/graph.js';
import type {LanePath} from '../core/layout.js';
import {parseColor} from './tessellate.js';

export interface ArrowOptions {
    /** CSS color of the arrowhead. Default white. */
    color?: string;
    /** CSS color of its halo. Default #333333. */
    haloColor?: string;
    /** Distance between arrows along a run, px. Default 80. */
    spacing?: number;
    /** The arrow's box height, px, at a zoom. Default 8 at z12 and below, 14.4 at z18 and above. */
    size?: number | ((zoom: number) => number);
    /** Halo width as a share of the size. Default 0.125. */
    haloWidth?: number;
    /**
     * The arrowhead: one outline, or a list of them, each a polygon of 3 or more points in
     * units of the size, about the arrow's center, pointing to +x. 32 points at most in all.
     * Several outlines draw as one shape with one halo: pieces side by side, or with one
     * inside another, a hole. Default a notched chevron.
     */
    shape?: ArrowOutline | ArrowOutline[];
}

export type ArrowOutline = [number, number][];

/**
 * Says what arrows an edge has. `direction` is 1 from the edge's node a to b, -1 from b to a,
 * and 0 for both ways, turn about. With `route` the row sits on that route's lane; without it
 * the row is centered on the edge's lanes. Null or undefined is no arrows.
 */
export type ArrowsFor = (edge: GraphEdge) => {direction: 1 | -1 | 0; route?: string | null} | null | undefined;

/** One placed arrow. */
export interface Arrow {
    edge: number;
    /** The route whose lane it sits on, or null in a row centered on the edge's lanes. */
    route: string | null;
    lngLat: [number, number];
    /** The way it points, in degrees clockwise from north. */
    bearing: number;
}

export const MAX_SHAPE_POINTS = 32;
/** The least normal 32-bit float: a GPU may flush anything smaller to zero. */
const MIN_SIDE_SQUARED = 1.17549435e-38;
/** Tip at 0.94 of the box, back corners at 0.14 and 0.42 either side, notch at 0.32, about the box's center. */
const DEFAULT_SHAPE: ArrowOutline = [[0.44, 0], [-0.36, 0.42], [-0.18, 0], [-0.36, -0.42]];

export interface ResolvedArrows {
    color: Uint8Array;
    haloColor: Uint8Array;
    spacing: number;
    size: (zoom: number) => number;
    haloWidth: number;
    /** The sides of every outline, each as x, y of its start and of its end. */
    shape: Float32Array;
    /** Half the side of the square that holds the shape and its halo, in units of the size. */
    reach: number;
}

const defaultSize = (zoom: number): number => (zoom <= 12 ? 8 : zoom >= 18 ? 14.4 : zoom <= 14 ? 8 + ((zoom - 12) / 2) * 2.4 : 10.4 + (zoom - 14));

export function resolveArrows(opts: ArrowOptions): ResolvedArrows {
    const given = opts.shape ?? DEFAULT_SHAPE;
    const outlines = (Array.isArray(given) && typeof given[0]?.[0] === 'number' ? [given] : given) as ArrowOutline[];
    const point = (p: unknown): boolean => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]);
    if (!Array.isArray(outlines) || !outlines.length || outlines.some((o) => !Array.isArray(o) || o.length < 3 || !o.every(point))
        || outlines.reduce((n, o) => n + o.length, 0) > MAX_SHAPE_POINTS) {
        throw new TypeError(`maplibre-gl-lanes: an arrow \`shape\` is one outline or a list of them, each 3 or more points of [x, y], ${MAX_SHAPE_POINTS} at most in all`);
    }
    const size = opts.size;
    const number = (name: string, value: number): number => {
        if (!Number.isFinite(value) || value < 0) throw new TypeError(`maplibre-gl-lanes: arrow \`${name}\` must be a number, 0 or more, got ${String(value)}`);
        return value;
    };
    if (typeof size === 'number') number('size', size);
    else if (size !== undefined && typeof size !== 'function') throw new TypeError(`maplibre-gl-lanes: arrow \`size\` must be a number or a function of the zoom, got ${String(size)}`);
    const haloWidth = number('haloWidth', opts.haloWidth ?? 0.125);
    let reach = 0;
    const sides: number[] = [];
    for (const outline of outlines) {
        const from = sides.length;
        const points = new Set<string>();
        outline.forEach(([x, y], i) => {
            const [nx, ny] = outline[(i + 1) % outline.length];
            // A point given twice makes a side with no direction to measure a distance from.
            // Judged as the shader holds them: two points may differ here and not there, and
            // it divides by the side's squared length, which must neither vanish nor overflow.
            const ex = Math.fround(nx) - Math.fround(x), ey = Math.fround(ny) - Math.fround(y);
            const squared = Math.fround(ex * ex + ey * ey);
            if (squared >= MIN_SIDE_SQUARED && Number.isFinite(squared)) sides.push(x, y, nx, ny);
            points.add(`${Math.fround(x)},${Math.fround(y)}`);
            reach = Math.max(reach, Math.abs(x), Math.abs(y));
        });
        if (sides.length - from < 3 * 4 || points.size < 3) throw new TypeError('maplibre-gl-lanes: each outline of an arrow `shape` needs 3 different points, with sides a 32-bit float can measure');
    }
    return {
        color: parseColor(opts.color ?? '#ffffff'),
        haloColor: parseColor(opts.haloColor ?? '#333333'),
        spacing: Math.max(1, number('spacing', opts.spacing ?? 80)),
        size: typeof size === 'function' ? size : typeof size === 'number' ? () => size : defaultSize,
        haloWidth,
        shape: Float32Array.from(sides),
        reach: reach + haloWidth,
    };
}

/** The arrows of one edge, and where the edge lies in the run its arrows are spaced along. */
interface Row {
    /** The route whose lane the row follows: the one asked for, or the middle lane's. */
    route: string;
    centered: boolean;
    direction: 1 | -1 | 0;
    /** In Mercator units along the run: where the edge starts, its own length, the run's length. */
    start: number;
    length: number;
    total: number;
    /** The run goes along the edge from a to b. */
    forward: boolean;
}

/** Per edge id. Holds for a graph and the caller's answers, at every zoom and for any built area. */
export type ArrowPlan = Map<number, Row>;

const lanesOf = (e: GraphEdge): string[] => (e.order.length === e.routes.length ? e.order : e.routes);

/**
 * Asks the caller about every edge, and joins the edges into runs. A run follows the chain of
 * the route whose lane the row is on, for as long as the answers agree: both centered or both on
 * that route, and the same direction along the chain. Arrows are counted along the whole run,
 * so they keep their distance across the ends of edges, and a path cut into short edges gets
 * the arrows its length holds, not one for each edge. Runs are measured on the paths' own lines
 * over the whole graph, so a run is the same run when only part of it is built.
 */
export function planArrows(g: LineGraph, arrowsFor: ArrowsFor): ArrowPlan {
    const plan: ArrowPlan = new Map();
    for (const e of g.edges) {
        const answer = arrowsFor(e);
        if (!answer || (answer.direction !== 1 && answer.direction !== -1 && answer.direction !== 0)) continue;
        const lanes = lanesOf(e);
        const centered = answer.route === undefined || answer.route === null;
        // A centered row follows one of the middle lanes' chains. Of the middle two, the same
        // one whichever way the edge runs: lanes are listed left to right along the edge, so
        // the next edge of a path may list them the other way about.
        const low = lanes[(lanes.length - 1) >> 1], high = lanes[lanes.length >> 1];
        const route = centered ? (low < high ? low : high) : answer.route!;
        if (!lanes.includes(route)) continue;
        let length = 0;
        for (let i = 2; i < e.coords.length; i += 2) length += Math.hypot(e.coords[i] - e.coords[i - 2], e.coords[i + 1] - e.coords[i - 1]);
        // A run of its own, until a chain joins it to its neighbors.
        plan.set(e.id, {route, centered, direction: answer.direction, start: 0, length, total: length, forward: true});
    }
    for (const [route, chains] of g.chains) {
        for (const chain of chains) {
            let open: Row[] = [];
            let state = '';
            let at = 0;
            const close = () => {
                for (const row of open) row.total = at;
                open = [];
                state = '';
                at = 0;
            };
            for (const step of chain.steps) {
                const row = plan.get(step.edge);
                if (!row || row.route !== route) {
                    close();
                    continue;
                }
                const now = `${row.centered}|${step.forward ? row.direction : -row.direction}`;
                if (now !== state) close();
                state = now;
                row.start = at;
                row.forward = step.forward;
                open.push(row);
                at += row.length;
            }
            close();
        }
    }
    return plan;
}

export interface ArrowMesh {
    /** Per vertex: anchor x, y (tile units), delta x, y (px from the anchor), and its place in the arrow's own frame, in units of the size. */
    vertices: Float32Array;
    indices: Uint32Array;
    arrows: Arrow[];
    /** The size the deltas were built with, px. */
    size: number;
}

export const ARROW_FLOATS = 6;

export interface PlaceOptions {
    zoom: number;
    /** Pixels per Mercator unit at the layout zoom. */
    scale: number;
    origin: [number, number];
    unitsPerMercator: number;
}

function lengthsOf(coords: ArrayLike<number>): Float64Array {
    const n = coords.length / 2;
    const out = new Float64Array(n);
    for (let i = 1; i < n; i++) out[i] = out[i - 1] + Math.hypot(coords[2 * i] - coords[2 * i - 2], coords[2 * i + 1] - coords[2 * i - 1]);
    return out;
}

/** A lane path at a distance along it: the point, the direction there, and its anchor. */
function at(path: LanePath, lengths: Float64Array, s: number): {x: number; y: number; tx: number; ty: number; gx: number; gy: number} {
    const c = path.coords, g = path.anchors;
    // The first point at or past s, by halving: a long path holds hundreds of arrows.
    let i = 1, hi = lengths.length - 1;
    while (i < hi) {
        const mid = (i + hi) >> 1;
        if (lengths[mid] < s) i = mid + 1;
        else hi = mid;
    }
    const l = lengths[i] - lengths[i - 1];
    const t = l > 0 ? (s - lengths[i - 1]) / l : 0;
    const x0 = c[2 * i - 2], y0 = c[2 * i - 1], x1 = c[2 * i], y1 = c[2 * i + 1];
    return {
        x: x0 + (x1 - x0) * t, y: y0 + (y1 - y0) * t,
        tx: l > 0 ? (x1 - x0) / l : 1, ty: l > 0 ? (y1 - y0) / l : 0,
        gx: g[2 * i - 2] + (g[2 * i] - g[2 * i - 2]) * t, gy: g[2 * i - 1] + (g[2 * i + 1] - g[2 * i - 1]) * t,
    };
}

/**
 * The arrows of a layout: each a square about its place on the lane, turned to point along it.
 * A row centered on an edge's lanes runs along the middle lane, or between the middle two.
 */
export function placeArrows(paths: LanePath[], g: LineGraph, plan: ArrowPlan, style: ResolvedArrows, opts: PlaceOptions): ArrowMesh {
    const size = style.size(opts.zoom);
    // Under a pixel there is nothing to see, and the square's corners would lie far outside
    // the range the shader measures distances in.
    if (!(size >= 1) || !Number.isFinite(size)) return {vertices: new Float32Array(0), indices: new Uint32Array(0), arrows: [], size: 0};
    const lanePaths = new Map<number, Map<string, LanePath>>();
    for (const p of paths) {
        if (p.kind !== 'lane' || p.coords.length < 4 || !plan.has(p.edge)) continue;
        let byRoute = lanePaths.get(p.edge);
        if (!byRoute) lanePaths.set(p.edge, (byRoute = new Map()));
        byRoute.set(p.route, p);
    }
    const vertices: number[] = [];
    const indices: number[] = [];
    const arrows: Arrow[] = [];
    const reach = style.reach + 1 / size;
    // Shorter than this, a run cannot hold an arrowhead with its halo.
    const room = (size * 2 * style.reach) / opts.scale;
    const spacing = style.spacing / opts.scale;

    for (const [id, byRoute] of lanePaths) {
        const row = plan.get(id)!;
        const members = (row.centered ? lanesOf(g.edges[id]) : [row.route]).map((r) => byRoute.get(r)).filter((p) => p !== undefined);
        if (!members.length) continue;
        const both = row.direction === 0;
        if (!(row.total >= room * (both ? 2 : 1)) || !(row.length > 0)) continue;
        const first = members[(members.length - 1) >> 1], second = members[members.length >> 1];
        const len1 = lengthsOf(first.coords), len2 = lengthsOf(second.coords);
        // Both ways shows both, so such a run holds two arrows or none.
        const n = Math.max(both ? 2 : 1, Math.round(row.total / spacing));
        const step = row.total / n;
        // An arrow belongs to the edge its place falls on: at or past the edge's start, and
        // before its end, which is the next edge's start to the last bit. So an arrow at the
        // meeting of two edges is drawn once, by the second.
        const end = row.start + row.length;
        for (let k = Math.max(0, Math.floor(row.start / step - 0.5)); k < n; k++) {
            const place = (k + 0.5) * step;
            if (place < row.start) continue;
            if (place >= end) break;
            const along = (place - row.start) / row.length;
            const share = row.forward ? along : 1 - along;
            const p = at(first, len1, share * len1[len1.length - 1]), q = at(second, len2, share * len2[len2.length - 1]);
            const x = (p.x + q.x) / 2, y = (p.y + q.y) / 2;
            const gx = (p.gx + q.gx) / 2, gy = (p.gy + q.gy) / 2;
            // Turn about along the run, whichever way each of its edges happens to run.
            const way = both ? (k % 2 === 1) === row.forward ? -1 : 1 : row.direction;
            let tx = (p.tx + q.tx) * way, ty = (p.ty + q.ty) * way;
            const tl = Math.hypot(tx, ty) || 1;
            tx /= tl;
            ty /= tl;
            const ax = (gx / opts.scale - opts.origin[0]) * opts.unitsPerMercator;
            const ay = (gy / opts.scale - opts.origin[1]) * opts.unitsPerMercator;
            const base = vertices.length / ARROW_FLOATS;
            for (const [cx, cy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
                const lx = cx * reach, ly = cy * reach;
                vertices.push(ax, ay, x - gx + (lx * tx - ly * ty) * size, y - gy + (lx * ty + ly * tx) * size, lx, ly);
            }
            indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
            arrows.push({
                edge: id, route: row.centered ? null : row.route,
                lngLat: mercatorToLngLat(x / opts.scale, y / opts.scale),
                bearing: ((Math.atan2(tx, -ty) * 180) / Math.PI + 360) % 360,
            });
        }
    }
    return {vertices: Float32Array.from(vertices), indices: Uint32Array.from(indices), arrows, size};
}
