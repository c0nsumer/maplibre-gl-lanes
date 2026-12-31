import {describe, it, expect} from 'vitest';
import {buildLineGraph} from '../src/core/graph';
import {orderLanes} from '../src/core/order';
import {layoutAtZoom} from '../src/core/layout';
import {readFileSync} from 'node:fs';
import type {Feature} from 'geojson';

function line(route: string, coords: number[][]): Feature {
    return {type: 'Feature', properties: {route, color: '#000'}, geometry: {type: 'LineString', coordinates: coords}};
}
const sizes = () => ({spacing: 6, width: 5, casingWidth: 1});

/** How many routes are drawn between two lanes of a group they cross. */
function woven(order: string[], group: string[], across: string[]): number {
    const at = group.map((r) => order.indexOf(r));
    const lo = Math.min(...at), hi = Math.max(...at);
    return across.filter((r) => order.indexOf(r) > lo && order.indexOf(r) < hi).length;
}

describe('drawing order', () => {
    it('draws a route that crosses a group above all of it or below all of it', () => {
        // A, C and E run west to east together. B crosses them at a four-way node, and by id
        // alone it would be drawn between A and C.
        const west = [[-0.002, 0], [0, 0]];
        const east = [[0, 0], [0.002, 0]];
        const g = buildLineGraph([
            ...['A', 'C', 'E'].flatMap((r) => [line(r, west), line(r, east)]),
            line('B', [[0, -0.002], [0, 0]]),
            line('B', [[0, 0], [0, 0.002]]),
        ]);
        orderLanes(g);
        const order = layoutAtZoom(g, 16, sizes).drawOrder;
        expect(order.slice().sort()).toEqual(['A', 'B', 'C', 'E']);
        expect(woven(order, ['A', 'C', 'E'], ['B'])).toBe(0);
    });

    it('leaves the order alone where no route crosses a group', () => {
        const g = buildLineGraph([
            line('B', [[-0.002, 0], [0, 0], [0.002, 0]]),
            line('A', [[-0.002, 0], [0, 0], [0.002, 0]]),
            line('C', [[0, -0.002], [0, -0.001]]),
        ]);
        orderLanes(g);
        expect(layoutAtZoom(g, 16, sizes).drawOrder).toEqual(['A', 'B', 'C']);
    });

    it('draws a bundle that forks with the turn whole, whatever the route ids', () => {
        // Three routes come in from the east; each both carries on west and turns north. Every
        // lane's straight branch crosses the turns of the lanes outside it, so only one order
        // keeps the turn nested: the inside lane at the bottom, the outside lane on top.
        const fork = (ids: string[]) => {
            const g = buildLineGraph(ids.flatMap((r) => [
                line(r, [[0.004, 0], [0.002, 0]]),
                line(r, [[0.002, 0], [0, 0]]),
                line(r, [[0, 0], [-0.002, 0]]),
                line(r, [[0, 0], [0, 0.002]]),
            ]));
            orderLanes(g);
            const node = g.nodes.find((n) => n.ports.length === 3)!;
            const east = node.ports.find((p) => p.end === 'b')!;
            // The east leg runs toward the node, so its last lane is the one on the north side:
            // the inside of the turn.
            const inside = g.edges[east.edge].order.slice().reverse();
            return {inside, drawn: layoutAtZoom(g, 16, sizes).drawOrder};
        };
        for (const ids of [['A', 'B', 'C'], ['-429', '-480', '-553'], ['-9001', '-9002', '-9003'], ['-371', '-388', '-405']]) {
            const {inside, drawn} = fork(ids);
            expect(drawn).toEqual(inside);
        }
    });

    it('draws the turn of a two-route fork above the straight branch it crosses', () => {
        // One crossing only, so neither order weaves; the turn still goes on top, not the id.
        for (const ids of [['A', 'B'], ['B', 'A'], ['-429', '-480'], ['-9002', '-9001']]) {
            const g = buildLineGraph(ids.flatMap((r) => [
                line(r, [[0.002, 0], [0, 0]]),
                line(r, [[0, 0], [-0.002, 0]]),
                line(r, [[0, 0], [0, 0.002]]),
            ]));
            orderLanes(g);
            const node = g.nodes.find((n) => n.ports.length === 3)!;
            const east = node.ports.find((p) => p.end === 'b')!;
            expect(layoutAtZoom(g, 16, sizes).drawOrder).toEqual(g.edges[east.edge].order.slice().reverse());
        }
    });

    it('reads a fork branch past a short stub at the node', () => {
        // Each branch starts with 2 m of stub, as a path does where it has a vertex beside the
        // junction. The west branch's stub leaves 30 degrees off straight on and the north
        // branch's 20, so by first segments the west branch is the turn. Past the stubs the west
        // branch is straight on and the north branch turns 90.
        for (const ids of [['A', 'B'], ['B', 'A']]) {
            const g = buildLineGraph(ids.flatMap((r) => [
                line(r, [[0.002, 0], [0, 0]]),
                line(r, [[0, 0], [-0.0000173, -0.00001], [-0.0001, 0], [-0.002, 0]]),
                line(r, [[0, 0], [-0.0000188, 0.0000068], [0, 0.0001], [0, 0.002]]),
            ]));
            orderLanes(g);
            const node = g.nodes.find((n) => n.ports.length === 3)!;
            const east = node.ports.find((p) => p.end === 'b')!;
            expect(layoutAtZoom(g, 16, sizes).drawOrder).toEqual(g.edges[east.edge].order.slice().reverse());
        }
    });

    it('counts every fork two routes share, not the pair once', () => {
        // Two routes share a trunk with two forks that turn north and one that turns south. The
        // lane that is inside at the north forks is outside at the south one, so the forks ask
        // for opposite orders, and two outweigh one whichever id sorts first.
        const trunk = (r: string) => [
            line(r, [[0.008, 0], [0.006, 0]]),
            line(r, [[0.006, 0], [0.004, 0]]),
            line(r, [[0.004, 0], [0.002, 0]]),
            line(r, [[0.002, 0], [0, 0]]),
            line(r, [[0.006, 0], [0.006, 0.002]]),
            line(r, [[0.004, 0], [0.004, 0.002]]),
            line(r, [[0.002, 0], [0.002, -0.002]]),
        ];
        for (const ids of [['A', 'B'], ['B', 'A'], ['-2', '-100'], ['-100', '-2']]) {
            const g = buildLineGraph(ids.flatMap(trunk));
            orderLanes(g);
            const drawn = layoutAtZoom(g, 16, sizes).drawOrder;
            const fork = g.nodes.find((n) => n.ports.length === 3 && Math.abs(n.x - g.nodes.reduce((m, o) => Math.max(m, o.ports.length === 3 ? o.x : -1), -1)) < 1e-12)!;
            const east = fork.ports.find((p) => p.end === 'b')!;
            // At the easternmost fork, a north one, the inside lane is at the bottom.
            expect(drawn).toEqual(g.edges[east.edge].order.slice().reverse());
        }
    });

    it('still orders a crossing when more routes fork elsewhere than one search holds', () => {
        // Nine two-route forks far apart involve eighteen routes, more than one search takes.
        // They ask nothing of each other or of the crossing, so each is searched on its own.
        const west = [[-0.002, 0], [0, 0]];
        const east = [[0, 0], [0.002, 0]];
        const features = [
            ...['A', 'C', 'E'].flatMap((r) => [line(r, west), line(r, east)]),
            line('B', [[0, -0.002], [0, 0]]),
            line('B', [[0, 0], [0, 0.002]]),
        ];
        for (let k = 0; k < 9; k++) {
            const y = 0.01 * (k + 1);
            for (const r of [`F${k}a`, `F${k}b`]) {
                features.push(line(r, [[0.002, y], [0, y]]), line(r, [[0, y], [-0.002, y]]), line(r, [[0, y], [0, y + 0.002]]));
            }
        }
        const g = buildLineGraph(features);
        orderLanes(g);
        const order = layoutAtZoom(g, 16, sizes).drawOrder;
        expect(woven(order, ['A', 'C', 'E'], ['B'])).toBe(0);
        for (let k = 0; k < 9; k++) {
            const node = g.nodes.find((n) => n.ports.length === 3 && g.edges[n.ports[0].edge].routes.includes(`F${k}a`))!;
            const leg = node.ports.find((p) => p.end === 'b')!;
            const inside = g.edges[leg.edge].order.slice().reverse();
            expect(order.filter((r) => inside.includes(r))).toEqual(inside);
        }
    });

    it('hands each caller its own array, and takes route ids with any character in them', () => {
        const fork = (ids: string[]) => {
            const g = buildLineGraph(ids.flatMap((r) => [
                line(r, [[0.002, 0], [0, 0]]),
                line(r, [[0, 0], [-0.002, 0]]),
                line(r, [[0, 0], [0, 0.002]]),
            ]));
            orderLanes(g);
            return g;
        };
        const g = fork(['A', 'B', 'C']);
        const first = layoutAtZoom(g, 16, sizes).drawOrder.slice();
        layoutAtZoom(g, 16, sizes).drawOrder.reverse();
        expect(layoutAtZoom(g, 15, sizes).drawOrder).toEqual(first);

        const odd = fork(['a\nb', 'c', 'a', 'b\nc', 'a,b']);
        const drawn = layoutAtZoom(odd, 16, sizes).drawOrder;
        expect(drawn.slice().sort()).toEqual(['a', 'a\nb', 'a,b', 'b\nc', 'c']);
        const node = odd.nodes.find((n) => n.ports.length === 3)!;
        const east = node.ports.find((p) => p.end === 'b')!;
        expect(drawn).toEqual(odd.edges[east.edge].order.slice().reverse());
    });

    it('follows the list of routes when it changes', () => {
        const g = buildLineGraph([
            line('A', [[-0.002, 0], [0, 0], [0.002, 0]]),
            line('B', [[-0.002, 0], [0, 0], [0.002, 0]]),
            line('C', [[0, -0.002], [0, 0]]),
        ]);
        orderLanes(g);
        expect(layoutAtZoom(g, 16, sizes).drawOrder.slice().sort()).toEqual(['A', 'B', 'C']);
        const c = g.routes.get('C')!;
        g.routes.delete('C');
        expect(layoutAtZoom(g, 16, sizes).drawOrder.slice().sort()).toEqual(['A', 'B']);
        g.routes.set('C', c);
        expect(layoutAtZoom(g, 16, sizes).drawOrder.slice().sort()).toEqual(['A', 'B', 'C']);
    });

    it('still orders one fork when another has a route the graph does not list', () => {
        const fork = (ids: string[], y: number) => ids.flatMap((r) => [
            line(r, [[0.002, y], [0, y]]),
            line(r, [[0, y], [-0.002, y]]),
            line(r, [[0, y], [0, y + 0.002]]),
        ]);
        for (const ids of [['A', 'B'], ['B', 'A']]) {
            const g = buildLineGraph([...fork(ids, 0), ...fork(['Y', 'Z'], 0.01)]);
            orderLanes(g);
            g.routes.delete('Z');
            const node = g.nodes.find((n) => n.ports.length === 3 && g.edges[n.ports[0].edge].routes.includes('A'))!;
            const east = node.ports.find((p) => p.end === 'b')!;
            const inside = g.edges[east.edge].order.slice().reverse();
            const drawn = layoutAtZoom(g, 16, sizes).drawOrder;
            expect(drawn.filter((r) => inside.includes(r))).toEqual(inside);
        }
    });
    it('keeps one order at every zoom, lane size and viewport', () => {
        // The order is the graph's. Read again at each zoom, it changes wherever two near-equal
        // answers trade places as short edges merge, and a whole route pops above another.
        for (const name of ['mfo', 'ramba', 'example']) {
            const fc = JSON.parse(readFileSync(new URL(`./fixtures/${name}.src.geojson`, import.meta.url), 'utf8'));
            for (const routeProperty of ['route_id', 'route_colour']) {
                const g = buildLineGraph(fc.features, {routeProperty, colorProperty: 'route_colour'});
                orderLanes(g);
                const first = layoutAtZoom(g, 19, sizes).drawOrder;
                expect(first.slice().sort()).toEqual([...g.routes.keys()].sort());
                const n = g.nodes[0];
                const corner = {minX: n.x - 1e-5, minY: n.y - 1e-5, maxX: n.x + 1e-5, maxY: n.y + 1e-5};
                for (let zoom = 9; zoom < 19; zoom += name === 'ramba' ? 2.5 : 0.5) {
                    expect(layoutAtZoom(g, zoom, sizes, {bounds: corner}).drawOrder).toEqual(first);
                    expect(layoutAtZoom(g, zoom, () => ({spacing: 3, width: 2, casingWidth: 0}), {bounds: corner}).drawOrder).toEqual(first);
                    expect(layoutAtZoom(g, zoom, () => ({spacing: 9, width: 7, casingWidth: 2}), {bounds: corner}).drawOrder).toEqual(first);
                }
            }
        }
    });

    it('lets a lane end on a long edge outweigh one on a short stub', () => {
        // The short route ends on a 2 m stub where the long route passes, and the long route ends
        // on a 400 m edge where the short route passes. One of the two lane ends is drawn over
        // the other route whichever is on top. The stub is merged into its junction or too small
        // to read at nearly every zoom, so the lane end to hide is the long edge's.
        for (const [stub, long] of [['A', 'B'], ['B', 'A']]) {
            const g = buildLineGraph([
                line(stub, [[-0.00002, 0], [0, 0]]),
                line(stub, [[-0.00002, 0], [-0.002, 0.001]]),
                line(stub, [[-0.00002, 0], [-0.002, -0.001]]),
                line(long, [[0, -0.002], [0, 0]]),
                line(long, [[0, 0], [0, 0.002]]),
                line(long, [[0.006, 0], [0.01, 0]]),
                line(long, [[0.006, 0], [0.004, 0.001]]),
                line(long, [[0.006, 0], [0.004, -0.001]]),
                // The stub's route is the longer of the two, so it is not length that decides.
                line(stub, [[0.01, -0.02], [0.01, 0]]),
                line(stub, [[0.01, 0], [0.01, 0.02]]),
            ]);
            orderLanes(g);
            expect(layoutAtZoom(g, 16, sizes).drawOrder).toEqual([long, stub]);
        }
    });

    it('orders a set of routes too large to weigh every order of', () => {
        // Twenty spurs end at one node that four routes pass through, so all twenty-four meet
        // and none can be searched apart from the rest. A, C and E run through together and B
        // crosses them.
        const features = [
            ...['A', 'C', 'E'].flatMap((r) => [line(r, [[-0.002, 0], [0, 0]]), line(r, [[0, 0], [0.002, 0]])]),
            line('B', [[0, -0.002], [0, 0]]),
            line('B', [[0, 0], [0, 0.002]]),
        ];
        const spurs: string[] = [];
        for (let k = 0; k < 20; k++) {
            const angle = Math.PI * (0.05 + 0.4 * (k % 5) / 5) + (Math.PI / 2) * Math.floor(k / 5);
            // Named to sort among and after the through routes.
            const id = k % 2 ? `D${k}` : `S${k}`;
            spurs.push(id);
            features.push(line(id, [[0.002 * Math.cos(angle), 0.002 * Math.sin(angle)], [0, 0]]));
        }
        const g = buildLineGraph(features);
        orderLanes(g);
        const order = layoutAtZoom(g, 16, sizes).drawOrder;
        expect(order.slice().sort()).toEqual([...g.routes.keys()].sort());
        expect(woven(order, ['A', 'C', 'E'], ['B'])).toBe(0);
        // Every spur's lane ends where the four pass, so every spur is drawn under all four.
        const lowest = Math.min(...['A', 'B', 'C', 'E'].map((r) => order.indexOf(r)));
        for (const id of spurs) expect(order.indexOf(id)).toBeLessThan(lowest);
        expect(layoutAtZoom(g, 12, sizes).drawOrder).toEqual(order);
    });
});
