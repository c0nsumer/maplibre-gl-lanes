/**
 * The map is drawn in tiers (see `src/core/tiers.ts`): tier 0 holds the lanes and what ends in
 * a junction, and a route that passes a junction is drawn above them there. A lane changes tier
 * on a stretch of its own, cut square against the rest of it. What is checked here is which tier
 * the layout gives each piece, how long a stretch is, and that the mesh holds the cut and the
 * trim the way the layer reads them.
 */
import {describe, it, expect} from 'vitest';
import {readFileSync} from 'node:fs';
import type {Feature} from 'geojson';
import {buildLineGraph} from '../src/core/graph';
import {orderLanes} from '../src/core/order';
import {layoutAtZoom, type LanePath, type Layout} from '../src/core/layout';
import {packPaths, unpackPaths} from '../src/core/serialize';
import {tessellate, tierCuts, FLOATS_PER_VERTEX, type Mesh} from '../src/render/tessellate';

function line(route: string, coords: number[][]): Feature {
    return {type: 'Feature', properties: {route, color: '#000'}, geometry: {type: 'LineString', coordinates: coords}};
}
/** A casing as wide as the gap between two lanes: nothing to trim. */
const sizes = () => ({spacing: 6, width: 5, casingWidth: 1});
/** A casing half a pixel wider than the gap, as the first consumer's is at its closest zoom. */
const wide = () => ({spacing: 6, width: 5, casingWidth: 1.5});

function layoutOf(features: Feature[], zoom = 16, size: () => {spacing: number; width: number; casingWidth: number} = sizes, options?: Parameters<typeof buildLineGraph>[1]): Layout {
    const g = buildLineGraph(features, options);
    orderLanes(g);
    return layoutAtZoom(g, zoom, size);
}
const lanes = (l: Layout, route: string) => l.paths.filter((p) => p.kind === 'lane' && p.route === route);
const connectors = (l: Layout, route: string) => l.paths.filter((p) => p.kind === 'connector' && p.route === route);
const lengthOf = (p: LanePath) => {
    let d = 0;
    for (let i = 2; i < p.coords.length; i += 2) d += Math.hypot(p.coords[i] - p.coords[i - 2], p.coords[i + 1] - p.coords[i - 1]);
    return d;
};
function meshOf(l: Layout, size = sizes): Mesh {
    const s = size();
    return tessellate(l.paths, {scale: l.scale, origin: [0, 0], drawOrder: l.drawOrder, width: s.width, casingWidth: s.casingWidth});
}
/** The vertices of the groups of one tier, as [x, y, extrude x, extrude y, trim], px from the first vertex's anchor. */
function vertices(mesh: Mesh, tier: number, scale: number): number[][] {
    const seen = new Set<number>();
    for (let gi = 0; gi < mesh.groups.length; gi++) {
        if (mesh.groupTiers[gi] !== tier) continue;
        const [first, count] = mesh.groups[gi];
        for (let k = first; k < first + count; k++) seen.add(mesh.indices[k]);
    }
    return [...seen].map((v) => {
        const o = v * FLOATS_PER_VERTEX, m = mesh.vertices;
        return [m[o] * scale + m[o + 2], m[o + 1] * scale + m[o + 3], m[o + 4], m[o + 5], m[o + 9]];
    });
}

// A runs west to east through a node where B, from the north, ends.
const endUnderPass = [line('A', [[-0.002, 0], [0, 0]]), line('A', [[0, 0], [0.002, 0]]), line('B', [[0, 0.002], [0, 0]])];
// A and B cross at a four-way node.
const cross = [...endUnderPass, line('B', [[0, 0], [0, -0.002]])];

describe('tiers', () => {
    it('draws a route that passes a junction over a lane that ends there', () => {
        const l = layoutOf(endUnderPass);
        // Whatever the map's one order says: here it draws B first, and elsewhere it may not.
        const [west, east] = lanes(l, 'A');
        expect(west.liftEnd?.[0]).toBe(1);
        expect(east.liftStart?.[0]).toBe(1);
        // The ends away from the junction, where A stops, stay down.
        expect(west.liftStart).toBeUndefined();
        expect(east.liftEnd).toBeUndefined();
        const [b] = lanes(l, 'B');
        expect(b.tier ?? 0).toBe(0);
        expect(b.liftStart).toBeUndefined();
        expect(b.liftEnd).toBeUndefined();

        const mesh = meshOf(l);
        const tiersOf = (route: string) => mesh.groupTiers.filter((_, gi) => mesh.groupRoutes[gi] === route && mesh.groups[gi][1] > 0);
        expect(tiersOf('B')).toEqual([0]);
        expect(tiersOf('A')).toEqual([0, 1]);
        // Drawn from tier 0 up.
        expect(mesh.groupTiers).toEqual([...mesh.groupTiers].sort((x, y) => x - y));
    });

    it('puts two routes that cross in tiers of their own, the same at every zoom', () => {
        for (const zoom of [13, 16, 18]) {
            const l = layoutOf(cross, zoom);
            const a = connectors(l, 'A').map((p) => p.tier ?? 0), b = connectors(l, 'B').map((p) => p.tier ?? 0);
            expect(a.length).toBeGreaterThan(0);
            expect(b.length).toBeGreaterThan(0);
            // Nothing ends here, so the lower of the two stays with the lanes.
            expect(new Set(a)).toEqual(new Set([0]));
            expect(new Set(b)).toEqual(new Set([1]));
        }
    });

    it('lifts two lanes of a lane with its connector, and half of a lane shorter than four', () => {
        const far = layoutOf(cross, 16);
        for (const p of lanes(far, 'B')) expect(p.liftStart ?? p.liftEnd).toEqual([1, 12]);
        const near = layoutOf(cross, 13);
        for (const p of lanes(near, 'B')) {
            const lift = (p.liftStart ?? p.liftEnd)!;
            expect(lengthOf(p)).toBeLessThan(24);
            expect(lift[1]).toBeCloseTo(lengthOf(p) / 2, 6);
        }
    });

    it('keeps a stretch as long as a round end reaches, or the lane whole', () => {
        // A passes two junctions a few pixels apart: B ends at the first, so A is lifted there,
        // and C crosses over A at the second, where A stays down.
        const two = (gap: number) => layoutOf([
            line('A', [[-0.002, 0], [0, 0]]), line('A', [[0, 0], [gap, 0]]), line('A', [[gap, 0], [0.002, 0]]),
            line('B', [[0, 0.002], [0, 0]]),
            line('C', [[gap, -0.002], [gap, 0]]), line('C', [[gap, 0], [gap, 0.002]]),
        ], 18);
        // The connector's round end reaches half the width, the casing and a pixel: 4.5 px.
        const short = lanes(two(0.00003), 'A')[1];
        expect(lengthOf(short)).toBeLessThan(9);
        expect(short.liftStart).toEqual([1, 4.5]);
        expect(short.liftEnd).toBeUndefined();
        // No room for that and a pixel of lane below it: the lane stays whole in the lower tier.
        const shorter = lanes(two(0.00002), 'A')[1];
        expect(lengthOf(shorter)).toBeLessThan(5.5);
        expect(shorter.liftStart).toBeUndefined();
        expect(shorter.liftEnd).toBeUndefined();
        expect(shorter.tier ?? 0).toBe(0);
    });

    it('runs a stretch on where a lane of another leg lies over it at a narrow angle', () => {
        // P passes a node where Q comes in beside P's east leg and ends. Q crosses both of P's
        // far ends, so the map's one order draws Q over P, and at the node the tiers draw P
        // over Q: on the east leg the two would change places where P's stretch ends.
        const wedge = (deg: number) => {
            const r = deg * Math.PI / 180;
            return layoutOf([
                line('P', [[-0.002, 0], [0, 0]]), line('P', [[0, 0], [0.002, 0]]),
                line('Q', [[0.002 * Math.cos(r), 0.002 * Math.sin(r)], [0, 0]]),
                line('Q', [[-0.002, -0.002], [-0.002, 0]]), line('Q', [[-0.002, 0], [-0.002, 0.002]]),
                line('Q', [[0.002, -0.002], [0.002, 0]]), line('Q', [[0.002, 0], [0.002, 0.0002]]),
            ]);
        };
        const ten = wedge(10);
        expect(ten.drawOrder).toEqual(['P', 'Q']);
        const east = lanes(ten, 'P')[1];
        // The two are clear of each other a lane's width and casing apart: 6 px / sin 10°.
        expect(east.liftStart![1]).toBeGreaterThanOrEqual(6 / Math.sin(10 * Math.PI / 180));
        expect(east.liftStart![1]).toBeLessThan(48);
        // The west leg has no such neighbor.
        expect(lanes(ten, 'P')[0].liftEnd).toEqual([1, 12]);
        // At 4° they stay on each other past eight lanes: that is two trails side by side, and
        // lifting the lane that far would only move the place they change.
        expect(lanes(wedge(4), 'P')[1].liftStart).toEqual([1, 12]);
    });
});

describe('the trim of a stretch', () => {
    // X and Y share one edge; each passes the node where the other ends. The map's one order
    // draws Y over X, and at the west node the tiers draw X over Y.
    const pair = [
        line('X', [[-0.002, 0], [0, 0]]), line('X', [[0, 0], [0.002, 0]]),
        line('Y', [[0, 0], [0.002, 0]]), line('Y', [[0.002, 0], [0.004, 0]]),
    ];

    it('stands in by the casing that overlaps, on the side of the lane drawn over the rest', () => {
        const l = layoutOf(pair, 16, wide);
        expect(l.drawOrder).toEqual(['X', 'Y']);
        const shared = lanes(l, 'X')[1];
        expect(shared.liftStart).toEqual([1, 12]);
        // 1.5 px of casing over a 1 px gap, on Y's side only.
        expect([...shared.trimStart!].sort()).toEqual([0, 0.5]);
        // Y is drawn over X in its stretch and outside it: nothing changes sides.
        for (const p of lanes(l, 'Y')) {
            expect(p.trimStart).toBeUndefined();
            expect(p.trimEnd).toBeUndefined();
        }
        // X's own leg has no lane beside it.
        expect(lanes(l, 'X')[0].trimEnd).toBeUndefined();
    });

    it('is nothing where the casing fits the gap', () => {
        const l = layoutOf(pair, 16, sizes);
        for (const p of l.paths) {
            expect(p.trimStart).toBeUndefined();
            expect(p.trimEnd).toBeUndefined();
        }
    });

    it('is nothing beside a lane with no casing along it', () => {
        // The stretch stands in for the neighbor's casing to lie over its edge. A neighbor
        // with no casing, or with one shaped to its dots or its open dashes, has none there.
        for (const y of [{casing: false}, {dash: [0, 2] as [number, number]}, {dash: [2, 2] as [number, number]}]) {
            const l = layoutOf(pair, 16, wide, {routes: {Y: y}});
            expect(lanes(l, 'X')[1].liftStart).toEqual([1, 12]);
            for (const p of l.paths) {
                expect(p.trimStart).toBeUndefined();
                expect(p.trimEnd).toBeUndefined();
            }
        }
        // A two-color dash is cased along its whole length, as a solid lane is.
        const banded = layoutOf(pair, 16, wide, {routes: {Y: {dash: [2, 2], dashColor: '#fff'}}});
        expect([...lanes(banded, 'X')[1].trimStart!].sort()).toEqual([0, 0.5]);
    });

    it('leaves the fill some width under a casing far wider than the gap', () => {
        const l = layoutOf(pair, 16, () => ({spacing: 6, width: 5, casingWidth: 6}));
        // 5 px of casing over the gap would trim the 2.5 px half of the lane away.
        expect([...lanes(l, 'X')[1].trimStart!].sort()).toEqual([0, 2.25]);
    });

    it('survives the trip from the worker', () => {
        const l = layoutOf(pair, 16, wide);
        const back = unpackPaths(structuredClone(packPaths(l.paths)));
        expect(back.map((p) => [p.tier, p.liftStart, p.liftEnd, p.trimStart, p.trimEnd]))
            .toEqual(l.paths.map((p) => [p.tier, p.liftStart, p.liftEnd, p.trimStart, p.trimEnd]));
        expect(back.some((p) => p.trimStart)).toBe(true);
        expect(back.some((p) => (p.tier ?? 0) > 0)).toBe(true);
    });
});

describe('a lane built in parts', () => {
    const look = {color: '#808080'};
    const lane = (extra: Partial<LanePath>): LanePath =>
        ({route: 'r', look, coords: [0, 0, 50, 0, 100, 0], anchors: [0, 0, 50, 0, 100, 0], kind: 'lane', travel: 0, startDistance: 0, edge: 0, ...extra});
    const opts = {scale: 1, origin: [0, 0] as [number, number], width: 5, casingWidth: 1.5};
    const key = (v: number[]) => v.slice(0, 4).map((x) => x.toFixed(4)).join(' ');

    it('cuts the lane square, and both parts hold the same two corners', () => {
        const mesh = tessellate([lane({liftEnd: [1, 12]})], opts);
        expect(mesh.groupTiers).toEqual([0, 1]);
        const low = vertices(mesh, 0, 1), high = vertices(mesh, 1, 1);
        // The lower part ends at 88 px and the upper starts there.
        expect(Math.max(...low.map((v) => v[0]))).toBeCloseTo(88, 6);
        expect(Math.min(...high.map((v) => v[0]))).toBeCloseTo(88, 6);
        const cutLow = low.filter((v) => v[0] > 87).map(key).sort(), cutHigh = high.filter((v) => v[0] < 89).map(key).sort();
        expect(cutLow).toHaveLength(2);
        expect(cutHigh).toEqual(cutLow);
        // No cap on either side of the cut: an extrusion with no part across the lane is a cap's.
        for (const v of [...low.filter((v) => v[0] > 87), ...high.filter((v) => v[0] < 89)]) expect(Math.abs(v[3])).toBeCloseTo(1, 6);
    });

    it('leaves a lane with no stretch, and a dashed lane, in one piece', () => {
        expect(tessellate([lane({})], opts).groupTiers).toEqual([0]);
        // Open dashes hold their pattern over the whole lane, so the lane stays in tier 0.
        const dashed = tessellate([lane({look: {color: '#808080', dash: [2, 2]}, liftEnd: [1, 12]})], opts);
        expect(dashed.groupTiers.filter((_, gi) => dashed.groups[gi][1] > 0)).toEqual([0]);
    });

    it('keeps a dotted lane whole, with or without a color between its dots', () => {
        // The dots are placed along the whole lane: a stretch of the band between them, in a
        // tier above, would be drawn over the dots under it.
        for (const dotted of [{color: '#808080', dash: [0, 2] as [number, number]}, {color: '#808080', dash: [0, 2] as [number, number], dashColor: '#fff'}]) {
            const mesh = tessellate([lane({look: dotted, liftEnd: [1, 12]})], opts);
            expect(mesh.groupTiers.filter((_, gi) => mesh.groups[gi][1] > 0)).toEqual([0]);
            expect(mesh.groupDots[0][1]).toBeGreaterThan(0);
        }
    });

    it('builds a lane that ends on a repeated point as it does the same lane without it', () => {
        const twice = {coords: [0, 0, 50, 0, 100, 0, 100, 0], anchors: [0, 0, 50, 0, 100, 0, 100, 0]};
        const mesh = tessellate([lane({...twice, liftEnd: [1, 12]})], opts);
        expect(mesh.groupTiers).toEqual([0, 1]);
        const xs = vertices(mesh, 1, 1).map((v) => v[0]);
        expect(Math.min(...xs)).toBeCloseTo(88, 6);
        expect(Math.max(...xs)).toBeCloseTo(100, 6);
        // Both ends in one tier: one part, the whole lane.
        const whole = tessellate([lane({...twice, liftStart: [1, 60], liftEnd: [1, 60]})], opts);
        expect(whole.indices.length).toBe(tessellate([lane({liftStart: [1, 60], liftEnd: [1, 60]})], opts).indices.length);
    });

    it('cuts a lane whose stretch meets a piece of tier 0, with no piece above tier 0 whole', () => {
        const tail: LanePath = {route: 'r', look, coords: [100, 0, 130, 0], anchors: [100, 0, 130, 0], kind: 'connector', travel: 0, startDistance: 100, edge: 1, node: 0};
        const stretch = lane({liftEnd: [1, 12]});
        const cuts = tierCuts([stretch, tail])!;
        expect(cuts.get(stretch)![1]).not.toBeNull();
        expect(cuts.get(tail)![0]).not.toBeNull();
    });

    it('carries a tier above 255 through the trip from the worker', () => {
        const [back] = unpackPaths(structuredClone(packPaths([lane({tier: 300, liftStart: [301, 12]})])));
        expect(back.tier).toBe(300);
        expect(back.liftStart).toEqual([301, 12]);
    });

    it('trims the stretch from its full width at the junction to the trim at the cut', () => {
        const mesh = tessellate([lane({liftEnd: [1, 12], trimEnd: [0.5, 0]})], opts);
        const high = vertices(mesh, 1, 1);
        // The lane runs along +x, so the side of (uy, -ux) is -y.
        const side = high.filter((v) => v[3] < -0.5), other = high.filter((v) => v[3] > 0.5);
        expect(Math.max(...side.map((v) => v[4]))).toBeCloseTo(0.5, 6);
        for (const v of other) expect(v[4]).toBe(0);
        // Full width where the stretch meets its connector.
        for (const v of side.filter((v) => v[0] > 99)) expect(v[4]).toBe(0);
        // At the cut the part holds the corner twice: whole, as the part below has it, and trimmed.
        expect(side.filter((v) => v[0] < 89).map((v) => +v[4].toFixed(6)).sort()).toEqual([0, 0.5]);
        // The part below the cut is not trimmed anywhere.
        for (const v of vertices(mesh, 0, 1)) expect(v[4]).toBe(0);
    });
});

describe('a route that ends inside a merged junction', () => {
    // A ends 5 m past the node B passes: at z14 that short edge is merged into the junction,
    // and A's last piece runs inside it, in tier 0.
    const features = [
        line('A', [[-0.002, 0], [0, 0], [0.00005, 0]]),
        line('B', [[0, -0.002], [0, 0], [0, 0.002]]),
        line('C', [[0.00005, -0.002], [0.00005, 0]]),
    ];

    it('keeps the lane that leads to it in tier 0, with no stretch', () => {
        const l = layoutOf(features, 14, wide);
        expect(l.mergedEdges.length).toBeGreaterThan(0);
        for (const p of l.paths.filter((p) => p.route === 'A')) {
            expect(p.tier ?? 0).toBe(0);
            expect(p.liftStart).toBeUndefined();
            expect(p.liftEnd).toBeUndefined();
        }
        // B passes, over both.
        expect(connectors(l, 'B').every((p) => (p.tier ?? 0) > 0)).toBe(true);
        expect(lanes(l, 'B').every((p) => !!(p.liftStart || p.liftEnd))).toBe(true);
    });
});

describe('tiers on the fixtures', () => {
    it('lifts and trims on RAMBA, and keeps every stretch on its lane', () => {
        const fc = JSON.parse(readFileSync(new URL('./fixtures/ramba.src.geojson', import.meta.url), 'utf8'));
        const g = buildLineGraph(fc.features, {routeProperty: 'route_id', colorProperty: 'route_colour'});
        orderLanes(g);
        for (const zoom of [14, 16, 18]) {
            const l = layoutAtZoom(g, zoom, wide);
            let stretches = 0, trims = 0;
            for (const p of l.paths) {
                if (p.kind !== 'lane') {
                    expect(p.liftStart ?? p.liftEnd ?? p.trimStart ?? p.trimEnd).toBeUndefined();
                    continue;
                }
                const length = lengthOf(p);
                const a = p.liftStart?.[1] ?? 0, b = p.liftEnd?.[1] ?? 0;
                // The two stretches never claim the same piece of the lane.
                expect(a + b).toBeLessThanOrEqual(length + 1e-6);
                for (const lift of [p.liftStart, p.liftEnd]) {
                    if (!lift) continue;
                    stretches++;
                    expect(lift[0]).toBeGreaterThan(0);
                    expect(lift[1]).toBeGreaterThan(0);
                }
                // A lane goes whole to a tier or has stretches, never both.
                if ((p.tier ?? 0) > 0) expect(p.liftStart ?? p.liftEnd).toBeUndefined();
                for (const trim of [p.trimStart, p.trimEnd]) {
                    if (!trim) continue;
                    trims++;
                    for (const t of trim) expect(t === 0 || Math.abs(t - 0.5) < 1e-9).toBe(true);
                }
                // A trim belongs to a stretch.
                if (p.trimStart) expect(p.liftStart).toBeDefined();
                if (p.trimEnd) expect(p.liftEnd).toBeDefined();
            }
            expect(stretches).toBeGreaterThan(100);
            expect(trims).toBeGreaterThan(10);
            const mesh = meshOf(l, wide);
            expect(Math.max(...mesh.groupTiers)).toBeGreaterThanOrEqual(2);
            expect(mesh.groupTiers).toEqual([...mesh.groupTiers].sort((x, y) => x - y));
        }
    });
});
