/**
 * On one-way paths a route enters a node by one leg and leaves by another, so
 * the junction must not join two legs that both flow out of it (or both in),
 * even where that pair is the straighter one.
 */
import {describe, it, expect} from 'vitest';
import type {Feature} from 'geojson';
import {buildLineGraph, filterGraph, type LineGraph} from '../src/core/graph';

const line = (route: string, coords: [number, number][], oneway: string): Feature => ({
    type: 'Feature',
    properties: {route, oneway},
    geometry: {type: 'LineString', coordinates: coords},
});

// The pairs of legs the route joins at the node at the origin, each leg named by its direction.
function joins(g: LineGraph, route: string, legs: Record<string, [number, number]>): string[] {
    const n = g.nodes.find((v) => Math.hypot(v.x - 0.5, v.y - 0.5) < 1e-9)!;
    const legOf = (port: number) => {
        const {edge, end} = n.ports[port];
        const c = g.edges[edge].coords;
        const [x, y] = end === 'a' ? [c[2], c[3]] : [c[c.length - 4], c[c.length - 3]];
        // Mercator y grows southward, latitude northward.
        const dx = x - n.x, dy = n.y - y;
        let best = '', bestCos = -Infinity;
        for (const [name, [lng, lat]] of Object.entries(legs)) {
            const cos = (dx * lng + dy * lat) / (Math.hypot(dx, dy) * Math.hypot(lng, lat));
            if (cos > bestCos) {
                bestCos = cos;
                best = name;
            }
        }
        return best;
    };
    return n.transitions.filter((t) => t.route === route).map((t) => [legOf(t.from), legOf(t.to)].sort().join('-')).sort();
}

describe('one-way flow at a node', () => {
    // Lap one rides east to west through the T, a later lap turns north. All three legs are
    // one-way along the route. The north leg leans east, so by straightness alone its chain
    // end would join the west leg: two legs that both flow out of the node.
    const legs: Record<string, [number, number]> = {east: [0.01, 0], west: [-0.01, 0], north: [0.003, 0.01]};
    const tee = [
        line('R', [legs.east, [0, 0], legs.west], 'yes'),
        line('R', [legs.east, [0, 0], legs.north], 'yes'),
    ];

    it('joins by straightness alone without the option', () => {
        const g = buildLineGraph(tee);
        expect(joins(g, 'R', legs)).toEqual(['east-west', 'north-west']);
    });

    it('joins the leg flowing out to the one flowing in with the option', () => {
        const g = buildLineGraph(tee, {onewayProperty: 'oneway'});
        expect(joins(g, 'R', legs)).toEqual(['east-north', 'east-west']);
        expect(g.edges.every((e) => e.oneway)).toBe(true);
        // The option alone does not add the property to the edges.
        expect(g.edges.every((e) => e.properties === undefined)).toBe(true);
    });

    it('keeps the rule through filterGraph', () => {
        const g = buildLineGraph([...tee, line('S', [legs.west, [0, 0]], 'yes')], {onewayProperty: 'oneway'});
        const f = filterGraph(g, (r) => r === 'R');
        expect(joins(f, 'R', legs)).toEqual(['east-north', 'east-west']);
    });

    it('does not count reversible or no as one-way', () => {
        for (const v of ['reversible', 'no', '']) {
            const g = buildLineGraph(tee.map((f) => ({...f, properties: {...f.properties, oneway: v}})), {onewayProperty: 'oneway'});
            expect(joins(g, 'R', legs)).toEqual(['east-west', 'north-west']);
        }
    });

    it('does not ride straight on from one leg flowing in to another', () => {
        // A crossing where east and west flow in, north and south out. Straight on is in to in.
        const x: Record<string, [number, number]> = {east: [0.01, 0], west: [-0.01, 0], north: [0, 0.01], south: [0, -0.01]};
        const fs = [line('R', [x.east, [0, 0], x.south], 'yes'), line('R', [x.west, [0, 0], x.north], 'yes')];
        expect(joins(buildLineGraph(fs), 'R', x)).toEqual(['east-west', 'north-south']);
        const after = joins(buildLineGraph(fs, {onewayProperty: 'oneway'}), 'R', x);
        expect(after).toHaveLength(2);
        for (const pair of after) expect(pair.split('-').filter((l) => l === 'east' || l === 'west')).toHaveLength(1);
    });

    it('still joins two one-way paths that meet head on', () => {
        // Both legs flow into the node and the route has no other way out of it. A second
        // route on the west leg makes the node a junction.
        const hl: Record<string, [number, number]> = {east: [0.01, 0], west: [-0.01, 0], south: [0, -0.01]};
        const fs = [
            line('R', [hl.east, [0, 0]], 'yes'),
            line('R', [hl.west, [0, 0]], 'yes'),
            line('S', [hl.west, [0, 0], hl.south], 'no'),
        ];
        const before = joins(buildLineGraph(fs), 'R', hl);
        const after = joins(buildLineGraph(fs, {onewayProperty: 'oneway'}), 'R', hl);
        expect(before).toEqual(['east-west']);
        expect(after).toEqual(before);
    });
});

describe('a one-way loop back to its own node', () => {
    // A stem east into the origin, and a loop that leaves the origin and comes back to it with
    // no other junction on the way: one edge, at the node by both of its ends.
    const stem = line('R', [[-0.01, 0], [0, 0]], 'yes');
    const ring: [number, number][] = [[0, 0], [0.01, 0], [0.01, 0.01], [0, 0.01], [0, 0]];
    const walked = (features: Feature[]) => {
        const g = buildLineGraph(features, {onewayProperty: 'oneway'});
        const loop = g.edges.find((e) => e.a === e.b)!;
        const step = g.chains.get('R')!.flatMap((c) => c.steps).find((s) => s.edge === loop.id)!;
        return {with: step.forward ? 1 : -1, flow: loop.direction.get('R')};
    };

    it('is walked the way it flows, whichever way its edge lies', () => {
        for (const features of [
            [stem, line('R', ring, 'yes')],
            [line('R', ring, 'yes'), stem],
            // Drawn in two pieces, so the edge is built from the far end and lies against the flow.
            [line('R', ring.slice(3), 'yes'), stem, line('R', ring.slice(0, 4), 'yes')],
        ]) {
            const w = walked(features);
            expect(w.flow).not.toBe(0);
            expect(w.with).toBe(w.flow);
        }
    });

    it('still joins the stem to both ends of the loop', () => {
        const g = buildLineGraph([line('R', ring.slice(3), 'yes'), stem, line('R', ring.slice(0, 4), 'yes')], {onewayProperty: 'oneway'});
        const loop = g.edges.find((e) => e.a === e.b)!;
        const n = g.nodes[loop.a];
        const pairs = n.transitions.filter((t) => t.route === 'R').map((t) => [n.ports[t.from].edge === loop.id, n.ports[t.to].edge === loop.id].filter(Boolean).length);
        expect(pairs).toEqual([1, 1]);
    });
});

describe('pieces of one route that meet with no other route there', () => {
    const east: [number, number] = [0.01, 0];
    const west: [number, number] = [-0.01, 0];
    const mid: [number, number] = [0, 0];
    const dirs = (fs: ReturnType<typeof line>[], opts = {}) =>
        buildLineGraph(fs, opts).edges.map((e) => `${e.direction.get('R')}${e.oneway ? ' one-way' : ''}`).sort();

    it('become two edges where one-way pieces meet head on, each with its own flow', () => {
        const fs = [line('R', [east, mid], 'yes'), line('R', [west, mid], 'yes')];
        for (const order of [fs, [...fs].reverse()]) {
            const g = buildLineGraph(order, {onewayProperty: 'oneway'});
            expect(g.edges).toHaveLength(2);
            // Each edge flows into the shared node.
            const node = g.nodes.find((n) => n.ports.length === 2)!;
            for (const p of node.ports) expect(g.edges[p.edge].direction.get('R')).toBe(p.end === 'b' ? 1 : -1);
            // And the route is still one chain through it.
            expect(g.chains.get('R')).toHaveLength(1);
        }
    });

    it('stay one edge where a one-way route rides straight through', () => {
        const fs = [line('R', [east, mid], 'yes'), line('R', [mid, west], 'yes')];
        expect(dirs(fs, {onewayProperty: 'oneway'})).toHaveLength(1);
    });

    it('stay one edge off one-way paths, with no direction, whatever the feature order', () => {
        const fs = [line('R', [east, mid], 'no'), line('R', [west, mid], 'no')];
        for (const opts of [{}, {onewayProperty: 'oneway'}]) {
            expect(dirs(fs, opts)).toEqual(['0']);
            expect(dirs([...fs].reverse(), opts)).toEqual(['0']);
        }
        // Without the option a one-way tag is only a property.
        const tagged = [line('R', [east, mid], 'yes'), line('R', [west, mid], 'yes')];
        expect(dirs(tagged)).toEqual(['0']);
    });

    it('keep a direction where every piece is drawn the same way', () => {
        const fs = [line('R', [east, mid], 'no'), line('R', [mid, west], 'no')];
        const got = dirs(fs);
        expect(got).toHaveLength(1);
        expect(['1', '-1']).toContain(got[0]);
    });
});
