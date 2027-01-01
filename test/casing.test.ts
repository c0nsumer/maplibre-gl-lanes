/**
 * A translucent casing is blended once per pixel, with a mark kept in the
 * depth buffer (see `DEPTH_MARK` in the layer). The drawing itself is
 * shaders, so what is checked here is what the layer asks of the context:
 * that every colored draw keeps MapLibre's depth test at the layer's depth,
 * so an opaque fill above covers it, that a translucent casing gets the
 * passes that make the mark work in the gap behind that depth, that a
 * translucent fill paints each pixel once the same way, and that
 * MapLibre's stencil buffer, which holds its tile clipping masks, is never
 * written: the stencil test is on only while the layer's own buffer is
 * bound, where each pixel names the route whose fill is on it (see
 * `OWN_SOFT` in the layer).
 */
import {describe, it, expect} from 'vitest';
import {readFileSync} from 'node:fs';
import {buildLineGraph} from '../src/core/graph';
import {orderLanes} from '../src/core/order';
import {LaneLayer, tieredRouteIds, type LaneRenderArgs} from '../src/render/layer';
import type {LineGraph} from '../src/core/graph';

/** Two routes side by side from end to end: no junction, so every piece is in tier 0. */
const line = (route: string) => ({type: 'Feature', properties: {route}, geometry: {type: 'LineString', coordinates: [[-0.002, 0], [0, 0.0005], [0.002, 0]]}});
const graph = buildLineGraph([line('A'), line('B')] as GeoJSON.Feature[], {routeProperty: 'route'});
orderLanes(graph);
/** The example has routes that pass junctions where others end: pieces in more than one tier. */
const fc = JSON.parse(readFileSync(new URL('./fixtures/example.src.geojson', import.meta.url), 'utf8'));
const tiered = buildLineGraph(fc.features, {routeProperty: 'route_id', colorProperty: 'route_colour'});
orderLanes(tiered);
const style = () => ({spacing: 8, width: 6, casingWidth: 1});

const GL = {
    DEPTH_RANGE: 0x0b70, DEPTH_TEST: 0x0b71, STENCIL_TEST: 0x0b90, LESS: 0x0201, LEQUAL: 0x0203, ALWAYS: 0x0207,
    EQUAL: 0x0202, NOTEQUAL: 0x0205, KEEP: 0x1e00, REPLACE: 0x1e01, ZERO: 0,
    COLOR_BUFFER_BIT: 0x4000, DEPTH_BUFFER_BIT: 0x100, STENCIL_BUFFER_BIT: 0x400,
    FRAMEBUFFER: 0x8d40, FRAMEBUFFER_BINDING: 0x8ca6, FRAMEBUFFER_COMPLETE: 0x8cd5,
    drawingBufferWidth: 100, drawingBufferHeight: 100,
};
/** What MapLibre gives the first of 14-sublayer layers, and the gap behind it to the layer below. */
const LAYER = 1 - 14 / 65536, GAP = 1 / 65536;
const inGap = (d: number) => d > LAYER && d < LAYER + GAP;

interface Call {name: string; args: unknown[]; offscreen: boolean}
interface Draw {
    outset: number; cover: number; depthFunc: number; depthMask: boolean; depthRange: number; color: boolean; depthTest: boolean; offscreen: boolean;
    /** The stencil test and what it does: [func, ref, mask] and [fail, zfail, zpass]. */
    stencilTest: boolean; stencilFunc: number[]; stencilOp: number[]; stencilMask: number;
    kind: 'elements' | 'arrays';
}

/** Records every call, and every draw with the state it was made under. */
function recordingGl(complete = true) {
    const calls: Call[] = [];
    const draws: Draw[] = [];
    const names = new Map<object, string>();
    // MapLibre's read-only depth mode for a 2D custom layer, drawing to its framebuffer.
    const now = {outset: 0, cover: 0, depthFunc: GL.LEQUAL, depthMask: false, depthRange: LAYER, color: true, depthTest: true, offscreen: false,
        stencilTest: false, stencilFunc: [GL.ALWAYS, 0, 0xff], stencilOp: [GL.KEEP, GL.KEEP, GL.KEEP], stencilMask: 0xff};
    const gl = new Proxy(GL as Record<string, unknown>, {
        get: (target, name: string) => {
            if (name in target) return target[name];
            if (name === 'getProgramParameter' || name === 'getShaderParameter') return () => true;
            if (name === 'getAttribLocation') return () => 0;
            if (name === 'checkFramebufferStatus') return () => (complete ? GL.FRAMEBUFFER_COMPLETE : 0);
            if (name === 'getParameter') return (p: number) => (p === GL.DEPTH_RANGE ? new Float32Array([LAYER, LAYER]) : null);
            if (name === 'getUniformLocation') return (_p: unknown, u: string) => {
                const key = {};
                names.set(key, u);
                return key;
            };
            return (...args: unknown[]) => {
                calls.push({name, args, offscreen: now.offscreen});
                if (name === 'uniform1f' && names.get(args[0] as object) === 'u_outset') now.outset = args[1] as number;
                if (name === 'uniform1f' && names.get(args[0] as object) === 'u_cover') now.cover = args[1] as number;
                if (name === 'depthFunc') now.depthFunc = args[0] as number;
                if (name === 'depthMask') now.depthMask = args[0] as boolean;
                if (name === 'depthRange') now.depthRange = args[0] as number;
                if (name === 'colorMask') now.color = args[0] as boolean;
                if (name === 'enable' && args[0] === GL.DEPTH_TEST) now.depthTest = true;
                if (name === 'disable' && args[0] === GL.DEPTH_TEST) now.depthTest = false;
                if (name === 'enable' && args[0] === GL.STENCIL_TEST) now.stencilTest = true;
                if (name === 'disable' && args[0] === GL.STENCIL_TEST) now.stencilTest = false;
                if (name === 'stencilFunc') now.stencilFunc = args as number[];
                if (name === 'stencilOp') now.stencilOp = args as number[];
                if (name === 'stencilMask') now.stencilMask = args[0] as number;
                if (name === 'bindFramebuffer') now.offscreen = args[1] !== null;
                if (name === 'drawElements' || name === 'drawArrays') draws.push({...now, kind: name === 'drawElements' ? 'elements' : 'arrays'});
                return {};
            };
        },
    }) as unknown as WebGL2RenderingContext;
    return {gl, calls, draws, now};
}

const args = {
    shaderData: {variantName: 'mercator', vertexShaderPrelude: '', define: ''},
    getProjectionData: () => ({
        mainMatrix: new Float64Array(16), fallbackMatrix: new Float64Array(16),
        tileMercatorCoords: [0, 0, 1, 1], clippingPlane: [0, 0, 0, 1],
        projectionTransition: 0, clipAntimeridian: false,
    }),
} as unknown as LaneRenderArgs;

const mapStub = {
    getTerrain: () => null, getZoom: () => 16, getPixelRatio: () => 1, triggerRepaint: () => {},
    getBounds: () => ({getWest: () => -180, getSouth: () => -85, getEast: () => 180, getNorth: () => 85}),
    unproject: () => ({lng: 0, lat: 0}),
};

function drawn(opts: {casingColor?: string | null; opacity?: number}, complete = true, of: LineGraph = graph) {
    const layer = new LaneLayer({id: 'lanes', graph: of, sizes: style, worker: false, ...opts});
    const rec = recordingGl(complete);
    layer.onAdd(mapStub, rec.gl);
    layer.render(rec.gl, args);
    return rec;
}

const CASING = 6 / 2 + 1 + 0.5, FILL = 6 / 2 + 0.5;
const writesDepth = (c: Call) => (c.name === 'depthMask' && c.args[0] === true) || c.name === 'colorMask';
/** Tested at the layer's depth, without writing it: an opaque fill above covers it. */
const atLayerDepth = {depthTest: true, depthFunc: GL.LEQUAL, depthMask: false, depthRange: LAYER, color: true};
const underLayersAbove = {...atLayerDepth, offscreen: false};
/** The mark values, offsets into the gap behind the layer (see `DEPTH_CLEAR` and the rest). */
const CLEAR = LAYER + (GAP * 4) / 8, MARK = LAYER + (GAP * 3) / 8, FILL_MARK = LAYER + (GAP * 2) / 8;
/** A clear of the layer's own buffer, color and depth only: with every route in one tier, no pixel is named. */
const ownClear = (c: Call) => c.name === 'clear' && c.offscreen && ((c.args[0] as number) & GL.STENCIL_BUFFER_BIT) === 0;

describe('an opaque casing', () => {
    it('is drawn as it always was: one casing draw and one fill draw a group, tested at the layer depth', () => {
        const {calls, draws} = drawn({casingColor: '#333'});
        expect(calls.filter(writesDepth)).toEqual([]);
        expect(calls.filter((c) => c.name === 'bindFramebuffer' || c.name === 'clear')).toEqual([]);
        for (const d of draws) expect(d).toMatchObject(underLayersAbove);
        expect(draws.length).toBeGreaterThan(0);
        expect(draws.filter((d) => d.outset === CASING)).toHaveLength(draws.length / 2);
        expect(draws.filter((d) => d.outset === FILL)).toHaveLength(draws.length / 2);
        expect(draws.every((d) => d.cover === 0)).toBe(true);
    });
});

describe('a translucent casing', () => {
    const {calls, draws, now} = drawn({casingColor: 'rgba(255, 255, 255, 0.3)'});
    const groups = drawn({casingColor: '#333'}).draws.length / 2;
    const pieces = draws.filter((d) => d.kind === 'elements');

    it('is drawn into a buffer of its own, cleared first, and laid on the map once at the layer depth', () => {
        expect(pieces.length).toBeGreaterThan(0);
        for (const d of pieces) expect(d.offscreen).toBe(true);
        const clears = calls.filter((c) => c.name === 'clear');
        expect(clears).toHaveLength(1);
        expect(clears.every(ownClear)).toBe(true);
        expect(calls.findIndex((c) => c.name === 'clear')).toBeLessThan(calls.findIndex((c) => c.name === 'drawElements'));
        const last = draws[draws.length - 1];
        expect(last).toMatchObject({kind: 'arrays', ...underLayersAbove});
        expect(draws.filter((d) => d.kind === 'arrays')).toHaveLength(1);
    });

    it('tests every colored draw at or behind the layer depth', () => {
        for (const d of draws.filter((x) => x.color)) {
            expect(d.depthTest).toBe(true);
            expect([GL.LEQUAL, GL.LESS]).toContain(d.depthFunc);
            expect(d.depthRange).toBeGreaterThanOrEqual(LAYER);
        }
    });

    it('writes depth only in the gap behind the layer, and only in its own buffer', () => {
        for (const d of draws.filter((x) => x.depthMask)) {
            expect(inGap(d.depthRange)).toBe(true);
            expect(d.offscreen).toBe(true);
        }
    });

    it('draws each casing twice: fragments that cover their pixel test and set the mark, the rest only test it', () => {
        const casings = pieces.filter((d) => d.outset === CASING);
        expect(casings).toHaveLength(2 * groups);
        for (let i = 0; i < casings.length; i += 2) {
            expect(casings[i]).toMatchObject({cover: 1, depthFunc: GL.LESS, depthMask: true, color: true, depthRange: MARK});
            expect(casings[i + 1]).toMatchObject({cover: 2, depthFunc: GL.LESS, depthMask: false, color: true, depthRange: MARK});
        }
    });

    it('draws each fill whole, then clears the mark under it without color', () => {
        const fills = pieces.filter((d) => d.outset === FILL);
        expect(fills).toHaveLength(2 * groups);
        for (let i = 0; i < fills.length; i += 2) {
            expect(fills[i]).toMatchObject({cover: 0, ...atLayerDepth});
            expect(fills[i + 1]).toMatchObject({cover: 3, depthFunc: GL.ALWAYS, depthMask: true, depthRange: CLEAR, color: false});
        }
    });

    it('never touches the stencil buffer with every route in one tier, nor clears any buffer of the map', () => {
        expect(calls.filter((c) => /stencil/i.test(c.name))).toEqual([]);
        expect(calls.filter((c) => c.name === 'clear' && !ownClear(c))).toEqual([]);
        expect(calls.some((c) => c.name === 'enable' && c.args[0] === GL.STENCIL_TEST)).toBe(false);
    });

    it('leaves color, depth and the framebuffer as MapLibre set them', () => {
        expect(now).toMatchObject({...underLayersAbove, cover: 0});
    });
});

describe('a translucent fill', () => {
    const {calls, draws, now} = drawn({casingColor: null, opacity: 0.6});
    const groups = drawn({casingColor: null}).draws.length;
    const fills = draws.filter((d) => d.kind === 'elements');

    it('paints each pixel once: fragments that cover their pixel test and set a fill mark, the rest only test it', () => {
        const painted = fills.filter((d) => d.color);
        expect(painted).toHaveLength(2 * groups);
        for (let i = 0; i < painted.length; i += 2) {
            expect(painted[i]).toMatchObject({outset: FILL, cover: 1, depthFunc: GL.LESS, depthMask: true, depthRange: FILL_MARK, offscreen: true});
            expect(painted[i + 1]).toMatchObject({outset: FILL, cover: 2, depthFunc: GL.LESS, depthMask: false, depthRange: FILL_MARK, offscreen: true});
        }
    });

    it('clears the mark under each route once its fill is down, so other routes still blend over it', () => {
        const clears = fills.filter((d) => !d.color);
        expect(clears).toHaveLength(groups);
        for (const d of clears) expect(d).toMatchObject({cover: 3, depthFunc: GL.ALWAYS, depthMask: true, depthRange: CLEAR});
        expect(fills[fills.length - 1].color).toBe(false);
    });

    it('sits nearer than the casing mark, so a fill passes over its own casing', () => {
        const cased = drawn({casingColor: 'rgba(255, 255, 255, 0.3)', opacity: 0.6}).draws;
        const casing = cased.find((d) => d.outset === CASING && d.cover === 1)!;
        const fill = cased.find((d) => d.outset === FILL && d.cover === 1)!;
        expect(fill.depthRange).toBeLessThan(casing.depthRange);
    });

    it('never touches the stencil buffer with every route in one tier, and leaves depth and the framebuffer as MapLibre set them', () => {
        expect(calls.filter((c) => /stencil/i.test(c.name) || (c.name === 'clear' && !ownClear(c)))).toEqual([]);
        expect(now).toMatchObject({...underLayersAbove, cover: 0});
        expect(draws[draws.length - 1]).toMatchObject({kind: 'arrays', ...underLayersAbove});
    });

    it('is drawn as it always was when opaque', () => {
        const {calls, draws} = drawn({casingColor: null});
        expect(calls.filter(writesDepth)).toEqual([]);
        expect(calls.filter((c) => c.name === 'bindFramebuffer')).toEqual([]);
        for (const d of draws) expect(d).toMatchObject(underLayersAbove);
    });
});

describe('a highlight over a translucent casing', () => {
    it('draws its halo and outline at the layer depth in the layer\'s own buffer, and clears the mark in a draw of its own', () => {
        const layer = new LaneLayer({id: 'lanes', graph, sizes: style, worker: false, casingColor: 'rgba(255, 255, 255, 0.3)'});
        const rec = recordingGl();
        layer.onAdd(mapStub, rec.gl);
        layer.setHighlight([...graph.routes.keys()][0]);
        layer.render(rec.gl, args);
        const wide = rec.draws.filter((d) => d.outset > CASING);
        expect(wide.length).toBeGreaterThan(0);
        for (const d of wide.filter((x) => x.color)) expect(d).toMatchObject({...atLayerDepth, offscreen: true});
        for (const d of wide.filter((x) => !x.color)) expect(d).toMatchObject({depthFunc: GL.ALWAYS, depthMask: true, offscreen: true});
        expect(rec.now).toMatchObject({...underLayersAbove, cover: 0});
    });
});

describe('what else needs the casing blended once', () => {
    it('a layer that is itself translucent, since its casing then is', () => {
        expect(drawn({casingColor: '#333', opacity: 0.6}).draws[0]).toMatchObject({outset: CASING, cover: 1, depthMask: true, offscreen: true});
    });

    it('but not without a buffer of its own: an incomplete framebuffer leaves the look blended as it comes', () => {
        const {calls, draws} = drawn({casingColor: 'rgba(255, 255, 255, 0.3)'}, false);
        expect(calls.filter(writesDepth)).toEqual([]);
        expect(calls.filter((c) => c.name === 'clear')).toEqual([]);
        expect(draws.length).toBeGreaterThan(0);
        for (const d of draws) expect(d).toMatchObject(underLayersAbove);
    });
});

describe('the layer depth', () => {
    // Reading DEPTH_RANGE is a round trip to the GPU process that blocks the frame.
    it('is read again only when the layer moves in the style', () => {
        const layer = new LaneLayer({id: 'lanes', graph, sizes: style, worker: false});
        const rec = recordingGl();
        let reads = 0;
        const gl = new Proxy(rec.gl as unknown as Record<string, unknown>, {
            get: (target, name: string) => name === 'getParameter'
                ? (p: number) => {
                    if (p === GL.DEPTH_RANGE) reads++;
                    return (target.getParameter as (p: number) => unknown)(p);
                }
                : target[name],
        }) as unknown as WebGL2RenderingContext;
        let order = ['background', 'lanes'];
        layer.onAdd({...mapStub, getLayersOrder: () => order}, gl);
        layer.render(gl, args);
        layer.render(gl, args);
        layer.render(gl, args);
        expect(reads).toBe(1);
        order = ['background', 'water', 'lanes'];
        layer.render(gl, args);
        layer.render(gl, args);
        expect(reads).toBe(2);
    });
});

describe('routes with pieces in more than one tier', () => {
    const ID = 0x3f, SOFT = 0x80, HOLD = 0x40;
    const stencilCall = (c: Call) => /stencil/i.test(c.name) || ((c.name === 'enable' || c.name === 'disable') && c.args[0] === GL.STENCIL_TEST)
        || (c.name === 'clear' && ((c.args[0] as number) & GL.STENCIL_BUFFER_BIT) !== 0);
    /** Nothing of the stencil is asked or changed while MapLibre's framebuffer is bound, but to turn the test off. */
    const mapStencilUntouched = (rec: ReturnType<typeof recordingGl>) => {
        const onMap = rec.calls.filter((c) => !c.offscreen && stencilCall(c));
        for (const c of onMap) expect(c).toMatchObject({name: 'disable', args: [GL.STENCIL_TEST]});
        for (const d of rec.draws.filter((x) => !x.offscreen)) expect(d.stencilTest).toBe(false);
        expect(rec.now.stencilTest).toBe(false);
    };
    const named = (d: Draw) => d.stencilOp[2] === GL.REPLACE;
    const ownId = (d: Draw) => d.stencilFunc[1] & ID;

    it('have an id each, and every other route none', () => {
        // The id is asked for from the route's second run on: its first has none of its fill under it.
        const rec = drawn({casingColor: '#333'}, true, tiered);
        const ids = new Set(rec.draws.filter(named).map(ownId));
        expect(ids.has(0)).toBe(true);
        expect(ids.size).toBeGreaterThan(1);
    });

    describe('under an opaque casing', () => {
        const rec = drawn({casingColor: '#333'}, true, tiered);
        const pieces = rec.draws.filter((d) => d.kind === 'elements');

        it('are drawn into the layer\'s own buffer, where alone the stencil is cleared, tested and written', () => {
            expect(pieces.length).toBeGreaterThan(0);
            for (const d of pieces) expect(d).toMatchObject({offscreen: true, stencilTest: true});
            const clears = rec.calls.filter((c) => c.name === 'clear');
            expect(clears).toHaveLength(1);
            expect(clears[0]).toMatchObject({offscreen: true, args: [GL.COLOR_BUFFER_BIT | GL.DEPTH_BUFFER_BIT | GL.STENCIL_BUFFER_BIT]});
            mapStencilUntouched(rec);
            expect(rec.draws[rec.draws.length - 1]).toMatchObject({kind: 'arrays', ...underLayersAbove});
            expect(rec.now).toMatchObject({...underLayersAbove, cover: 0});
        });

        it('keep each casing off the pixels that name its own route, and unname the ones it is drawn on', () => {
            const casings = pieces.filter((d) => d.outset === CASING);
            expect(casings.length).toBeGreaterThan(0);
            for (const d of casings) {
                expect(d).toMatchObject({cover: 4, color: true, stencilOp: [GL.KEEP, GL.ZERO, GL.ZERO]});
                expect([GL.NOTEQUAL, GL.ALWAYS]).toContain(d.stencilFunc[0]);
                expect(d.stencilFunc[2]).toBe(ID);
                if (d.stencilFunc[0] === GL.NOTEQUAL) expect(d.stencilFunc[1]).toBeGreaterThan(0);
            }
            // A route's first run has none of its fill under it, so only a later one asks.
            const asking = casings.filter((d) => d.stencilFunc[0] === GL.NOTEQUAL).map((d) => d.stencilFunc[1]);
            expect(asking.length).toBeGreaterThan(0);
            for (const id of asking) {
                const first = pieces.findIndex((d) => d.outset === FILL && ownId(d) === id);
                const ask = pieces.findIndex((d) => d.outset === CASING && d.stencilFunc[0] === GL.NOTEQUAL && d.stencilFunc[1] === id);
                expect(first).toBeGreaterThanOrEqual(0);
                expect(first).toBeLessThan(ask);
            }
        });

        it('name every pixel a fill reaches, as it paints it', () => {
            const fills = pieces.filter((d) => d.outset === FILL);
            expect(fills.length).toBeGreaterThan(0);
            for (const d of fills) {
                expect(d).toMatchObject({cover: 4, ...atLayerDepth, stencilOp: [GL.KEEP, GL.KEEP, GL.REPLACE]});
                expect(d.stencilFunc).toEqual([GL.ALWAYS, ownId(d) | SOFT, 0xff]);
            }
        });

        it('draw each run\'s casings and fills under one id', () => {
            let id = -1;
            for (const d of pieces) {
                if (d.outset === CASING) id = d.stencilFunc[1];
                else if (id >= 0) expect(ownId(d)).toBe(id);
            }
        });
    });

    describe('under a translucent casing', () => {
        const rec = drawn({casingColor: 'rgba(255, 255, 255, 0.3)'}, true, tiered);
        const pieces = rec.draws.filter((d) => d.kind === 'elements');

        it('keep the casing\'s two draws off their own route, and name the pixels as the mark is cleared', () => {
            mapStencilUntouched(rec);
            const casings = pieces.filter((d) => d.outset === CASING);
            for (const d of casings) expect(d).toMatchObject({depthFunc: GL.LESS, depthRange: MARK, stencilOp: [GL.KEEP, GL.ZERO, GL.ZERO]});
            expect(casings.some((d) => d.stencilFunc[0] === GL.NOTEQUAL && d.stencilFunc[2] === ID)).toBe(true);
            const fills = pieces.filter((d) => d.outset === FILL);
            for (const d of fills.filter((x) => x.color)) expect(d).toMatchObject({cover: 0, ...atLayerDepth, stencilFunc: [GL.ALWAYS, 0, 0xff], stencilOp: [GL.KEEP, GL.KEEP, GL.KEEP]});
            const clears = fills.filter((x) => !x.color);
            expect(clears).toHaveLength(fills.length / 2);
            for (const d of clears) {
                expect(d).toMatchObject({cover: 3, depthFunc: GL.ALWAYS, depthMask: true, depthRange: CLEAR, stencilOp: [GL.KEEP, GL.KEEP, GL.REPLACE]});
                expect(d.stencilFunc).toEqual([GL.ALWAYS, ownId(d) | SOFT, 0xff]);
            }
        });
    });

    describe('under a translucent fill', () => {
        const rec = drawn({casingColor: null, opacity: 0.6}, true, tiered);
        const fills = rec.draws.filter((d) => d.kind === 'elements');

        it('keep a fill off the pixels its route has filled whole, and say which those are in a draw of its own', () => {
            mapStencilUntouched(rec);
            const painted = fills.filter((d) => d.color);
            expect(painted.some((d) => d.stencilFunc[0] === GL.NOTEQUAL)).toBe(true);
            for (const d of painted) {
                expect(d.stencilOp).toEqual([GL.KEEP, GL.KEEP, GL.KEEP]);
                expect(d.stencilFunc).toEqual(d.stencilFunc[0] === GL.NOTEQUAL ? [GL.NOTEQUAL, d.stencilFunc[1], 0xff] : [GL.ALWAYS, 0, 0xff]);
                if (d.stencilFunc[0] === GL.NOTEQUAL) expect(d.stencilFunc[1] & SOFT).toBe(0);
            }
            // Only a run with a later run of its route over it says where it is whole.
            const whole = fills.filter((d) => !d.color && d.cover === 1);
            expect(whole.length).toBeGreaterThan(0);
            expect(whole.length).toBeLessThan(fills.filter((d) => !d.color && d.cover === 3 && ownId(d) > 0).length);
            for (const d of whole) {
                expect(d).toMatchObject({depthMask: false, stencilOp: [GL.KEEP, GL.KEEP, GL.REPLACE]});
                expect(d.stencilFunc[0]).toBe(GL.ALWAYS);
                expect(d.stencilFunc[1]).toBeGreaterThan(0);
                expect(d.stencilFunc[1] & SOFT).toBe(0);
            }
            // A route in one tier has no whole fill to say.
            const soft = fills.filter((d) => !d.color && d.cover === 3);
            expect(soft.some((d) => ownId(d) === 0)).toBe(true);
            for (const d of soft) expect(d.stencilFunc).toEqual([GL.ALWAYS, ownId(d) | SOFT, 0xff]);
        });
    });

    describe('under a highlight that keeps edges bright', () => {
        /** One route lifted, the rest dimmed to 0.4 but for the edges in `bright`. */
        const lit = (bright: number[]) => {
            const layer = new LaneLayer({id: 'lanes', graph: tiered, sizes: style, worker: false, casingColor: '#333'});
            const rec = recordingGl();
            layer.onAdd(mapStub, rec.gl);
            layer.setHighlight([...tiered.routes.keys()][0], {dim: 0.4, bright});
            layer.render(rec.gl, args);
            return rec;
        };
        const everyThird = tiered.edges.map((e) => e.id).filter((id) => id % 3 === 0);
        const rec = lit(everyThird);
        const pieces = rec.draws.filter((d) => d.kind === 'elements');
        const holds = (d: Draw) => d.stencilMask === HOLD && d.stencilOp[2] === GL.REPLACE;
        const lets = (d: Draw) => d.stencilMask === HOLD && d.stencilFunc[0] === GL.EQUAL;

        it('hold a bright casing off where a dimmed piece of its route goes in a later tier, in the dimmed casing\'s shape', () => {
            mapStencilUntouched(rec);
            const held = pieces.filter(holds);
            expect(held.length).toBeGreaterThan(0);
            // As a dimmed casing of the same run does: where the mark is free it is taken, and the pixel says so.
            for (const d of held) {
                expect(d).toMatchObject({outset: CASING, cover: 1, color: false, depthFunc: GL.LESS, depthMask: true, depthRange: MARK,
                    stencilFunc: [GL.ALWAYS, HOLD, 0xff], stencilOp: [GL.KEEP, GL.KEEP, GL.REPLACE]});
            }
        });

        it('give every held pixel back, mark and bit, before a fill is drawn', () => {
            const held = pieces.filter(holds), back = pieces.filter(lets);
            expect(back).toHaveLength(held.length);
            for (const d of back) {
                expect(d).toMatchObject({outset: CASING, cover: 1, color: false, depthFunc: GL.ALWAYS, depthMask: true, depthRange: CLEAR,
                    stencilFunc: [GL.EQUAL, HOLD, HOLD], stencilOp: [GL.KEEP, GL.ZERO, GL.ZERO]});
            }
            // Between the two only casings are drawn, and none clears a name where the mark refuses it:
            // the mark there may be the hold, with another route's fill under it.
            let on = false, between = 0;
            for (const d of pieces) {
                if (holds(d)) on = true;
                else if (lets(d)) on = false;
                else if (on) {
                    between++;
                    expect(d).toMatchObject({outset: CASING, color: true, stencilMask: 0xff, stencilOp: [GL.KEEP, GL.KEEP, GL.ZERO]});
                }
            }
            expect(on).toBe(false);
            expect(between).toBeGreaterThan(0);
            // Every other draw writes the whole name or none of it.
            for (const d of pieces) if (!holds(d) && !lets(d)) expect(d.stencilMask).toBe(0xff);
            expect(rec.now.stencilMask).toBe(0xff);
        });

        it('hold nothing when no edge is bright', () => {
            const none = lit([]).draws;
            expect(none.length).toBeGreaterThan(0);
            expect(none.filter((d) => d.stencilMask !== 0xff)).toEqual([]);
        });
    });

    it('are drawn as they come without a buffer of the layer\'s own', () => {
        const rec = drawn({casingColor: '#333'}, false, tiered);
        expect(rec.calls.filter((c) => /stencil/i.test(c.name) || c.name === 'clear')).toEqual([]);
        expect(rec.calls.some((c) => c.name === 'enable' && c.args[0] === GL.STENCIL_TEST)).toBe(false);
        for (const d of rec.draws) expect(d).toMatchObject({...underLayersAbove, cover: 0});
    });

    it('are not named by a fill that shows nothing, which would let a casing through onto the fill under it', () => {
        const ghosts = buildLineGraph(fc.features, {routeProperty: 'route_id', colorProperty: 'route_colour'});
        orderLanes(ghosts);
        const seen = drawn({casingColor: '#333'}, true, ghosts).draws.filter((d) => d.kind === 'elements' && d.outset === FILL);
        for (const meta of ghosts.routes.values()) meta.color = 'transparent';
        const unseen = drawn({casingColor: '#333'}, true, ghosts).draws.filter((d) => d.kind === 'elements' && d.outset === FILL);
        expect(seen.length).toBeGreaterThan(0);
        expect(unseen).toHaveLength(seen.length);
        expect(seen.every(named)).toBe(true);
        expect(unseen.some(named)).toBe(false);
        // Under a translucent casing the marks are still cleared in the fill's shape, with no name left.
        const marks = drawn({casingColor: 'rgba(255, 255, 255, 0.3)'}, true, ghosts).draws.filter((d) => d.kind === 'elements' && d.outset === FILL && !d.color);
        expect(marks.length).toBeGreaterThan(0);
        for (const d of marks) expect(d).toMatchObject({cover: 3, depthFunc: GL.ALWAYS, depthMask: true, stencilOp: [GL.KEEP, GL.KEEP, GL.KEEP]});
    });

    it('ask once for a buffer at a size that cannot be had, not every frame', () => {
        const layer = new LaneLayer({id: 'lanes', graph: tiered, sizes: style, worker: false, casingColor: '#333'});
        const rec = recordingGl(false);
        layer.onAdd(mapStub, rec.gl);
        layer.render(rec.gl, args);
        layer.render(rec.gl, args);
        layer.render(rec.gl, args);
        expect(rec.calls.filter((c) => c.name === 'createFramebuffer')).toHaveLength(1);
    });

    it('are lifted out of their tiers by a highlight, and drawn in one go with no id', () => {
        const layer = new LaneLayer({id: 'lanes', graph: tiered, sizes: style, worker: false, casingColor: '#333'});
        const plain = recordingGl();
        layer.onAdd(mapStub, plain.gl);
        layer.render(plain.gl, args);
        const before = new Set(plain.draws.filter((d) => d.stencilFunc[0] === GL.NOTEQUAL).map((d) => d.stencilFunc[1]));
        // With every route lifted, none is left to be drawn tier by tier.
        const routes = [...tiered.routes.keys()];
        const rec = recordingGl();
        const lifted = new LaneLayer({id: 'lanes', graph: tiered, sizes: style, worker: false, casingColor: '#333'});
        lifted.onAdd(mapStub, rec.gl);
        lifted.setHighlight(routes);
        lifted.render(rec.gl, args);
        expect(before.size).toBeGreaterThan(0);
        expect(rec.draws.filter((d) => d.stencilFunc[0] === GL.NOTEQUAL)).toEqual([]);
        mapStencilUntouched(rec);
    });
});

describe('the ids of routes in more than one tier', () => {
    /** A chain of nodes, route i on edges i and i + 1: each route meets the two beside it. */
    const chain = (n: number) => {
        const nodes = Array.from({length: n + 2}, (_, i) => ({ports: [{edge: Math.max(0, i - 1), end: 'b' as const}, {edge: Math.min(n, i), end: 'a' as const}]}));
        const edges = Array.from({length: n + 1}, (_, i) => ({routes: [`r${i - 1}`, `r${i}`].filter((r) => r !== 'r-1' && r !== `r${n}`)}));
        const mesh = {groups: [] as [number, number][], groupRoutes: [] as string[], groupTiers: [] as number[]};
        for (let i = 0; i < n; i++) for (const tier of [0, 1]) {
            mesh.groups.push([0, 6]);
            mesh.groupRoutes.push(`r${i}`);
            mesh.groupTiers.push(tier);
        }
        return {mesh, graph: {nodes, edges} as unknown as Pick<LineGraph, 'nodes' | 'edges'>};
    };

    it('are given only to routes drawn in two tiers or more', () => {
        const mesh = {groups: [[0, 6], [6, 6], [12, 6], [18, 0]] as [number, number][], groupRoutes: ['a', 'b', 'a', 'b'], groupTiers: [0, 0, 1, 1]};
        expect([...tieredRouteIds(mesh, {nodes: [], edges: []})]).toEqual([['a', 1]]);
    });

    it('are one each while there are enough', () => {
        const {mesh, graph} = chain(63);
        const ids = tieredRouteIds(mesh, graph);
        expect(new Set(ids.values()).size).toBe(63);
        expect(Math.max(...ids.values())).toBe(63);
        expect(Math.min(...ids.values())).toBe(1);
    });

    it('are shared evenly past that by routes that meet no other', () => {
        const mesh = {groups: [] as [number, number][], groupRoutes: [] as string[], groupTiers: [] as number[]};
        for (let i = 0; i < 126; i++) for (const tier of [0, 1]) {
            mesh.groups.push([0, 6]);
            mesh.groupRoutes.push(`r${i}`);
            mesh.groupTiers.push(tier);
        }
        const counts = new Map<number, number>();
        for (const id of tieredRouteIds(mesh, {nodes: [], edges: []}).values()) counts.set(id, (counts.get(id) ?? 0) + 1);
        expect(counts.size).toBe(63);
        expect(Math.max(...counts.values())).toBe(2);
    });

    it('are shared past that, but never by two routes that meet at a node', () => {
        const {mesh, graph} = chain(400);
        const ids = tieredRouteIds(mesh, graph);
        expect(ids.size).toBe(400);
        for (const id of ids.values()) expect(id >= 1 && id <= 63).toBe(true);
        for (let i = 0; i + 1 < 400; i++) expect(ids.get(`r${i}`)).not.toBe(ids.get(`r${i + 1}`));
    });
});
