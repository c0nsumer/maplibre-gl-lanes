/**
 * Dash patterns are measured in lane widths, as a MapLibre dash array is,
 * and they hold their place on the ground between rebuilds. The drawing is
 * shaders, so what is checked here is the uniforms the layer sets: the
 * period it asks for, and that the period does not move when the map zooms
 * without rebuilding.
 */
import {describe, it, expect} from 'vitest';
import {readFileSync} from 'node:fs';
import {buildLineGraph} from '../src/core/graph';
import {orderLanes} from '../src/core/order';
import {LaneLayer, type LaneRenderArgs} from '../src/render/layer';

const fc = JSON.parse(readFileSync(new URL('./fixtures/example.src.geojson', import.meta.url), 'utf8'));
const first = buildLineGraph(fc.features, {routeProperty: 'route_id', colorProperty: 'route_colour'});
const [dotted, dashed] = [...first.routes.keys()];
const graph = buildLineGraph(fc.features, {
    routeProperty: 'route_id', colorProperty: 'route_colour',
    routes: {
        [dotted]: {dash: [0, 2], dashCap: 'round'},
        [dashed]: {dash: [1, 1]},
    },
});
orderLanes(graph);
/** Widths that change with the zoom, so a period from the wrong zoom shows up. */
const style = (z: number) => ({spacing: z + 2, width: z, casingWidth: 1});

function recordingGl() {
    const dashes: [number, number][] = [];
    const floats: Record<string, number> = {};
    /** One entry per draw call, with the uniforms it was made under. */
    const draws: {outset: number; dash: [number, number]; cap: number; grow: number; first: number}[] = [];
    const names = new Map<object, string>();
    const now: Record<string, number> = {};
    let dash: [number, number] = [0, 0];
    const gl = new Proxy({}, {
        get: (_, name: string) => {
            if (name === 'getProgramParameter' || name === 'getShaderParameter') return () => true;
            // A complete framebuffer, so a translucent look gets its buffer and its marks.
            if (name === 'FRAMEBUFFER_COMPLETE') return 1;
            if (name === 'checkFramebufferStatus') return () => 1;
            if (name === 'getAttribLocation') return () => 0;
            if (name === 'getUniformLocation') return (_p: unknown, u: string) => {
                const key = {};
                names.set(key, u);
                return key;
            };
            if (name === 'uniform1f') return (loc: object, v: number) => {
                floats[names.get(loc) ?? '?'] = v;
                now[names.get(loc) ?? '?'] = v;
            };
            if (name === 'uniform2f') return (loc: object, x: number, y: number) => {
                if (names.get(loc) !== 'u_dash') return;
                dash = [x, y];
                if (x || y) dashes.push([x, y]);
            };
            if (name === 'drawElements') return (_m: number, _c: number, _t: number, offset: number) => {
                draws.push({outset: now.u_outset, dash, cap: now.u_cap, grow: now.u_dash_grow, first: offset / 4});
            };
            return () => ({});
        },
    }) as unknown as WebGL2RenderingContext;
    return {gl, dashes, floats, draws};
}

const args = {
    shaderData: {variantName: 'mercator', vertexShaderPrelude: '', define: ''},
    getProjectionData: () => ({
        mainMatrix: new Float64Array(16), fallbackMatrix: new Float64Array(16),
        tileMercatorCoords: [0, 0, 1, 1], clippingPlane: [0, 0, 0, 1],
        projectionTransition: 0, clipAntimeridian: false,
    }),
} as unknown as LaneRenderArgs;

function mapStub(zoom: {value: number}) {
    return {
        getTerrain: () => null, getZoom: () => zoom.value, getPixelRatio: () => 1, triggerRepaint: () => {},
        getBounds: () => ({getWest: () => -180, getSouth: () => -85, getEast: () => 180, getNorth: () => 85}),
        unproject: () => ({lng: 0, lat: 0}),
    };
}

describe('dash patterns', () => {
    it('ask for a period of dash plus gap lane widths', () => {
        const zoom = {value: 16};
        const layer = new LaneLayer({id: 'lanes', graph, sizes: style, worker: false});
        const {gl, dashes} = recordingGl();
        layer.onAdd(mapStub(zoom), gl);
        layer.render(gl, args);
        const w = style(16).width;
        // A dashed route's period is the two together, as MapLibre reads it.
        expect(dashes).toContainEqual([1 * w, 1 * w]);
        // Dots are geometry, a quad each, so no pattern is asked for them
        // (test/dots.test.ts has their spacing).
        expect(dashes.some(([x]) => x === 0)).toBe(false);
    });

    it('hold the pattern still when the zoom moves without a rebuild', () => {
        const zoom = {value: 16};
        const layer = new LaneLayer({id: 'lanes', graph, sizes: style, worker: false});
        const {gl, dashes, floats} = recordingGl();
        layer.onAdd(mapStub(zoom), gl);
        layer.render(gl, args);
        const built = layer.getBuildInfo()!.build;
        const atBuild = [...dashes];
        expect(floats.u_along_scale).toBe(1);

        // Inside the rebuild threshold: the mesh, and the distances along it,
        // are still the ones built at z16.
        zoom.value = 16.2;
        dashes.length = 0;
        layer.render(gl, args);
        expect(layer.getBuildInfo()!.build).toBe(built);
        expect(dashes).toEqual(atBuild);
        expect(floats.u_along_scale).toBeCloseTo(Math.pow(2, 0.2), 6);
        // The lanes themselves still follow the current zoom.
        expect(floats.u_outset).toBeCloseTo(style(16.2).width / 2 + 0.5, 6);
    });

    it('give a per-edge dash its own pass, under the same route', () => {
        const zoom = {value: 16};
        // One edge dashed, the rest of the graph as its routes ask for.
        const plain = buildLineGraph(fc.features, {routeProperty: 'route_id', colorProperty: 'route_colour'});
        orderLanes(plain);
        const layer = new LaneLayer({
            id: 'lanes', graph: plain, sizes: style, worker: false,
            laneStyle: (e) => (e.id === 0 ? {dash: [3, 3], dashCap: 'round'} : null),
        });
        const {gl, dashes, draws} = recordingGl();
        layer.onAdd(mapStub(zoom), gl);
        layer.render(gl, args);
        const w = style(16).width;
        expect(dashes).toContainEqual([3 * w, 3 * w]);
        // The cap travels with the dash, on the pass the dash is drawn in.
        expect(draws.some((d) => d.dash[0] === 3 * w && d.cap === 1)).toBe(true);
        // A field left out keeps the route's own: these routes carry no
        // dash of their own, so nothing else on them is dashed.
        expect(dashes.filter(([x]) => x !== 3 * w)).toEqual([]);
    });

    it('lay every casing of a route down before any of its fills', () => {
        const zoom = {value: 16};
        const plain = buildLineGraph(fc.features, {routeProperty: 'route_id', colorProperty: 'route_colour'});
        orderLanes(plain);
        const dashed = new Set(plain.edges.slice(0, 2).map((e) => e.id));
        const layer = new LaneLayer({
            id: 'lanes', graph: plain, sizes: style, worker: false,
            laneStyle: (e) => (dashed.has(e.id) ? {dash: [1, 1]} : null),
        });
        const {gl, draws} = recordingGl();
        layer.onAdd(mapStub(zoom), gl);
        layer.render(gl, args);
        const casing = style(16).width / 2 + style(16).casingWidth + 0.5;
        // A route is more than one pass when its ways look different, and
        // a casing drawn after a neighboring fill would show as a seam
        // where the two meet. So two casing passes of one route run back to
        // back, with no fill of that route between them.
        const batched = draws.some((d, i) => {
            const next = draws[i + 1];
            return !!next && d.outset === casing && next.outset === casing && d.first !== next.first;
        });
        expect(batched).toBe(true);
        const fills = draws.filter((d) => d.outset !== casing);
        expect(fills.length).toBeGreaterThan(0);
        expect(fills.some((d) => d.dash[0] > 0)).toBe(true);
    });

    it('case a one-color dash in its own shape, grown by the casing width at each end', () => {
        const zoom = {value: 16};
        const [a, b, c] = [...first.routes.keys()];
        const cased = buildLineGraph(fc.features, {
            routeProperty: 'route_id', colorProperty: 'route_colour',
            routes: {
                [a]: {dash: [4, 1], dashCap: 'square'},
                [b]: {dash: [2, 1], dashCap: 'round'},
                [c]: {dash: [3, 2], dashColor: 'white'},
            },
        });
        orderLanes(cased);
        const layer = new LaneLayer({id: 'lanes', graph: cased, sizes: style, worker: false});
        const {gl, draws} = recordingGl();
        layer.onAdd(mapStub(zoom), gl);
        layer.render(gl, args);
        const {width: w, casingWidth} = style(16);
        const casing = draws.filter((d) => d.outset === w / 2 + casingWidth + 0.5);
        const fills = draws.filter((d) => d.outset === w / 2 + 0.5);
        // The casing is cut to the same period as the fill, and reaches into the gap.
        const square = casing.filter((d) => d.dash[0] === 4 * w);
        expect(square.length).toBeGreaterThan(0);
        // A square cap reaches half a lane width past the dash, and the casing goes round that.
        expect(square.every((d) => d.dash[1] === w && d.grow === w / 2 + casingWidth && d.cap === 0.25)).toBe(true);
        // A round dash is cased by the wider outset alone, under its own cap, not the last route's.
        const round = casing.filter((d) => d.dash[0] === 2 * w);
        expect(round.length).toBeGreaterThan(0);
        expect(round.every((d) => d.cap === 1)).toBe(true);
        // No fill is grown by the casing, or the dashes would change length: only by its square cap.
        expect(fills.some((d) => d.dash[0] === 4 * w)).toBe(true);
        expect(fills.every((d) => d.grow === (d.dash[0] === 4 * w ? w / 2 : 0))).toBe(true);
        // With a dash color the gaps are filled, so the casing stays one solid ribbon.
        expect(casing.some((d) => d.dash[0] === 3 * w)).toBe(false);
        expect(fills.some((d) => d.dash[0] === 3 * w)).toBe(true);
    });

    it('grow the casing of a butt dash by the casing width alone, and no fill', () => {
        const zoom = {value: 16};
        const [a] = [...first.routes.keys()];
        const butt = buildLineGraph(fc.features, {
            routeProperty: 'route_id', colorProperty: 'route_colour',
            routes: {[a]: {dash: [2, 2]}},
        });
        orderLanes(butt);
        const layer = new LaneLayer({id: 'lanes', graph: butt, sizes: style, worker: false});
        const {gl, draws} = recordingGl();
        layer.onAdd(mapStub(zoom), gl);
        layer.render(gl, args);
        const {width: w, casingWidth} = style(16);
        const dashed = draws.filter((d) => d.dash[0] === 2 * w);
        const casing = dashed.filter((d) => d.outset === w / 2 + casingWidth + 0.5);
        const fills = dashed.filter((d) => d.outset === w / 2 + 0.5);
        expect(casing.length).toBeGreaterThan(0);
        expect(fills.length).toBeGreaterThan(0);
        expect(casing.every((d) => d.grow === casingWidth && d.cap === 0)).toBe(true);
        expect(fills.every((d) => d.grow === 0 && d.cap === 0)).toBe(true);
    });

    it('cut every pass of a translucent look to the same dash: marks, partial edges and the clearing', () => {
        const zoom = {value: 16};
        const [a, b] = [...first.routes.keys()];
        const cased = buildLineGraph(fc.features, {
            routeProperty: 'route_id', colorProperty: 'route_colour',
            routes: {[a]: {dash: [4, 2], dashCap: 'square'}, [b]: {dash: [2, 2], dashCap: 'round'}},
        });
        orderLanes(cased);
        // A translucent casing and layer: the casing and the fill are each drawn twice, and the
        // marks cleared after, all through the dash.
        const layer = new LaneLayer({id: 'lanes', graph: cased, sizes: style, worker: false, casingColor: 'rgba(0, 0, 0, 0.4)', opacity: 0.5});
        const {gl, draws} = recordingGl();
        layer.onAdd(mapStub(zoom), gl);
        layer.render(gl, args);
        const {width: w, casingWidth} = style(16);
        const square = draws.filter((d) => d.dash[0] === 4 * w);
        const casing = square.filter((d) => d.outset === w / 2 + casingWidth + 0.5);
        const rest = square.filter((d) => d.outset === w / 2 + 0.5);
        // Two casing draws a group, and the fill twice plus its clearing.
        expect(casing.length).toBeGreaterThanOrEqual(2);
        expect(rest.length).toBeGreaterThanOrEqual(3);
        expect(casing.every((d) => d.grow === w / 2 + casingWidth && d.cap === 0.25)).toBe(true);
        expect(rest.every((d) => d.grow === w / 2 && d.cap === 0.25)).toBe(true);
        // The round route's passes keep their own cap whichever route drew before them.
        const round = draws.filter((d) => d.dash[0] === 2 * w);
        expect(round.length).toBeGreaterThanOrEqual(5);
        expect(round.every((d) => d.cap === 1 && d.grow === 0)).toBe(true);
        // And no solid draw is left with a dash's reach.
        expect(draws.filter((d) => d.dash[0] === 0 && d.dash[1] === 0).every((d) => d.grow === 0)).toBe(true);
    });

    it('size the reach past a dash end at the current zoom, though the dash is sized at the build', () => {
        const zoom = {value: 16};
        const [a] = [...first.routes.keys()];
        const cased = buildLineGraph(fc.features, {
            routeProperty: 'route_id', colorProperty: 'route_colour',
            routes: {[a]: {dash: [4, 2], dashCap: 'square'}},
        });
        orderLanes(cased);
        const layer = new LaneLayer({id: 'lanes', graph: cased, sizes: style, worker: false});
        const {gl, draws} = recordingGl();
        layer.onAdd(mapStub(zoom), gl);
        layer.render(gl, args);
        const built = layer.getBuildInfo()!.build;
        zoom.value = 16.2;
        draws.length = 0;
        layer.render(gl, args);
        expect(layer.getBuildInfo()!.build).toBe(built);
        // The period is still the build's; the cap and the casing are the lane's own on screen.
        const now = style(16.2);
        const square = draws.filter((d) => d.dash[0] === 4 * style(16).width);
        expect(square.length).toBeGreaterThan(0);
        const grows = new Set(square.map((d) => +d.grow.toFixed(6)));
        expect(grows).toEqual(new Set([+(now.width / 2).toFixed(6), +(now.width / 2 + now.casingWidth).toFixed(6)]));
    });

    it('leave a dash uncased when the route turns its casing off', () => {
        const zoom = {value: 16};
        const [a] = [...first.routes.keys()];
        const bare = buildLineGraph(fc.features, {
            routeProperty: 'route_id', colorProperty: 'route_colour',
            routes: {[a]: {dash: [4, 1], casing: false}},
        });
        orderLanes(bare);
        const layer = new LaneLayer({id: 'lanes', graph: bare, sizes: style, worker: false});
        const {gl, draws} = recordingGl();
        layer.onAdd(mapStub(zoom), gl);
        layer.render(gl, args);
        const w = style(16).width;
        const dashed = draws.filter((d) => d.dash[0] === 4 * w);
        expect(dashed.length).toBeGreaterThan(0);
        expect(dashed.every((d) => d.outset === w / 2 + 0.5 && d.grow === 0)).toBe(true);
    });

    it('take the new width once a rebuild has happened', () => {
        const zoom = {value: 16};
        const layer = new LaneLayer({id: 'lanes', graph, sizes: style, worker: false});
        const {gl, dashes, floats} = recordingGl();
        layer.onAdd(mapStub(zoom), gl);
        layer.render(gl, args);
        zoom.value = 17;
        dashes.length = 0;
        layer.render(gl, args);
        expect(layer.getBuildInfo()!.zoom).toBe(17);
        expect(dashes).toContainEqual([style(17).width, style(17).width]);
        expect(floats.u_along_scale).toBe(1);
    });
});
