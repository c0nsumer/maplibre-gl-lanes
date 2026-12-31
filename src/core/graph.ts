/**
 * The "line graph" of Bast, Brosi & Storandt. Routes that share a path must
 * share its vertex coordinates exactly, as anything derived from OSM does.
 */

import type {Polyline} from './geometry.js';
import type {Feature as GJFeature, LineString, MultiLineString} from 'geojson';

/** The part of a route's look a `LaneStyle` callback may override per edge, field by field. */
export interface LaneAppearance {
    /** CSS color of the lane fill. */
    color?: string;
    /**
     * [dash, gap] in lane widths, read as a MapLibre dash array. Gaps show
     * `dashColor` if given, else the map: each dash then has its own casing.
     * `[0, gap]` draws round dots, which unlike MapLibre's stay round at
     * every zoom.
     */
    dash?: [number, number];
    /** Fills the gaps of a dashed lane, which makes a two-color pattern. */
    dashColor?: string;
    /** Dash ends, as MapLibre's line-cap draws them on a dashed line. Default 'butt'. */
    dashCap?: 'butt' | 'round' | 'square';
}

export interface RouteMeta extends LaneAppearance {
    id: string;
    color: string;
    name?: string;
    /** Draw the casing under this route. Default true. */
    casing?: boolean;
}

export interface GraphNode {
    id: number;
    /** Web Mercator position in [0, 1] world units. */
    x: number;
    y: number;
    /** One per incident edge end, in no particular order. */
    ports: Port[];
    transitions: NodeTransition[];
}

export interface NodeTransition {
    route: string;
    /** Indices into `ports`. */
    from: number;
    to: number;
}

export interface Port {
    edge: number;
    end: 'a' | 'b';
}

export interface GraphEdge {
    id: number;
    a: number;
    b: number;
    /** Mercator polyline from node a to node b. */
    coords: Polyline;
    routes: string[];
    /** Per route: +1 a->b, -1 b->a, 0 both or unknown. */
    direction: Map<string, 1 | -1 | 0>;
    /** Left-to-right lane order when traveling a->b. */
    order: string[];
    /** Sideways shift of the bundle, in lanes, positive = left of a->b; see `stabilizeLanes`. */
    baseline?: number;
    /** @internal Filled lazily by the layout. */
    bounds?: {minX: number; minY: number; maxX: number; maxY: number};
    /** @internal Filled lazily by the layout; see `simplifyRank`. */
    simplifyRank?: Float64Array;
    /**
     * The path is one-way, from `LineGraphOptions.onewayProperty`: a route's `direction` here
     * is the way it must travel, not only the way its line was drawn.
     */
    oneway?: boolean;
    /**
     * Where `onewayProperty` says the path is one-way, `reversible`, or `alternating`: the way
     * the features on the edge run in their own coordinate order, 1 from a to b, -1 from b to
     * a. Absent where they disagree. On a one-way edge it is the way the path runs, which a
     * directed route's own direction does not say: it may ride against it.
     */
    drawn?: 1 | -1;
    /** Values of the `uniformProperties` along this edge, when any were requested. */
    properties?: Record<string, unknown>;
}

export interface LineGraph {
    nodes: GraphNode[];
    edges: GraphEdge[];
    routes: Map<string, RouteMeta>;
    /** Per route, in travel order. */
    chains: Map<string, RouteChain[]>;
    /** Per directed route: every edge it rides, in riding order, once for each time it does. */
    rides?: Map<string, RideStep[]>;
}

/** One edge of a directed route's ride. */
export interface RideStep {
    edge: number;
    /** Ridden a to b. */
    forward: boolean;
    /** The ride comes here from the step before, at the node the two share. */
    joined: boolean;
}

export interface RouteStep {
    edge: number;
    forward: boolean;
}

export interface RouteChain {
    steps: RouteStep[];
    closed: boolean;
    /** Open chains: the edge whose lane this end merges into, such as a lollipop's stem. */
    mergeStart?: number;
    mergeEnd?: number;
}

export interface LineGraphOptions {
    /** Feature property holding the route id. Default "route". */
    routeProperty?: string;
    /** Feature property holding the route color. Default "color". */
    colorProperty?: string;
    /** Feature property holding the route name. Default "name". */
    nameProperty?: string;
    /** Route metadata keyed by id; overrides per-feature properties. */
    routes?: Record<string, Partial<RouteMeta>>;
    /** Coordinate rounding used to match shared vertices, in degrees. Default 1e-7. */
    snapDegrees?: number;
    /**
     * Feature properties that must stay the same along an edge, kept on
     * `GraphEdge.properties`. Where routes disagree, the first feature wins. Off by default.
     */
    uniformProperties?: string[];
    /**
     * Feature property saying the path is one-way, in the direction the route travels it.
     * `yes`, `true`, `1`, and `-1` (as strings, booleans, or numbers) count as one-way; any
     * other value, `reversible` and `alternating` among them, does not. Where a route meets a
     * node on one-way paths it enters and leaves by different paths, so a lane that leaves the
     * node joins one that arrives rather than another that leaves. An edge ends where the
     * value changes. On a path that is one-way, `reversible`, or `alternating`, an edge also
     * ends where a route's pieces meet head on. Off by default.
     */
    onewayProperty?: string;
    /**
     * Feature property that makes a route directed: the passes of its ride over the feature, as
     * `[first, last, direction]` each. `first` and `last` are whole numbers
     * that place the pass in the route's riding order: the ride goes on from a pass to the one
     * whose `first` is its `last` plus 1, where the two meet. `direction` is 1 along the
     * feature's coordinates and -1 against them. The value may be the array or its JSON text.
     * A feature is ridden whole on every pass and must be a LineString. A directed route has
     * one lane on a path, as any route has. It joins its legs in riding order and not by
     * straightness, and its direction on an edge is that of its ride, whatever `onewayProperty`
     * says of the path: 0 where it rides the edge both ways. Every feature of the route must
     * carry the property, or the route is not directed. Off by default.
     */
    rideProperty?: string;
}

const ONEWAY_VALUES = new Set<unknown>(['yes', 'true', '1', '-1', true, 1, -1]);
/** One-way at times: not one-way for joins, but each piece keeps the direction it is drawn in. */
const SOMETIMES_ONEWAY: ReadonlySet<unknown> = new Set(['reversible', 'alternating']);

type Feature = GJFeature<LineString | MultiLineString>;

/** One pass of a directed route over one elementary edge, before the graph has edges. */
interface PassStep {
    first: number;
    last: number;
    /** Place within its pass, in riding order, and whether it is the pass's last. */
    k: number;
    end: boolean;
    ek: string;
    /** Ridden from the elementary edge's `u` to its `v`, or against. */
    dir: 1 | -1;
    /** Vertex keys, in riding order. */
    from: string;
    to: string;
    joined: boolean;
}

/** A feature's `rideProperty` value as passes, or null where it is not one. */
function parseRide(value: unknown): [number, number, 1 | -1][] | null {
    let v = value;
    if (typeof v === 'string') {
        try {
            v = JSON.parse(v);
        } catch {
            return null;
        }
    }
    if (!Array.isArray(v) || !v.length) return null;
    for (const p of v) {
        if (!Array.isArray(p) || p.length !== 3 || !Number.isSafeInteger(p[0]) || !Number.isSafeInteger(p[1]) || p[0] < 0 || p[1] < p[0] || (p[2] !== 1 && p[2] !== -1)) return null;
    }
    return v as [number, number, 1 | -1][];
}

export function lngLatToMercator(lng: number, lat: number): [number, number] {
    const x = (lng + 180) / 360;
    const s = Math.sin((lat * Math.PI) / 180);
    const y = 0.5 - (0.25 * Math.log((1 + s) / (1 - s))) / Math.PI;
    return [x, y];
}

export function mercatorToLngLat(x: number, y: number): [number, number] {
    const lng = x * 360 - 180;
    const lat = (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI;
    return [lng, lat];
}

interface ElemEdge {
    u: string;
    v: string;
    routes: Map<string, 1 | -1 | 0>;
    props: Record<string, unknown> | null;
    /** The coordinate order of the features on it: 1 from u to v, -1 against, 0 for both. */
    drawn: number;
    /** Route set and uniform property values as one string, built on first use. */
    sig: string | null;
}

export function buildLineGraph(features: GJFeature[], opts: LineGraphOptions = {}): LineGraph {
    const routeProp = opts.routeProperty ?? 'route';
    const colorProp = opts.colorProperty ?? 'color';
    const nameProp = opts.nameProperty ?? 'name';
    const snap = opts.snapDegrees ?? 1e-7;
    // Vertices are matched by their coordinates divided by this: at 0 or less every vertex of a
    // quadrant lands on one key, and the graph comes out empty with nothing said.
    if (!(snap > 0) || !Number.isFinite(snap)) throw new RangeError(`maplibre-gl-lanes: snapDegrees must be a positive number, got ${snap}`);
    const onewayProp = opts.onewayProperty;
    // The one-way value must not change along an edge, so it rides the uniform properties.
    const uniform = onewayProp && !(opts.uniformProperties ?? []).includes(onewayProp)
        ? [...(opts.uniformProperties ?? []), onewayProp]
        : opts.uniformProperties ?? [];
    const routes = new Map<string, RouteMeta>();

    // A route is directed only when every one of its features says how it is ridden: with some
    // left out, the ride has holes, and half a route joined one way and half the other reads
    // worse than a route joined as before.
    const rideProp = opts.rideProperty;
    const rideOf = new Map<Feature, [number, number, 1 | -1][]>();
    const directed = new Set<string>();
    if (rideProp) {
        const without = new Set<string>();
        // A route with no ride at all is an ordinary route and no cause for a warning; one whose
        // every ride is unusable is a mistake in the data, as much as one with some left out.
        const given = new Set<string>();
        for (const f of features as Feature[]) {
            const rid = f.geometry ? f.properties?.[routeProp] : undefined;
            if (rid === undefined || rid === null) continue;
            const value = f.properties?.[rideProp];
            if (value !== undefined && value !== null) given.add(String(rid));
            const ride = f.geometry.type === 'LineString' ? parseRide(value) : null;
            if (ride) {
                rideOf.set(f, ride);
                directed.add(String(rid));
            } else {
                without.add(String(rid));
            }
        }
        for (const rid of without) {
            directed.delete(rid);
            if (given.has(rid)) console.warn(`maplibre-gl-lanes: route ${rid} has \`${rideProp}\` on some of its features only, or on one that is not a LineString or not a list of [first, last, direction]: it is drawn as a route with no ride`);
        }
    }
    const passes = new Map<string, PassStep[]>();

    const vertexPos = new Map<string, [number, number]>();
    const elem = new Map<string, ElemEdge>();
    const adjacency = new Map<string, Set<string>>(); // vertex -> elementary edge keys

    const keyOf = (lng: number, lat: number) => {
        const kx = Math.round(lng / snap);
        const ky = Math.round(lat / snap);
        return `${kx},${ky}`;
    };

    for (const f of features as Feature[]) {
        if (!f.geometry) continue;
        const props = f.properties ?? {};
        const rid = props[routeProp];
        if (rid === undefined || rid === null) continue;
        const routeId = String(rid);
        if (!routes.has(routeId)) {
            const override = opts.routes?.[routeId] ?? {};
            routes.set(routeId, {
                id: routeId,
                color: override.color ?? (props[colorProp] as string) ?? '#888888',
                name: override.name ?? (props[nameProp] as string) ?? undefined,
                dash: override.dash,
                dashColor: override.dashColor,
                dashCap: override.dashCap,
                casing: override.casing,
            });
        }
        const lines = f.geometry.type === 'LineString' ? [f.geometry.coordinates] : f.geometry.type === 'MultiLineString' ? f.geometry.coordinates : [];
        const uniformProps = uniform.length ? Object.fromEntries(uniform.map((k) => [k, props[k]])) : null;
        const ride = directed.has(routeId) ? rideOf.get(f)! : null;
        // A directed route's direction on each piece is set below, once its whole ride is known.
        const segs: {ek: string; forward: boolean; from: string; to: string}[] = [];
        for (const line of lines) {
            let prevKey: string | null = null;
            for (const c of line) {
                const k = keyOf(c[0], c[1]);
                if (!vertexPos.has(k)) vertexPos.set(k, lngLatToMercator(c[0], c[1]));
                if (prevKey !== null && prevKey !== k) {
                    const forward = prevKey < k;
                    const ek = forward ? `${prevKey}|${k}` : `${k}|${prevKey}`;
                    let e = elem.get(ek);
                    if (!e) {
                        e = {u: forward ? prevKey : k, v: forward ? k : prevKey, routes: new Map(), props: uniformProps, drawn: forward ? 1 : -1, sig: null};
                        elem.set(ek, e);
                        for (const vk of [prevKey, k]) {
                            let s = adjacency.get(vk);
                            if (!s) adjacency.set(vk, (s = new Set()));
                            s.add(ek);
                        }
                    }
                    if (e.drawn !== (forward ? 1 : -1)) e.drawn = 0;
                    if (ride) {
                        segs.push({ek, forward, from: prevKey, to: k});
                    } else {
                        const dir = forward ? 1 : -1;
                        const prev = e.routes.get(routeId);
                        e.routes.set(routeId, prev === undefined ? dir : prev === dir ? dir : 0);
                    }
                }
                prevKey = k;
            }
        }
        if (ride) {
            let list = passes.get(routeId);
            if (!list) passes.set(routeId, (list = []));
            const n = segs.length;
            for (const [first, last, d] of ride) {
                for (let k = 0; k < n; k++) {
                    const sg = segs[d > 0 ? k : n - 1 - k];
                    list.push({
                        first, last, k, end: k === n - 1, ek: sg.ek,
                        dir: (sg.forward ? d : -d) as 1 | -1,
                        from: d > 0 ? sg.from : sg.to, to: d > 0 ? sg.to : sg.from,
                        joined: false,
                    });
                }
            }
        }
    }

    // A directed route has one lane on a path, as any route has, and rides it one way or both.
    // What the ride adds is where that lane ends: at the vertices the ride starts at, stops at,
    // or does not go on from. Such a vertex is a node even in the middle of a path, or the edge
    // across it would hold the lane as one unbroken piece and the gap there would be lost.
    const rideCuts = new Set<string>();
    for (const [rid, list] of passes) {
        // Stable, so the steps of one pass stay in the order they were listed.
        list.sort((x, y) => x.first - y.first || x.last - y.last);
        let prev: PassStep | null = null;
        for (const st of list) {
            const ridden = elem.get(st.ek)!.routes;
            const before = ridden.get(rid);
            ridden.set(rid, before === undefined || before === st.dir ? st.dir : 0);
            st.joined = !!prev && prev.to === st.from && (st.k > 0
                ? prev.first === st.first && prev.last === st.last && prev.k === st.k - 1
                : prev.end && prev.last + 1 === st.first);
            if (!st.joined) {
                rideCuts.add(st.from);
                if (prev) rideCuts.add(prev.to);
            }
            // Where the ride turns back onto the piece it came by, it does not go on either,
            // though the two steps meet. Without a node there, a stretch ridden both ways on
            // both sides of the turn would be one edge, and the ride could not be told on it.
            else if (prev!.ek === st.ek) rideCuts.add(st.from);
            prev = st;
        }
        if (prev) rideCuts.add(prev.to);
    }

    // Each vertex is asked several times, from the junction scan and from every walk that
    // passes it, and each answer builds two signatures per incident edge: once each is enough.
    const sigOf = (e: ElemEdge): string => {
        if (e.sig === null) {
            const routeSig = [...e.routes.keys()].sort().join('\0');
            e.sig = routeSig + '\u0001' + (e.props ? JSON.stringify(uniform.map((k) => e.props![k] ?? null)) : '');
        }
        return e.sig;
    };
    // On a one-way path a route's flow is what a junction joins its legs by, and one edge holds
    // one flow per route. So where a route's pieces meet head on, part ways, or one of them is
    // ridden both ways, the vertex becomes a node, and each piece keeps its own flow.
    const flowBreaks = (vk: string, e1: ElemEdge, e2: ElemEdge): boolean => {
        // A path one-way at times has a direction to keep too: the caller may point arrows
        // along it, in the frame of each piece's own coordinates (`GraphEdge.drawn`).
        const value = onewayProp && e1.props ? e1.props[onewayProp] : undefined;
        const sometimes = SOMETIMES_ONEWAY.has(value);
        if (!sometimes && !ONEWAY_VALUES.has(value)) return false;
        // By the way the pieces are drawn, not the way a route goes over them: a directed
        // route rides straight through pieces drawn head on, so its direction cannot tell.
        // On a one-way path only a directed route needs this: any other route's direction
        // is the way its pieces are drawn, and the test below sees them meet.
        if (sometimes || [...e1.routes.keys()].some((r) => passes.has(r))) {
            const headOn = e1.drawn === 0 || e2.drawn === 0 ? e1.drawn !== e2.drawn
                : ((e1.v === vk) === (e1.drawn > 0)) === ((e2.v === vk) === (e2.drawn > 0));
            if (sometimes || headOn) return headOn;
        }
        for (const [r, d1] of e1.routes) {
            const d2 = e2.routes.get(r) ?? 0;
            const in1 = d1 === 0 ? 0 : (e1.v === vk) === (d1 > 0) ? 1 : -1;
            const in2 = d2 === 0 ? 0 : (e2.v === vk) === (d2 > 0) ? 1 : -1;
            if (in1 !== -in2) return true;
        }
        return false;
    };
    // An edge holds one direction per route. So where a stretch a directed route rides both ways
    // meets one it rides one way, the vertex is a node. The route set is the same on both sides
    // of it, so the signatures cannot tell. (Its ride cannot meet itself head on here: where it
    // does not go on through the vertex, `rideCuts` has made the vertex a node already.)
    const rideBreaks = (e1: ElemEdge, e2: ElemEdge): boolean => {
        for (const r of passes.keys()) {
            if ((e1.routes.get(r) === 0) !== (e2.routes.get(r) === 0)) return true;
        }
        return false;
    };
    const junction = new Map<string, boolean>();
    const isJunction = (vk: string): boolean => {
        let is = junction.get(vk);
        if (is === undefined) {
            const inc = adjacency.get(vk)!;
            if (inc.size !== 2 || rideCuts.has(vk)) {
                is = true;
            } else {
                const [k1, k2] = inc;
                const e1 = elem.get(k1)!;
                const e2 = elem.get(k2)!;
                is = sigOf(e1) !== sigOf(e2) || flowBreaks(vk, e1, e2) || rideBreaks(e1, e2);
            }
            junction.set(vk, is);
        }
        return is;
    };

    const nodeIndex = new Map<string, number>();
    const nodes: GraphNode[] = [];
    const nodeFor = (vk: string): number => {
        let id = nodeIndex.get(vk);
        if (id === undefined) {
            const [x, y] = vertexPos.get(vk)!;
            id = nodes.length;
            nodeIndex.set(vk, id);
            nodes.push({id, x, y, ports: [], transitions: []});
        }
        return id;
    };

    const edges: GraphEdge[] = [];
    const visited = new Set<string>();
    /** Per elementary edge of a directed route: its edge, whether it runs a to b, and whether it is the edge's first or last. */
    const placed = new Map<string, {edge: number; forward: boolean; first: boolean; last: boolean}>();

    const walk = (startVk: string, firstEk: string) => {
        const coordsKeys: string[] = [startVk];
        const elemKeys: string[] = [];
        let vk = startVk;
        let ek = firstEk;
        for (;;) {
            visited.add(ek);
            elemKeys.push(ek);
            const e = elem.get(ek)!;
            const next = e.u === vk ? e.v : e.u;
            coordsKeys.push(next);
            vk = next;
            if (isJunction(vk) || vk === startVk) break;
            const inc = [...adjacency.get(vk)!];
            const nk = inc[0] === ek ? inc[1] : inc[0];
            if (visited.has(nk)) break;
            ek = nk;
        }
        const first = elem.get(elemKeys[0])!;
        const a = nodeFor(coordsKeys[0]);
        const b = nodeFor(coordsKeys[coordsKeys.length - 1]);
        const coords: Polyline = [];
        for (const k of coordsKeys) {
            const p = vertexPos.get(k)!;
            coords.push(p[0], p[1]);
        }
        const id = edges.length;
        const direction = new Map<string, 1 | -1 | 0>();
        // A route whose pieces were drawn in different directions along the edge has no one
        // direction on it: 0, whichever piece the walk met first.
        for (let i = 0; i < elemKeys.length; i++) {
            const e = elem.get(elemKeys[i])!;
            // Elementary edges run from the lesser vertex key, not along the walk.
            const walkForward = e.u === coordsKeys[i];
            for (const [r, d] of e.routes) {
                const along = (d === 0 ? 0 : walkForward ? d : -d) as 1 | -1 | 0;
                const prev = direction.get(r);
                direction.set(r, prev === undefined || prev === along ? along : 0);
            }
        }
        const edge: GraphEdge = {id, a, b, coords, routes: [...first.routes.keys()].sort(), direction, order: []};
        if (first.props) {
            const value = onewayProp ? first.props[onewayProp] : undefined;
            if (ONEWAY_VALUES.has(value)) edge.oneway = true;
            if (edge.oneway || SOMETIMES_ONEWAY.has(value)) {
                let drawn = 0;
                for (let i = 0; i < elemKeys.length; i++) {
                    const e = elem.get(elemKeys[i])!;
                    const along = e.u === coordsKeys[i] ? e.drawn : -e.drawn;
                    if (along === 0 || (drawn !== 0 && along !== drawn)) {
                        drawn = 0;
                        break;
                    }
                    drawn = along;
                }
                if (drawn !== 0) edge.drawn = drawn as 1 | -1;
            }
            if (onewayProp && !opts.uniformProperties?.includes(onewayProp)) {
                const {[onewayProp]: _, ...rest} = first.props;
                if (Object.keys(rest).length) edge.properties = rest;
            } else {
                edge.properties = first.props;
            }
        }
        edges.push(edge);
        if (passes.size) {
            elemKeys.forEach((k, i) => placed.set(k, {edge: id, forward: elem.get(k)!.u === coordsKeys[i], first: i === 0, last: i === elemKeys.length - 1}));
        }
        nodes[a].ports.push({edge: id, end: 'a'});
        nodes[b].ports.push({edge: id, end: 'b'});
    };

    for (const vk of adjacency.keys()) {
        if (!isJunction(vk)) continue;
        for (const ek of adjacency.get(vk)!) {
            if (!visited.has(ek)) walk(vk, ek);
        }
    }
    for (const ek of elem.keys()) {
        if (!visited.has(ek)) walk(elem.get(ek)!.u, ek);
    }

    if (!passes.size) return {nodes, edges, routes, chains: deriveChains(nodes, edges, routes)};
    // The ride by edges: a step where it enters each one.
    const rides = new Map<string, RideStep[]>();
    for (const [rid, list] of passes) {
        const steps: RideStep[] = [];
        for (const st of list) {
            const at = placed.get(st.ek)!;
            const forward = at.forward === (st.dir > 0);
            if (forward ? at.first : at.last) steps.push({edge: at.edge, forward, joined: st.joined});
        }
        rides.set(rid, steps);
    }
    return {nodes, edges, routes, chains: deriveChains(nodes, edges, routes, rides), rides};
}

/**
 * Decompose routes into chains and fill `transitions`. A chain continues
 * along the straightest unused edge, so a route that revisits a junction
 * still reads as one ride through it. On one-way edges a route enters a node by
 * one path and leaves by another, so where the node offers a leg that agrees
 * with the arriving one, legs that flow the same way as it are not joined to
 * it; this is not from the cited papers and was worked out for this project.
 */
export function deriveChains(nodes: GraphNode[], edges: GraphEdge[], routes: Map<string, RouteMeta>, rides?: Map<string, RideStep[]>): Map<string, RouteChain[]> {
    for (const n of nodes) n.transitions = [];
    const chains = new Map<string, RouteChain[]>();
    const portIndex = (node: GraphNode, edge: number, end: 'a' | 'b') => node.ports.findIndex((p) => p.edge === edge && p.end === end);
    const outDir = (edge: number, end: 'a' | 'b'): [number, number] => {
        const c = edges[edge].coords;
        let dx: number, dy: number;
        if (end === 'a') {
            dx = c[2] - c[0];
            dy = c[3] - c[1];
        } else {
            const n = c.length;
            dx = c[n - 4] - c[n - 2];
            dy = c[n - 3] - c[n - 1];
        }
        const l = Math.hypot(dx, dy) || 1;
        return [dx / l, dy / l];
    };
    // 1 when the route flows into the node along this edge end, -1 out of it, 0 when unknown.
    const flowAt = (rid: string, edge: number, end: 'a' | 'b'): number => {
        const e = edges[edge];
        if (!e.oneway) return 0;
        const d = e.direction.get(rid) ?? 0;
        if (!d) return 0;
        return (end === 'b') === (d > 0) ? 1 : -1;
    };
    // Both legs flow in, or both out: a route cannot ride from one to the other.
    const clash = (a: number, b: number) => a !== 0 && a === b;

    for (const rid of routes.keys()) {
        // A directed route's chains are its ride, below.
        if (rides?.has(rid)) {
            chains.set(rid, []);
            continue;
        }
        const routeEdges = edges.filter((e) => e.routes.includes(rid));
        if (!routeEdges.length) {
            chains.set(rid, []);
            continue;
        }
        const unused = new Set(routeEdges.map((e) => e.id));
        const degree = new Map<number, number>();
        for (const e of routeEdges) {
            degree.set(e.a, (degree.get(e.a) ?? 0) + 1);
            degree.set(e.b, (degree.get(e.b) ?? 0) + 1);
        }
        const out: RouteChain[] = [];
        const chainEndPorts: {node: number; port: number; chain: RouteChain; end: 'start' | 'end'}[] = [];
        while (unused.size) {
            // Odd-degree nodes are route ends.
            let startEdge: GraphEdge | null = null;
            let startNode = -1;
            for (const id of unused) {
                const e = edges[id];
                if ((degree.get(e.a)! % 2 === 1) && (startEdge === null || startNode !== e.a && startNode !== e.b)) {
                    startEdge = e;
                    startNode = e.a;
                    break;
                }
                if (degree.get(e.b)! % 2 === 1) {
                    startEdge = e;
                    startNode = e.b;
                    break;
                }
            }
            if (!startEdge) {
                const id = Math.min(...unused);
                startEdge = edges[id];
                startNode = startEdge.a;
            }
            const steps: RouteStep[] = [];
            let node = startNode;
            let arriving: [number, number] | null = null;
            let nextEdge: GraphEdge | null = startEdge;
            while (nextEdge) {
                // A loop back to its own node is at this node by both ends, so the node does not
                // say which way it is walked: with its flow where it has one, else as it lies.
                const forward = nextEdge.a !== nextEdge.b ? nextEdge.a === node
                    : !(nextEdge.oneway && (nextEdge.direction.get(rid) ?? 0) < 0);
                steps.push({edge: nextEdge.id, forward});
                unused.delete(nextEdge.id);
                const far = forward ? nextEdge.b : nextEdge.a;
                const farEnd: 'a' | 'b' = forward ? 'b' : 'a';
                const d = outDir(nextEdge.id, farEnd);
                arriving = [-d[0], -d[1]];
                node = far;
                let best: GraphEdge | null = null;
                let bestDot = -Infinity;
                // Two one-way paths that meet head on, with no other way out, still join as before.
                const arrFlow = flowAt(rid, nextEdge.id, farEnd);
                const arrEdge = nextEdge.id;
                const hasAgreeing = arrFlow !== 0 && nodes[node].ports.some((p) =>
                    p.edge !== arrEdge && edges[p.edge].routes.includes(rid) && flowAt(rid, p.edge, p.end) === -arrFlow);
                for (const p of nodes[node].ports) {
                    if (!unused.has(p.edge)) continue;
                    if (hasAgreeing && clash(arrFlow, flowAt(rid, p.edge, p.end))) continue;
                    const o = outDir(p.edge, p.end);
                    const dot = o[0] * arriving[0] + o[1] * arriving[1];
                    if (dot > bestDot + 1e-9 || (Math.abs(dot - bestDot) <= 1e-9 && best && p.edge < best.id)) {
                        bestDot = dot;
                        best = edges[p.edge];
                    }
                }
                nextEdge = best;
            }
            const first = steps[0];
            const last = steps[steps.length - 1];
            const firstNode = first.forward ? edges[first.edge].a : edges[first.edge].b;
            const lastNode = last.forward ? edges[last.edge].b : edges[last.edge].a;
            const closed = steps.length > 1 && firstNode === lastNode;
            const chain: RouteChain = {steps, closed};
            out.push(chain);
            const stepEnd = (s: RouteStep) => ({node: s.forward ? edges[s.edge].b : edges[s.edge].a, end: (s.forward ? 'b' : 'a') as 'a' | 'b'});
            const stepStart = (s: RouteStep) => ({node: s.forward ? edges[s.edge].a : edges[s.edge].b, end: (s.forward ? 'a' : 'b') as 'a' | 'b'});
            const pairs = steps.length - (closed ? 0 : 1);
            for (let i = 0; i < pairs; i++) {
                const s = steps[i];
                const t = steps[(i + 1) % steps.length];
                const n = nodes[stepEnd(s).node];
                n.transitions.push({route: rid, from: portIndex(n, s.edge, stepEnd(s).end), to: portIndex(n, t.edge, stepStart(t).end)});
            }
            if (!closed) {
                chainEndPorts.push({node: firstNode, port: portIndex(nodes[firstNode], first.edge, stepStart(first).end), chain, end: 'start'});
                chainEndPorts.push({node: lastNode, port: portIndex(nodes[lastNode], last.edge, stepEnd(last).end), chain, end: 'end'});
            }
        }
        // An edge carries a route once, so a lollipop's loop end must rejoin the stem.
        const seen = new Set<string>();
        for (const ce of chainEndPorts) {
            const n = nodes[ce.node];
            const own = n.ports[ce.port];
            const arriveDir = outDir(own.edge, own.end).map((v) => -v) as [number, number];
            let best = -1;
            let bestDot = -Infinity;
            n.ports.forEach((p, i) => {
                if (i === ce.port || !edges[p.edge].routes.includes(rid)) return;
                const o = outDir(p.edge, p.end);
                let dot = o[0] * arriveDir[0] + o[1] * arriveDir[1];
                // A leg that agrees in flow beats any that clashes; straightness breaks ties.
                if (clash(flowAt(rid, own.edge, own.end), flowAt(rid, p.edge, p.end))) dot -= 4;
                if (dot > bestDot) {
                    bestDot = dot;
                    best = i;
                }
            });
            if (best < 0) continue;
            const key = `${ce.node}:${Math.min(ce.port, best)}:${Math.max(ce.port, best)}`;
            if (seen.has(key)) continue;
            seen.add(key);
            n.transitions.push({route: rid, from: ce.port, to: best});
            if (ce.end === 'start') ce.chain.mergeStart = n.ports[best].edge;
            else ce.chain.mergeEnd = n.ports[best].edge;
        }
        chains.set(rid, out);
    }
    // A directed route: a join wherever the ride goes on from one edge to the next, and a chain
    // for each run of it. An edge ridden again, on the way back or on a second lap, is in the
    // chains once, and its joins are all kept: a lane may go on two ways.
    for (const [rid, steps] of rides ?? []) {
        const inChain = new Set<number>();
        const joins = new Set<string>();
        const list: RouteChain[] = [];
        chains.set(rid, list);
        let open: RouteChain | null = null;
        steps.forEach((s, i) => {
            const prev = steps[i - 1];
            const joined = s.joined && !!prev;
            if (joined) {
                const n = nodes[prev.forward ? edges[prev.edge].b : edges[prev.edge].a];
                const from = portIndex(n, prev.edge, prev.forward ? 'b' : 'a');
                const to = portIndex(n, s.edge, s.forward ? 'a' : 'b');
                // A join is the same join ridden either way, and coming back by the port it
                // left by is no join: the lane is already there.
                const key = `${n.id}:${Math.min(from, to)}:${Math.max(from, to)}`;
                if (from >= 0 && to >= 0 && from !== to && !joins.has(key)) {
                    joins.add(key);
                    n.transitions.push({route: rid, from, to});
                }
            }
            if (inChain.has(s.edge)) {
                open = null;
                return;
            }
            inChain.add(s.edge);
            if (open && joined) open.steps.push({edge: s.edge, forward: s.forward});
            else list.push((open = {steps: [{edge: s.edge, forward: s.forward}], closed: false}));
        });
    }
    return chains;
}

/** Restrict the graph to a subset of routes. */
export function filterGraph(g: LineGraph, visible: (routeId: string) => boolean): LineGraph {
    // Asked once per route. The edges, the routes, and the rides are each cut down by the
    // answer, and a ride whose route is kept must find every one of its edges kept.
    const answers = new Map<string, boolean>();
    const keep = (r: string): boolean => {
        let answer = answers.get(r);
        if (answer === undefined) answers.set(r, (answer = !!visible(r)));
        return answer;
    };
    const keepEdge = new Map<number, number>();
    const edges: GraphEdge[] = [];
    for (const e of g.edges) {
        const routes = e.routes.filter(keep);
        if (!routes.length) continue;
        keepEdge.set(e.id, edges.length);
        edges.push({...e, id: edges.length, routes, order: [], baseline: undefined, direction: new Map([...e.direction].filter(([r]) => keep(r)))});
    }
    const nodes: GraphNode[] = g.nodes.map((n) => ({
        ...n,
        transitions: [],
        ports: n.ports.filter((p) => keepEdge.has(p.edge)).map((p) => ({edge: keepEdge.get(p.edge)!, end: p.end})),
    }));
    const routes = new Map([...g.routes].filter(([r]) => keep(r)));
    if (!g.rides) return {nodes, edges, routes, chains: deriveChains(nodes, edges, routes)};
    const rides = new Map<string, RideStep[]>();
    for (const [rid, steps] of g.rides) {
        if (keep(rid)) rides.set(rid, steps.map((s) => ({...s, edge: keepEdge.get(s.edge)!})));
    }
    // With every directed route filtered out, the graph is one with no ride, as built without.
    if (!rides.size) return {nodes, edges, routes, chains: deriveChains(nodes, edges, routes)};
    return {nodes, edges, routes, chains: deriveChains(nodes, edges, routes, rides), rides};
}
