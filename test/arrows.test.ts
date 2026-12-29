/**
 * Direction arrows: the caller says which edges have them (`ArrowsFor`), `planArrows` joins the
 * edges into runs, and `placeArrows` puts the arrows on a layout.
 */
import {describe, it, expect} from 'vitest';
import {buildLineGraph, type LineGraph} from '../src/core/graph';
import {orderLanes} from '../src/core/order';
import {stabilizeLanes} from '../src/core/baselines';
import {layoutAtZoom} from '../src/core/layout';
import {planArrows, placeArrows, resolveArrows, type ArrowOptions, type ArrowsFor} from '../src/render/arrows';
import type {Feature} from 'geojson';

const k = 0.001;
const f = (route: string, coords: number[][], props: Record<string, unknown> = {}): Feature => ({
    type: 'Feature', properties: {route, color: '#d33', ...props}, geometry: {type: 'LineString', coordinates: coords},
});
const build = (features: Feature[], uniformProperties: string[] = []) => {
    const g = buildLineGraph(features, {onewayProperty: 'oneway', uniformProperties});
    orderLanes(g);
    stabilizeLanes(g, {});
    return g;
};
const style = () => ({spacing: 7, width: 5, casingWidth: 1});
const line = [[0, 0], [4 * k, 0]];
const place = (g: LineGraph, arrowsFor: ArrowsFor, arrows: ArrowOptions = {}) => {
    const L = layoutAtZoom(g, 16, style);
    return placeArrows(L.paths, g, planArrows(g, arrowsFor), resolveArrows(arrows), {zoom: 16, scale: L.scale, origin: [0, 0], unitsPerMercator: 1}).arrows;
};
/** East or west, for arrows on a path that runs east. */
const ways = (arrows: {bearing: number}[]) => arrows.map((a) => (Math.abs(a.bearing - 90) < 1 ? 'east' : Math.abs(a.bearing - 270) < 1 ? 'west' : 'other'));
/** The way east along the edge, as a direction of the edge. */
const east = (g: LineGraph, edge = 0) => (g.nodes[g.edges[edge].a].x < g.nodes[g.edges[edge].b].x ? 1 : -1);

describe('what the caller reads to decide', () => {
    it('finds which way a one-way, reversible, or alternating path is drawn', () => {
        for (const oneway of ['yes', 'reversible', 'alternating']) {
            const along = build([f('A', line, {oneway})]), against = build([f('A', [...line].reverse(), {oneway})]);
            expect(along.edges[0].drawn).toBe(east(along));
            expect(against.edges[0].drawn).toBe(-east(against));
        }
        expect(build([f('A', line)]).edges[0].drawn).toBeUndefined();
    });

    it('keeps reversible pieces drawn head to head as edges of their own', () => {
        const half = [[0, 0], [2 * k, 0]], other = [[4 * k, 0], [2 * k, 0]];
        const g = build([f('A', half, {oneway: 'reversible'}), f('A', other, {oneway: 'reversible'})]);
        expect(g.edges.length).toBe(2);
        expect(g.edges.every((e) => !e.oneway)).toBe(true);
        // Each piece its own way: the caller's answer in each one's frame points them apart.
        expect(new Set(ways(place(g, (e) => ({direction: e.drawn!}))))).toEqual(new Set(['east', 'west']));
        // The same two pieces with no such value are one edge, as before.
        expect(build([f('A', half), f('A', other)]).edges.length).toBe(1);
        // A directed route rides straight through them; they are two pieces all the same.
        const ridden = buildLineGraph([f('A', half, {oneway: 'reversible', ride: [[0, 0, 1]]}), f('A', other, {oneway: 'reversible', ride: [[1, 1, -1]]})], {onewayProperty: 'oneway', rideProperty: 'ride'});
        expect(ridden.edges.map((e) => e.drawn! * east(ridden, e.id)).sort()).toEqual([-1, 1]);
    });
});

describe('where the arrows go', () => {
    it('places none unasked, and a row pointing the way asked', () => {
        const g = build([f('A', line)]);
        expect(place(g, () => null)).toEqual([]);
        expect(place(g, () => undefined)).toEqual([]);
        const out = place(g, () => ({direction: east(g)}));
        expect(out.length).toBeGreaterThan(1);
        expect(new Set(ways(out))).toEqual(new Set(['east']));
        expect(new Set(ways(place(g, () => ({direction: -east(g) as 1 | -1}))))).toEqual(new Set(['west']));
        expect(out.every((a) => a.edge === 0 && a.route === null)).toBe(true);
    });

    it('turns the arrows about along a run asked for both ways', () => {
        const g = build([f('A', line)]);
        const turns = ways(place(g, () => ({direction: 0})));
        expect(turns.length).toBeGreaterThan(1);
        turns.forEach((way, i) => expect(way).toBe(i % 2 ? (turns[0] === 'east' ? 'west' : 'east') : turns[0]));
    });

    it('centers the row on the edge\'s lanes, or puts it on the lane asked for', () => {
        const g = build([f('A', line), f('B', line, {color: '#36c'}), f('C', line, {color: '#2a2'})]);
        const lat = (arrowsFor: ArrowsFor) => place(g, arrowsFor)[0].lngLat[1];
        const order = g.edges[0].order;
        // Three lanes: the middle one's own line is the bundle's.
        expect(lat(() => ({direction: 1}))).toBeCloseTo(lat(() => ({direction: 1, route: order[1]})), 9);
        const left = lat(() => ({direction: 1, route: order[0]})), right = lat(() => ({direction: 1, route: order[2]}));
        expect(Math.abs(left - right)).toBeGreaterThan(1e-5);
        expect(lat(() => ({direction: 1}))).toBeCloseTo((left + right) / 2, 7);
        expect(place(g, () => ({direction: 1, route: order[0]}))[0].route).toBe(order[0]);
        // Two lanes: between them, on neither.
        const two = build([f('A', line), f('B', line, {color: '#36c'})]);
        const mid = place(two, () => ({direction: 1}))[0].lngLat[1];
        const a = place(two, () => ({direction: 1, route: 'A'}))[0].lngLat[1], b = place(two, () => ({direction: 1, route: 'B'}))[0].lngLat[1];
        expect(mid).toBeCloseTo((a + b) / 2, 7);
        expect(Math.abs(a - b)).toBeGreaterThan(1e-5);
        // A route that is not on the edge has no lane to sit on.
        expect(place(g, () => ({direction: 1, route: 'Z'}))).toEqual([]);
    });

    it('spaces the arrows along a lane across the ends of its edges', () => {
        // One path in ten pieces, as when a property that ends an edge changes along it.
        const pieces: Feature[] = [];
        for (let i = 0; i < 10; i++) pieces.push(f('A', [[i * 0.4 * k, 0], [(i + 1) * 0.4 * k, 0]], {part: i}));
        const g = build(pieces, ['part']);
        expect(g.edges.length).toBe(10);
        const cut = place(g, (e) => ({direction: east(g, e.id)}));
        const whole = build([f('A', line)]);
        expect(cut.length).toBe(place(whole, () => ({direction: 1})).length);
        expect(new Set(ways(cut))).toEqual(new Set(['east']));
        const xs = cut.map((a) => a.lngLat[0]).sort((p, q) => p - q);
        const gaps = xs.slice(1).map((x, i) => x - xs[i]);
        // Even to within the few px by which a drawn lane's length differs from its edge's.
        for (const gap of gaps) expect(Math.abs(gap - gaps[0]) / gaps[0]).toBeLessThan(0.05);
        // The run ends where the answer changes: each half is spaced on its own.
        const halves = place(g, (e) => ({direction: e.properties!.part as number < 5 ? east(g, e.id) : -east(g, e.id) as 1 | -1}));
        expect(ways(halves.filter((a) => a.lngLat[0] < 2 * k)).every((w) => w === 'east')).toBe(true);
        expect(ways(halves.filter((a) => a.lngLat[0] > 2 * k)).every((w) => w === 'west')).toBe(true);
    });

    it('keeps one arrow on a run shorter than the spacing, two both ways, and none on one too short to hold them', () => {
        const g = build([f('A', [[0, 0], [0.0004, 0]])]);
        expect(place(g, () => ({direction: 1}), {spacing: 5000}).length).toBe(1);
        expect(place(g, () => ({direction: 0}), {spacing: 5000}).length).toBe(2);
        expect(place(g, () => ({direction: 1}), {size: 400}).length).toBe(0);
        expect(place(g, () => ({direction: 1}), {size: 0}).length).toBe(0);
    });

    it('takes one outline or several, and refuses what is not a polygon or is too many points', () => {
        const triangle: [number, number][] = [[0.4, 0], [-0.4, 0.4], [-0.4, -0.4]];
        expect(resolveArrows({}).shape.length).toBe(4 * 4);
        expect(resolveArrows({shape: triangle}).shape.length).toBe(3 * 4);
        // Each outline closes on itself: the last side of the first ends at its first point.
        const two = resolveArrows({shape: [triangle, triangle.map(([x, y]) => [x - 1, y] as [number, number])]}).shape;
        expect(two.length).toBe(6 * 4);
        expect(two.slice(8, 12)).toEqual(new Float32Array([-0.4, -0.4, 0.4, 0]));
        expect(() => resolveArrows({shape: [[0, 0], [1, 0]]})).toThrow(TypeError);
        expect(() => resolveArrows({shape: [triangle, [[0, 0], [1, 0]]]})).toThrow(TypeError);
        expect(() => resolveArrows({shape: [[0, 0], [0, 0], [1, 0]]})).toThrow(TypeError);
        expect(() => resolveArrows({spacing: NaN})).toThrow(TypeError);
        expect(() => resolveArrows({haloWidth: -1})).toThrow(TypeError);
        expect(() => resolveArrows({shape: Array.from({length: 33}, (_, i) => [Math.cos(i), Math.sin(i)] as [number, number])})).toThrow(TypeError);
    });

    it('draws an arrow at the meeting of two edges once', () => {
        // Lengths at which rounding once gave the arrow at the meeting to both edges, or to neither.
        for (const d of [0.0030045740966796876, 0.009012722290039063]) {
            const whole = place(build([f('A', [[0, 0], [2 * d, 0]])]), () => ({direction: 1}));
            const cut = build([f('A', [[0, 0], [d, 0]], {part: 0}), f('A', [[d, 0], [2 * d, 0]], {part: 1})], ['part']);
            expect(cut.edges.length).toBe(2);
            const arrows = place(cut, (e) => ({direction: east(cut, e.id)}));
            expect(arrows.length).toBe(whole.length);
            expect(new Set(arrows.map((a) => a.lngLat[0].toFixed(9))).size).toBe(arrows.length);
        }
    });

    it('keeps a centered row on two lanes one run where its edges run opposite ways', () => {
        const d = 0.0004;
        const piece = (from: number, to: number, part: number) => ['A', 'B'].map((r) => f(r, [[from * d, 0], [to * d, 0]], {part}));
        // Listed so that the edges do not all run the same way along the path.
        const g = build([...piece(2, 3, 2), ...piece(0, 1, 0), ...piece(2, 1, 1), ...piece(4, 3, 3)], ['part']);
        expect(new Set(g.edges.map((e) => east(g, e.id))).size).toBe(2);
        const plan = planArrows(g, (e) => ({direction: east(g, e.id)}));
        expect(new Set([...plan.values()].map((row) => row.total)).size).toBe(1);
        const whole = build([f('A', [[0, 0], [4 * d, 0]]), f('B', [[0, 0], [4 * d, 0]])]);
        expect(place(g, (e) => ({direction: east(g, e.id)})).length).toBe(place(whole, () => ({direction: 1})).length);
    });

    it('takes a null route as none, and checks each outline and the size', () => {
        const g = build([f('A', line), f('B', line)]);
        const arrows = place(g, () => ({direction: 1, route: null as unknown as undefined}));
        expect(arrows.length).toBeGreaterThan(0);
        expect(arrows.every((a) => a.route === null)).toBe(true);
        // Two slits: four sides in all, and no outline among them.
        expect(() => resolveArrows({shape: [[[0, 0], [1, 0], [1, 0]], [[2, 0], [3, 0], [3, 0]]]})).toThrow(TypeError);
        // Two points the shader cannot tell apart are one point.
        expect(resolveArrows({shape: [[0.44, 0], [0.44 + 1e-10, 0], [-0.36, 0.42], [-0.36, -0.42]]}).shape.length).toBe(3 * 4);
        for (const size of [NaN, -10, Infinity]) expect(() => resolveArrows({size})).toThrow(TypeError);
        for (const size of ['12', null]) expect(() => resolveArrows({size: size as unknown as number})).toThrow(TypeError);
        // Sides the shader cannot measure: its squared length vanishes or overflows there.
        expect(() => resolveArrows({shape: [[0.44, 0], [0.44, 1e-25], [-0.36, 0.42]]})).toThrow(TypeError);
        expect(resolveArrows({shape: [[0.44, 0], [0.44, 1e-25], [-0.36, 0.42], [-0.36, -0.42]]}).shape.length).toBe(3 * 4);
        expect(() => resolveArrows({shape: [[1e20, 0], [-1e20, 1e20], [-1e20, -1e20]]})).toThrow(TypeError);
        // Four sides between two points are no outline.
        expect(() => resolveArrows({shape: [[0, 0], [1, 0], [0, 0], [1, 0]]})).toThrow(TypeError);
        expect(place(g, () => ({direction: 1}), {size: 0.5})).toEqual([]);
        expect(place(g, () => ({direction: 1}), {size: () => NaN})).toEqual([]);
    });
});
