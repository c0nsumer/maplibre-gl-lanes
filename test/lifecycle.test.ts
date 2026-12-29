/**
 * MapLibre calls `onRemove` from `map.removeLayer` only. `map.setStyle` and `map.remove` drop
 * the style without it, so a layer added again afterwards gets a second `onAdd` with everything
 * from the first still in hand. What is checked here is what the layer asks of the context and
 * the map across that: that it draws from the buffers it fills, and leaves nothing behind.
 */
import {describe, it, expect, vi} from 'vitest';
import {buildLineGraph} from '../src/core/graph';
import {orderLanes} from '../src/core/order';
import {LaneLayer, type LaneRenderArgs} from '../src/render/layer';
import type {Feature} from 'geojson';

const line = (route: string, coordinates: [number, number][]): Feature => ({
    type: 'Feature', properties: {route, color: '#e00'}, geometry: {type: 'LineString', coordinates},
});
const graph = buildLineGraph([line('A', [[0, 0], [0.01, 0]]), line('B', [[0, 0], [0.01, 0], [0.01, 0.01]])]);
orderLanes(graph);

const args = {
    shaderData: {variantName: 'mercator', vertexShaderPrelude: '', define: ''},
    getProjectionData: () => ({
        mainMatrix: new Float64Array(16), fallbackMatrix: new Float64Array(16),
        tileMercatorCoords: [0, 0, 1, 1], clippingPlane: [0, 0, 0, 1],
        projectionTransition: 0, clipAntimeridian: false,
    }),
} as unknown as LaneRenderArgs;

const ARRAY_BUFFER = 0x8892, FRAMEBUFFER_COMPLETE = 0x8cd5;

/** Tracks what is alive, which buffers each vertex array reads, and which were filled or drawn. */
function trackingGl() {
    const live = {buffers: new Set<object>(), vaos: new Set<object>(), programs: new Set<object>(), framebuffers: new Set<object>(), shaders: new Set<object>()};
    const reads = new Map<object, Set<object>>();
    const filled = new Set<object>();
    const drawn = new Set<object>();
    let vao: object | null = null;
    let arrayBuffer: object | null = null;
    const make = (set: Set<object>) => () => {
        const o = {};
        set.add(o);
        return o;
    };
    const fixed: Record<string, unknown> = {
        ARRAY_BUFFER, FRAMEBUFFER_COMPLETE, drawingBufferWidth: 100, drawingBufferHeight: 100,
        canvas: {addEventListener() {}, removeEventListener() {}},
        createBuffer: make(live.buffers), deleteBuffer: (b: object) => live.buffers.delete(b),
        createVertexArray: make(live.vaos), deleteVertexArray: (v: object) => live.vaos.delete(v),
        createProgram: make(live.programs), deleteProgram: (p: object) => live.programs.delete(p),
        createShader: make(live.shaders), deleteShader: (s: object) => live.shaders.delete(s),
        createFramebuffer: make(live.framebuffers), deleteFramebuffer: (f: object) => live.framebuffers.delete(f),
        bindVertexArray: (v: object | null) => {
            vao = v;
        },
        bindBuffer: (target: number, b: object | null) => {
            if (target === ARRAY_BUFFER) arrayBuffer = b;
        },
        bufferData: (target: number) => {
            if (target === ARRAY_BUFFER && arrayBuffer) filled.add(arrayBuffer);
        },
        vertexAttribPointer: () => {
            if (!vao || !arrayBuffer) return;
            if (!reads.has(vao)) reads.set(vao, new Set());
            reads.get(vao)!.add(arrayBuffer);
        },
        drawElements: () => {
            if (vao) drawn.add(vao);
        },
        getProgramParameter: () => true, getShaderParameter: () => true,
        getAttribLocation: () => 0, getParameter: () => null,
        checkFramebufferStatus: () => FRAMEBUFFER_COMPLETE,
    };
    const gl = new Proxy(fixed, {
        get: (target, name: string) => (name in target ? target[name] : () => ({})),
    }) as unknown as WebGL2RenderingContext;
    return {gl, live, reads, filled, drawn};
}

function mapStub(north = 1) {
    const listeners: string[] = [];
    return {
        listeners,
        getTerrain: () => null, getZoom: () => 15, getPixelRatio: () => 1, triggerRepaint: () => {},
        getBounds: () => ({getWest: () => -1, getSouth: () => -1, getEast: () => 1, getNorth: () => north}),
        unproject: () => ({lng: 0, lat: 0}),
        on: (type: string) => {
            listeners.push(type);
        },
        off: (type: string) => {
            const i = listeners.indexOf(type);
            if (i >= 0) listeners.splice(i, 1);
        },
    };
}

// A translucent casing, so the layer also holds the offscreen target it shares per context.
const make = () => new LaneLayer({
    id: 'lanes', graph, sizes: () => ({spacing: 8, width: 6, casingWidth: 1}),
    worker: false, restBuild: true, casingColor: 'rgba(0, 0, 0, 0.5)',
});

describe('a layer added again without having been removed', () => {
    it('draws from the buffers it fills', () => {
        const layer = make();
        const t = trackingGl();
        const map = mapStub();
        layer.onAdd(map, t.gl);
        layer.render(t.gl, args);
        t.filled.clear();
        t.drawn.clear();
        layer.onAdd(map, t.gl);
        layer.render(t.gl, args);
        const lanes = [...t.drawn].filter((v) => t.reads.has(v));
        expect(lanes.length).toBeGreaterThan(0);
        for (const v of lanes) {
            for (const b of t.reads.get(v)!) expect(t.live.buffers.has(b)).toBe(true);
            expect([...t.reads.get(v)!].some((b) => t.filled.has(b))).toBe(true);
        }
    });

    it('listens to the map once, and leaves nothing on the context once removed', () => {
        const layer = make();
        const t = trackingGl();
        const map = mapStub();
        layer.onAdd(map, t.gl);
        layer.render(t.gl, args);
        layer.onAdd(map, t.gl);
        layer.render(t.gl, args);
        expect(map.listeners.sort()).toEqual(['moveend', 'zoom']);
        layer.onRemove(map, t.gl);
        expect(map.listeners).toEqual([]);
        for (const set of Object.values(t.live)) expect(set.size).toBe(0);
    });

    it('moves to another map, and lets go of the first', () => {
        const layer = make();
        const first = trackingGl(), second = trackingGl();
        const mapA = mapStub(), mapB = mapStub();
        layer.onAdd(mapA, first.gl);
        layer.render(first.gl, args);
        layer.onAdd(mapB, second.gl);
        layer.render(second.gl, args);
        expect(mapA.listeners).toEqual([]);
        for (const set of Object.values(first.live)) expect(set.size).toBe(0);
        expect(second.drawn.size).toBeGreaterThan(0);
    });
});

describe('a view that reaches a pole, as a globe can', () => {
    it('still draws with no cull margin, where the view is infinitely tall in Mercator', () => {
        const layer = new LaneLayer({id: 'lanes', graph, sizes: () => ({spacing: 8, width: 6, casingWidth: 1}), worker: false, cullMargin: 0});
        const t = trackingGl();
        layer.onAdd(mapStub(90), t.gl);
        layer.render(t.gl, args);
        expect(t.drawn.size).toBeGreaterThan(0);
    });
});

describe('the depth MapLibre gives the layer', () => {
    it('is read again when terrain goes, which changes it with the layer still in its place', () => {
        const layer = new LaneLayer({id: 'lanes', graph, sizes: () => ({spacing: 8, width: 6, casingWidth: 1}), worker: false});
        const t = trackingGl();
        const ranges: number[] = [];
        // With terrain MapLibre draws every layer in order with the depth test off, and the range
        // is what the last 3D pass left: from 0. Without, it is this layer's own depth.
        let terrain: object | null = {};
        const gl = new Proxy(t.gl, {
            get: (target, name: string) => {
                if (name === 'getParameter') return () => (terrain ? new Float32Array([0, 1]) : new Float32Array([0.75, 0.75]));
                if (name === 'depthRange') return (near: number) => {
                    ranges.push(near);
                };
                return (target as unknown as Record<string, unknown>)[name];
            },
        });
        const map = {...mapStub(), getTerrain: () => terrain, getLayersOrder: () => ['bg', 'lanes']};
        layer.onAdd(map, gl);
        layer.render(gl, args);
        expect(ranges[ranges.length - 1]).toBe(0);
        terrain = null;
        layer.render(gl, args);
        // Left at 0, the lanes would pass the depth test over every opaque layer above them.
        expect(ranges[ranges.length - 1]).toBe(0.75);
    });
});

describe('direction arrows', () => {
    it('asks about each edge once, again when told to or given a graph, and leaves nothing behind', () => {
        let asked = 0;
        const arrowsFor = () => {
            asked++;
            return {direction: 1 as const};
        };
        const layer = new LaneLayer({id: 'lanes', graph, sizes: () => ({spacing: 8, width: 6, casingWidth: 1}), worker: false, arrows: {}, arrowsFor});
        expect(layer.getArrows()).toEqual([]);
        const t = trackingGl();
        const map = mapStub();
        layer.onAdd(map, t.gl);
        layer.render(t.gl, args);
        const edges = graph.edges.length;
        expect(asked).toBe(edges);
        expect(layer.getArrows().length).toBeGreaterThan(0);
        expect(layer.getArrows().every((a) => a.route === null && graph.edges[a.edge] !== undefined)).toBe(true);
        layer.render(t.gl, args);
        expect(asked).toBe(edges);
        layer.setArrowsFor(arrowsFor);
        layer.render(t.gl, args);
        expect(asked).toBe(2 * edges);
        // The same graph, as after ordering it again in place: its middle lanes may have moved.
        layer.setGraph(graph);
        layer.render(t.gl, args);
        expect(asked).toBe(3 * edges);
        // A function that throws is reported, and the frame is finished without arrows.
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        layer.setArrowsFor(() => {
            throw new Error('boom');
        });
        expect(() => layer.render(t.gl, args)).not.toThrow();
        expect(error).toHaveBeenCalledTimes(1);
        expect(layer.getArrows()).toEqual([]);
        // So is a `size` function that throws: once, however many frames follow.
        layer.setArrowsFor(() => ({direction: 1}));
        layer.setArrows({size: () => {
            throw new Error('boom');
        }});
        expect(() => layer.render(t.gl, args)).not.toThrow();
        layer.render(t.gl, args);
        expect(error).toHaveBeenCalledTimes(2);
        expect(layer.getArrows()).toEqual([]);
        layer.setArrows({});
        layer.render(t.gl, args);
        expect(layer.getArrows().length).toBeGreaterThan(0);
        error.mockRestore();
        // A new graph and a function for it: the function is never asked about the old
        // graph's edges, whose lanes are on screen until the new ones are built.
        const next = buildLineGraph([line('C', [[0, 0], [0.01, 0.002]])]);
        orderLanes(next);
        const seen = new Set<unknown>();
        layer.setGraph(next);
        layer.setArrowsFor((edge) => {
            seen.add(edge);
            return {direction: 1};
        });
        expect(layer.getArrows()).toEqual([]);
        expect(seen.size).toBe(0);
        layer.render(t.gl, args);
        expect([...seen].every((edge) => next.edges.includes(edge as (typeof next.edges)[number]))).toBe(true);
        expect(seen.size).toBe(next.edges.length);
        layer.setGraph(graph);
        layer.setArrowsFor(arrowsFor);
        layer.render(t.gl, args);
        layer.setArrows(null);
        expect(layer.getArrows()).toEqual([]);
        layer.setArrows({});
        // After a lost context MapLibre sets the style again, and the map adds the layer to
        // it with no `onRemove` between: the arrows draw from programs and buffers of the
        // new context, and nothing of the old one is left.
        const restored = trackingGl();
        layer.onAdd(map, restored.gl);
        layer.render(restored.gl, args);
        for (const set of Object.values(t.live)) expect(set.size).toBe(0);
        expect(layer.getArrows().length).toBeGreaterThan(0);
        const programs = restored.live.programs.size;
        layer.setArrows(null);
        layer.onRemove(map, restored.gl);
        layer.onAdd(map, restored.gl);
        layer.render(restored.gl, args);
        // With arrows off there is one program fewer: the one that drew them.
        expect(restored.live.programs.size).toBe(programs - 1);
        layer.setArrows({});
        layer.setArrowsFor(null);
        expect(layer.getArrows()).toEqual([]);
        layer.onRemove(map, restored.gl);
        for (const set of Object.values(restored.live)) expect(set.size).toBe(0);
    });
});
