/**
 * Directed routes: a route whose features say how they are ridden
 * (`rideProperty`) joins its legs in riding order and knows which way it
 * rides each edge. It has one lane on a path, as any route has.
 */
import {describe, it, expect, vi} from 'vitest';
import {buildLineGraph, filterGraph, type LineGraph} from '../src/core/graph';
import {orderLanes} from '../src/core/order';
import {stabilizeLanes} from '../src/core/baselines';
import {layoutAtZoom} from '../src/core/layout';
import type {Feature} from 'geojson';

const k = 0.001;
const f = (route: string, coords: number[][], ride?: unknown, color = '#d33'): Feature => ({
    type: 'Feature', properties: {route, color, ...(ride === undefined ? {} : {ride})}, geometry: {type: 'LineString', coordinates: coords},
});
const loop = [[2 * k, 0], [3 * k, k], [4 * k, 0], [3 * k, -k], [2 * k, 0]];
// Out along the stem, round the loop, and back along the stem.
const lollipop = () => [
    f('C', [[0, 0], [2 * k, 0]], [[0, 0, 1], [2, 2, -1]]),
    f('C', loop, [[1, 1, 1]]),
];
const build = (features: Feature[]) => {
    const g = buildLineGraph(features, {rideProperty: 'ride'});
    orderLanes(g);
    stabilizeLanes(g, {});
    return g;
};
const style = () => ({spacing: 7, width: 5, casingWidth: 1});
const joinsOf = (g: LineGraph) => g.nodes.flatMap((n) => n.transitions);
const shape = (g: LineGraph) => JSON.stringify({
    nodes: g.nodes, edges: g.edges.map((e) => ({...e, direction: [...e.direction]})), routes: [...g.routes], chains: [...g.chains],
});

describe('a directed route', () => {
    it('is no wider than a route with no ride, and knows which way it rides each edge', () => {
        const g = build(lollipop());
        expect([...g.routes.keys()]).toEqual(['C']);
        expect(g.rides!.has('C')).toBe(true);
        expect(g.edges.every((e) => e.routes.length === 1)).toBe(true);
        // The stem is ridden both ways and has no one direction; the loop has.
        const stem = g.edges.find((e) => e.a !== e.b)!;
        const round = g.edges.find((e) => e.a === e.b)!;
        expect(stem.direction.get('C')).toBe(0);
        expect(Math.abs(round.direction.get('C')!)).toBe(1);
        // Out onto the loop and back off it: two joins.
        expect(joinsOf(g).length).toBe(2);
        expect(joinsOf(g).every((t) => t.from !== t.to)).toBe(true);
        expect(g.rides!.get('C')!.map((s) => s.edge)).toEqual([stem.id, round.id, stem.id]);
        expect(g.rides!.get('C')!.map((s) => s.joined)).toEqual([false, true, true]);
    });

    it('reads the ride from its JSON text as from the list', () => {
        const text = lollipop().map((x) => ({...x, properties: {...x.properties, ride: JSON.stringify(x.properties!.ride)}}));
        expect(shape(build(text))).toBe(shape(build(lollipop())));
    });

    it('rides against the coordinates where the pass says so', () => {
        const along = build([f('C', [[0, 0], [2 * k, 0]], [[0, 0, 1]])]);
        const against = build([f('C', [[0, 0], [2 * k, 0]], [[0, 0, -1]])]);
        expect(along.edges[0].direction.get('C')).toBe(-against.edges[0].direction.get('C')!);
        expect(along.rides!.get('C')![0].forward).toBe(!against.rides!.get('C')![0].forward);
    });

    it('joins its legs in riding order, not by the straightest way through', () => {
        // Two paths cross at the origin. The ride comes in from the west and leaves to the
        // north, then comes in from the south and leaves to the east: it never goes straight.
        const west = [[-2 * k, 0], [0, 0]], north = [[0, 0], [0, 2 * k]], south = [[0, -2 * k], [0, 0]], east = [[0, 0], [2 * k, 0]];
        const plain = build([f('C', west), f('C', north), f('C', south), f('C', east)]);
        const ridden = build([f('C', west, [[0, 0, 1]]), f('C', north, [[1, 1, 1]]), f('C', south, [[3, 3, 1]]), f('C', east, [[4, 4, 1]])]);
        const center = (g: LineGraph) => g.nodes.find((n) => n.ports.length === 4)!;
        const pairs = (g: LineGraph) => center(g).transitions.map((t) => [t.from, t.to].map((p) => {
            const e = g.edges[center(g).ports[p].edge];
            const far = center(g).ports[p].end === 'a' ? e.coords.slice(-2) : e.coords.slice(0, 2);
            const c = [center(g).x, center(g).y];
            return Math.abs(far[0] - c[0]) > Math.abs(far[1] - c[1]) ? (far[0] < c[0] ? 'W' : 'E') : far[1] < c[1] ? 'N' : 'S';
        }).sort().join('')).sort();
        expect(pairs(plain)).toEqual(['EW', 'NS']);
        expect(pairs(ridden)).toEqual(['ES', 'NW']);
    });

    it('ends its lane at a dead end it turns round at', () => {
        const g = build([f('E', [[0, 0], [2 * k, 0]], [[0, 0, 1], [1, 1, -1]])]);
        expect(g.edges.length).toBe(1);
        expect(g.edges[0].direction.get('E')).toBe(0);
        expect(joinsOf(g)).toEqual([]);
        const L = layoutAtZoom(g, 17, style);
        expect(L.paths.length).toBe(1);
        expect(L.paths[0].coords.every(Number.isFinite)).toBe(true);
    });

    it('splits an edge where a stretch ridden both ways meets one ridden one way', () => {
        // Out along A-B-C, back along C-B only: B is a vertex two features share.
        const g = build([
            f('C', [[0, 0], [k, 0]], [[0, 0, 1]]),
            f('C', [[k, 0], [2 * k, 0]], [[1, 1, 1], [2, 2, -1]]),
        ]);
        expect(g.edges.map((e) => Math.abs(e.direction.get('C')!)).sort()).toEqual([0, 1]);
    });

    it('ends its lane where the ride starts in the middle of a path, and where it has a gap', () => {
        // B to C, back through B to A, and back to B: the start is a vertex two features share
        // and nothing else marks.
        const mid = build([
            f('C', [[k, 0], [2 * k, 0]], [[0, 0, 1], [1, 1, -1]]),
            f('C', [[0, 0], [k, 0]], [[2, 2, -1], [3, 3, 1]]),
        ]);
        expect(mid.edges.length).toBe(2);
        expect(mid.rides!.get('C')!.length).toBe(4);
        const gap = build([
            f('C', [[0, 0], [k, 0]], [[0, 0, 1]]),
            f('C', [[k, 0], [2 * k, 0]], [[3, 3, 1]]),
        ]);
        expect(gap.edges.length).toBe(2);
        expect(joinsOf(gap)).toEqual([]);
    });

    it('ends its lane where the ride turns back in the middle of a path it rides both ways', () => {
        // Out to the middle and back, then out to the far end and back: both halves are ridden
        // both ways, and only the turn tells them apart.
        const g = build([
            f('C', [[0, 0], [k, 0]], [[0, 0, 1], [1, 1, -1], [2, 2, 1], [5, 5, -1]]),
            f('C', [[k, 0], [2 * k, 0]], [[3, 3, 1], [4, 4, -1]]),
        ]);
        expect(g.edges.length).toBe(2);
        expect(g.rides!.get('C')!.map((s) => s.edge)).toEqual([0, 0, 0, 1, 1, 0]);
        expect(g.rides!.get('C')!.map((s) => s.forward === g.rides!.get('C')![0].forward)).toEqual([true, false, true, true, false, false]);
    });

    it('keeps one-way pieces drawn head to head as edges of their own', () => {
        const oneway = (coords: number[][], ride: unknown): Feature => ({...f('C', coords, ride), properties: {route: 'C', color: '#d33', ride, oneway: 'yes'}});
        const g = buildLineGraph([oneway([[0, 0], [2 * k, 0]], [[0, 0, 1]]), oneway([[4 * k, 0], [2 * k, 0]], [[1, 1, -1]])], {rideProperty: 'ride', onewayProperty: 'oneway'});
        expect(g.edges.length).toBe(2);
        expect(g.edges.every((e) => e.oneway && e.drawn !== undefined)).toBe(true);
    });

    it('is not directed with a ride on some of its features only, or with none that can be read', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const some = buildLineGraph([f('C', [[0, 0], [2 * k, 0]], [[0, 0, 1]]), f('C', loop)], {rideProperty: 'ride'});
            expect(warn).toHaveBeenCalledTimes(1);
            expect(some.rides).toBeUndefined();
            expect(some.rides).toBeUndefined();
            const bad = buildLineGraph([f('D', [[0, 0], [k, 0]], [[0, 0, 0]])], {rideProperty: 'ride'});
            expect(warn).toHaveBeenCalledTimes(2);
            expect(bad.rides).toBeUndefined();
        } finally {
            warn.mockRestore();
        }
    });

    it('leaves a graph with no ride exactly as it is built without the option', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const features = [
                f('A', [[0, 0], [2 * k, 0], [4 * k, k]]),
                f('B', [[0, 0], [2 * k, 0], [2 * k, 2 * k]], undefined, '#36c'),
                f('A', loop),
            ];
            const without = buildLineGraph(features);
            const withOption = buildLineGraph(features, {rideProperty: 'ride'});
            expect(shape(withOption)).toBe(shape(without));
            expect(withOption.rides).toBeUndefined();
            expect(warn).not.toHaveBeenCalled();
        } finally {
            warn.mockRestore();
        }
    });

    it('keeps its ride when other routes are filtered out, and loses it when it is', () => {
        const g = build([...lollipop(), f('B', [[0, 0], [2 * k, 0], [2 * k, 2 * k]], undefined, '#36c')]);
        const kept = filterGraph(g, (r) => r === 'C');
        expect(kept.rides!.get('C')!.length).toBe(g.rides!.get('C')!.length);
        expect(kept.rides!.get('C')!.every((s) => kept.edges[s.edge].routes.includes('C'))).toBe(true);
        // With no directed route left it is a graph with no ride, as one built without.
        expect(filterGraph(g, (r) => r === 'B').rides).toBeUndefined();
    });

    it('filters by the first answer for a route, should the filter change its mind', () => {
        const g = build([...lollipop(), f('X', [[0, 0], [2 * k, 0]], undefined, '#2a2')]);
        let asked = 0;
        // Yes to every route the first time it is asked about, and no ever after.
        const once = new Set<string>();
        const shown = filterGraph(g, (r) => {
            asked++;
            if (once.has(r)) return false;
            once.add(r);
            return true;
        });
        expect(asked).toBe(2);
        expect(shown.edges.length).toBe(g.edges.length);
        expect(shown.rides!.get('C')!.length).toBe(g.rides!.get('C')!.length);
    });

    it('lays out beside other routes', () => {
        const g = build([...lollipop(), f('B', [[0, 0], [2 * k, 0], [2 * k, 2 * k]], undefined, '#36c')]);
        expect(g.edges.find((e) => e.routes.length === 2)!.routes.slice().sort()).toEqual(['B', 'C']);
        for (const z of [12, 14, 16, 18]) {
            const L = layoutAtZoom(g, z, style);
            expect(L.paths.every((p) => p.coords.every(Number.isFinite))).toBe(true);
            expect(L.drawOrder.slice().sort()).toEqual(['B', 'C']);
        }
    });
});
