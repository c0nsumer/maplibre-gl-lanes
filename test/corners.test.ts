/**
 * Junctions are read by the geometry of their legs: a lane turns at a
 * corner, and the centerline keeps the corners the data has rather than
 * rounding them off.
 */
import {describe, it, expect} from 'vitest';
import {buildLineGraph} from '../src/core/graph';
import {orderLanes} from '../src/core/order';
import {layoutAtZoom} from '../src/core/layout';
import {roundBends, type Polyline} from '../src/core/geometry';
import {wholeConnectors} from './connectors';

const style = () => ({spacing: 8, width: 6, casingWidth: 1});

/** Farthest any vertex of a is from the polyline b. */
function deviation(a: Polyline, b: Polyline): number {
    let worst = 0;
    for (let i = 0; i < a.length; i += 2) {
        let best = Infinity;
        for (let j = 0; j + 3 < b.length; j += 2) {
            const ax = b[j], ay = b[j + 1], dx = b[j + 2] - ax, dy = b[j + 3] - ay;
            const l2 = dx * dx + dy * dy;
            const t = l2 > 0 ? Math.max(0, Math.min(1, ((a[i] - ax) * dx + (a[i + 1] - ay) * dy) / l2)) : 0;
            best = Math.min(best, Math.hypot(a[i] - (ax + dx * t), a[i + 1] - (ay + dy * t)));
        }
        worst = Math.max(worst, best);
    }
    return worst;
}

/** A line of lng/lat pairs as one route's feature. */
const route = (id: string, coords: [number, number][]) => ({
    type: 'Feature' as const, properties: {route_id: id, route_colour: '#ff0000'},
    geometry: {type: 'LineString' as const, coordinates: coords},
});

describe('the centerline keeps the corners the data has', () => {
    it('does not round a square corner in a road', () => {
        // A kilometer east, then a kilometer north, with a vertex at the turn.
        const corner: Polyline = [0, 0, 400, 0, 400, -400];
        // As an ordinary bend the corner is rounded within the deviation budget; as a corner it
        // is kept sharp.
        const rounded = roundBends(corner, 1.5);
        const kept = roundBends(corner, 1.5, 3, 60);
        expect(deviation(rounded, corner)).toBeGreaterThan(1);
        expect(deviation(rounded, corner)).toBeLessThanOrEqual(1.5 + 1e-9);
        expect(deviation(kept, corner)).toBeLessThan(0.001);
        // Asked for a radius, it rounds the corner by that radius. The
        // tangent points are a radius along each leg, so a quadratic fillet
        // of a right angle sits a quarter of its radius off the legs at its
        // middle.
        const filleted = roundBends(corner, 1.5, 3, 60, 12);
        expect(deviation(filleted, corner)).toBeCloseTo(3, 1);
        // And the legs themselves are where they were.
        expect(deviation(corner, filleted)).toBeLessThan(0.36 * 12);
        // A gentle bend is still rounded.
        const bend: Polyline = [0, 0, 400, 0, 800, -60];
        expect(roundBends(bend, 1.5, 3, 60).length).toBeGreaterThan(bend.length);
    });

    it('holds a corner fillet to a deviation where one is given', () => {
        // A switchback: out, a 150 degree turn, and back. The full 12 px fillet passes well
        // inside the turn's vertex.
        const back: Polyline = [0, 0, 200, 0, 200 - 200 * Math.cos(Math.PI / 6), -200 * Math.sin(Math.PI / 6)];
        const tip: Polyline = [200, 0];
        const off = (line: Polyline) => deviation(tip, line);
        expect(off(roundBends(back, 1.5, 3, 60, 12))).toBeGreaterThan(5);
        const held = roundBends(back, 1.5, 3, 60, 12, 1.5);
        expect(off(held)).toBeLessThanOrEqual(1.5 * 1.03);
        expect(off(held)).toBeGreaterThan(1);
        // A floor keeps a bundle's corner: at the full radius nothing changes.
        expect(roundBends(back, 1.5, 3, 60, 12, 1.5, 12)).toEqual(roundBends(back, 1.5, 3, 60, 12));
        // A hairpin made of close bends, each rounded before the corner is: the legs curve
        // into the corner, and the fillet is still held.
        const hairpin: Polyline = [0, 0, 60, 0, 66, -2, 70, -7, 66, -12, 60, -14, 0, -14];
        const round = roundBends(hairpin, 1.5, 3, 60, 12, 1.5);
        for (let i = 2; i + 2 < hairpin.length; i += 2) {
            expect(deviation([hairpin[i], hairpin[i + 1]], round)).toBeLessThanOrEqual(1.5 * 1.2);
        }
    });

    it('keeps a single lane on its path at a switchback, and a bundle on its full corner', () => {
        const zig: [number, number][] = [[-83.2, 42.8], [-83.19, 42.8], [-83.1995, 42.8012]];
        const sizes = () => ({spacing: 8, width: 6, casingWidth: 1});
        const tipOff = (features: ReturnType<typeof route>[]) => {
            const g = buildLineGraph(features, {routeProperty: 'route_id'});
            orderLanes(g);
            const w = 512 * Math.pow(2, 16);
            const node = g.edges[0].coords;
            // The turn's vertex in px, and the nearest any lane passes it.
            const tip: Polyline = [node[2] * w, node[3] * w];
            let best = Infinity;
            for (const p of layoutAtZoom(g, 16, sizes).paths) best = Math.min(best, deviation(tip, p.coords));
            return best;
        };
        expect(tipOff([route('a', zig)])).toBeLessThanOrEqual(1.5 * 1.05);
        // Two lanes sit 4 px either side of the line, and the corner keeps its 12 px fillet.
        expect(tipOff([route('a', zig), route('b', zig)])).toBeGreaterThan(2.5);
    });

    it('keeps a road corner in the drawn lane', () => {
        const g = buildLineGraph([route('a', [[-83.2, 42.8], [-83.19, 42.8], [-83.19, 42.81]])], {routeProperty: 'route_id'});
        orderLanes(g);
        const z = 16, scale = 512 * Math.pow(2, z);
        const layout = layoutAtZoom(g, z, style);
        const raw = g.edges[0].coords.map((v) => v * scale);
        const lane = layout.paths.find((p) => p.kind === 'lane')!;
        expect(deviation(lane.coords, raw)).toBeLessThan(style().width);
    });
});

describe('turns at a junction', () => {
    // A T: an east-west road with a road leaving it to the north, one route
    // along each, so the turn is a single lane and easy to measure.
    const graph = () => {
        const g = buildLineGraph([
            route('ew', [[-83.2, 42.8], [-83.19, 42.8], [-83.18, 42.8]]),
            route('ns', [[-83.19, 42.8], [-83.19, 42.81]]),
            route('turn', [[-83.2, 42.8], [-83.19, 42.8], [-83.19, 42.81]]),
        ], {routeProperty: 'route_id'});
        orderLanes(g);
        return g;
    };

    it('runs to the corner and rounds it, rather than bowing across', () => {
        const g = graph();
        const turn = wholeConnectors(layoutAtZoom(g, 17, style).paths).find((p) => p.kind === 'connector' && p.route === 'turn')!;
        const c = turn.coords;
        // A corner keeps the straight run of each leg: the first and last
        // segments are long, and everything bends in the middle.
        const first = Math.hypot(c[2] - c[0], c[3] - c[1]);
        const last = Math.hypot(c[c.length - 2] - c[c.length - 4], c[c.length - 1] - c[c.length - 3]);
        const pitch = style().spacing;
        expect(Math.max(first, last)).toBeGreaterThan(pitch);
        // And the bend is tight: the rounded part spans about a lane pitch,
        // not the whole junction.
        let bend = 0;
        for (let i = 2; i + 3 < c.length; i += 2) bend += Math.hypot(c[i + 2] - c[i], c[i + 3] - c[i + 1]);
        expect(bend).toBeLessThan(3 * pitch);
    });

    it('leaves a gentle bend as an arc', () => {
        const g = buildLineGraph([
            route('a', [[-83.2, 42.8], [-83.19, 42.8], [-83.18, 42.8005]]),
            route('b', [[-83.2, 42.8], [-83.19, 42.8]]),
        ], {routeProperty: 'route_id'});
        orderLanes(g);
        const conns = wholeConnectors(layoutAtZoom(g, 17, style).paths).filter((p) => p.kind === 'connector');
        // Sampled arcs, so every step is short: no long straight run to a corner.
        for (const p of conns) {
            const c = p.coords;
            for (let i = 0; i + 3 < c.length; i += 2) {
                expect(Math.hypot(c[i + 2] - c[i], c[i + 3] - c[i + 1])).toBeLessThan(2 * style().spacing);
            }
        }
    });
});

describe('a turn at a switchback junction', () => {
    // A route bends sharply at a node where another route ends: a spur into
    // the apex of a switchback. The node front cuts the through lane back
    // on both legs, and a curve between the cut ends stays close to both
    // legs while passing the apex by lanes, which left the spur's end
    // hanging in the gap. The turn has to reach the node.
    const graph = () => {
        const g = buildLineGraph([
            route('through', [[-83.18, 42.8], [-83.19, 42.8], [-83.183, 42.794]]),
            route('spur', [[-83.195, 42.805], [-83.19, 42.8]]),
        ], {routeProperty: 'route_id'});
        orderLanes(g);
        return g;
    };
    it('reaches the node where a lane ends', () => {
        const g = graph();
        const apex = g.nodes.find((n) => n.ports.length === 3)!;
        for (const z of [15, 17, 18]) {
            const scale = 512 * Math.pow(2, z);
            const layout = layoutAtZoom(g, z, style);
            const turn = wholeConnectors(layout.paths).find((p) => p.kind === 'connector' && p.route === 'through')!;
            expect(deviation([apex.x * scale, apex.y * scale], turn.coords)).toBeLessThan(style().spacing / 2);
            // The spur's lane runs to the node, as before.
            const spur = layout.paths.find((p) => p.kind === 'lane' && p.route === 'spur')!;
            const c = spur.coords;
            const ends = [Math.hypot(c[0] - apex.x * scale, c[1] - apex.y * scale), Math.hypot(c[c.length - 2] - apex.x * scale, c[c.length - 1] - apex.y * scale)];
            expect(Math.min(...ends)).toBeLessThan(0.01);
        }
    });
});
