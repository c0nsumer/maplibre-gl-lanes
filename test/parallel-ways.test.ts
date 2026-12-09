/**
 * A route that crosses a junction of merged edges by two ways between the
 * same two lanes: a short path and a shorter one beside it. Both are
 * crossings joined to those lanes. The longer one used to be drawn alone,
 * with its ends at the nodes and off the route's lanes.
 */
import {describe, it, expect} from 'vitest';
import type {Feature} from 'geojson';
import {buildLineGraph} from '../src/core/graph';
import {orderLanes} from '../src/core/order';
import {layoutAtZoom, type LanePath} from '../src/core/layout';

const line = (route: string, coords: [number, number][]): Feature => ({
    type: 'Feature', properties: {route_id: route}, geometry: {type: 'LineString', coordinates: coords},
});
const sizes = () => ({spacing: 8, width: 6, casingWidth: 1});

// A trunk with a 6 px eye in it: at these zooms both sides of the eye are too short to draw.
const trunk: [number, number][] = [[-0.002, 0], [0, 0], [3e-5, 1.5e-5], [6e-5, 0], [0.002, 0.0004]];
const otherSide: [number, number][] = [[0, 0], [3e-5, -1.5e-5], [6e-5, 0]];

/** How far a point is from the nearest other piece of its route. */
function toRoute(paths: LanePath[], own: LanePath, x: number, y: number): number {
    let best = Infinity;
    for (const q of paths) {
        if (q === own || q.route !== own.route) continue;
        const k = q.coords;
        for (let i = 0; i + 3 < k.length; i += 2) {
            const dx = k[i + 2] - k[i], dy = k[i + 3] - k[i + 1], l2 = dx * dx + dy * dy;
            const t = l2 ? Math.max(0, Math.min(1, ((x - k[i]) * dx + (y - k[i + 1]) * dy) / l2)) : 0;
            best = Math.min(best, Math.hypot(x - k[i] - t * dx, y - k[i + 1] - t * dy));
        }
    }
    return best;
}

describe('two ways across one junction between the same two lanes', () => {
    for (const [name, features] of [
        ['a route alone', [line('R', trunk), line('R', otherSide)]],
        ['beside a second route on the trunk', [line('R', trunk), line('R', otherSide), line('S', trunk)]],
    ] as const) {
        it(`are both joined to the lanes, ${name}`, () => {
            const g = buildLineGraph([...features], {routeProperty: 'route_id'});
            orderLanes(g);
            // Both sides of the eye are edges of their own between the same two nodes.
            const eye = g.edges.filter((e) => e.coords.length === 6);
            expect(eye).toHaveLength(2);
            for (const z of [14, 15, 16]) {
                const paths = layoutAtZoom(g, z, sizes).paths;
                // No piece drawn alone: a connector lies between two different edges.
                const alone = paths.filter((p) => p.kind === 'connector' && p.between && p.between[0] === p.between[1]);
                expect(alone, `z${z}`).toHaveLength(0);
                // Each side of the eye is drawn for R.
                for (const e of eye) expect(paths.some((p) => p.route === 'R' && p.edge === e.id), `z${z} edge ${e.id}`).toBe(true);
                // And every connector end meets the rest of its route.
                for (const p of paths) {
                    if (p.kind !== 'connector') continue;
                    const c = p.coords;
                    expect(toRoute(paths, p, c[0], c[1]), `z${z} start`).toBeLessThan(0.5);
                    expect(toRoute(paths, p, c[c.length - 2], c[c.length - 1]), `z${z} end`).toBeLessThan(0.5);
                }
            }
        });
    }
});
