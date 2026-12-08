/**
 * On the globe MapLibre sizes the sphere so that the map's center has the scale of Mercator at
 * the same zoom, and its shader prelude widens a line by 1 / cos(latitude) of each vertex. The
 * two together keep a width in pixels; its own line layer divides by the first for that reason
 * (`transform.getPixelScale()`), and so must this layer. The projection is shaders, so what is
 * checked here is the scale the layer hands them. In a browser, five lanes 12 px apart at 60 N
 * measured 24 px apart on the globe before this, and 12 px in Mercator.
 */
import {describe, it, expect} from 'vitest';
import {buildLineGraph} from '../src/core/graph';
import {orderLanes} from '../src/core/order';
import {LaneLayer, type LaneRenderArgs} from '../src/render/layer';

const graph = buildLineGraph([{
    type: 'Feature', properties: {route: 'A', color: '#e00'}, geometry: {type: 'LineString', coordinates: [[-1, 60], [1, 60]]},
}]);
orderLanes(graph);

function unitsPerPx(transition: number, centerLat: number | null): number {
    const names = new Map<object, string>();
    let units = NaN;
    const gl = new Proxy({drawingBufferWidth: 100, drawingBufferHeight: 100} as Record<string, unknown>, {
        get: (target, name: string) => {
            if (name in target) return target[name];
            if (name === 'getProgramParameter' || name === 'getShaderParameter') return () => true;
            if (name === 'getAttribLocation') return () => 0;
            if (name === 'getParameter') return () => null;
            if (name === 'getUniformLocation') return (_p: unknown, u: string) => {
                const key = {};
                names.set(key, u);
                return key;
            };
            return (...a: unknown[]) => {
                if (name === 'uniform1f' && names.get(a[0] as object) === 'u_units_per_px') units = a[1] as number;
                return {};
            };
        },
    }) as unknown as WebGL2RenderingContext;
    const map = {
        getTerrain: () => null, getZoom: () => 4, getPixelRatio: () => 1, triggerRepaint: () => {},
        getBounds: () => ({getWest: () => -10, getSouth: () => 50, getEast: () => 10, getNorth: () => 70}),
        unproject: () => ({lng: 0, lat: 0}),
        ...(centerLat === null ? {} : {getCenter: () => ({lng: 0, lat: centerLat})}),
    };
    const args = {
        shaderData: {variantName: 'globe', vertexShaderPrelude: '', define: ''},
        getProjectionData: () => ({
            mainMatrix: new Float64Array(16), fallbackMatrix: new Float64Array(16),
            tileMercatorCoords: [0, 0, 1, 1], clippingPlane: [0, 0, 0, 1],
            projectionTransition: transition, clipAntimeridian: false,
        }),
    } as unknown as LaneRenderArgs;
    const layer = new LaneLayer({id: 'lanes', graph, sizes: () => ({spacing: 12, width: 6, casingWidth: 0}), worker: false});
    layer.onAdd(map, gl);
    layer.render(gl, args);
    return units;
}

describe('the pixel scale handed to the shader', () => {
    const flat = unitsPerPx(0, 60);

    it('in Mercator does not depend on where the map is centered', () => {
        expect(unitsPerPx(0, 0)).toBe(flat);
        expect(unitsPerPx(0, null)).toBe(flat);
    });

    it('on the globe shrinks by the cosine of the center latitude, which the prelude widens back', () => {
        expect(unitsPerPx(1, 60)).toBeCloseTo(flat * 0.5, 9);
        expect(unitsPerPx(1, 0)).toBeCloseTo(flat, 9);
        expect(unitsPerPx(1, -45)).toBeCloseTo(flat * Math.SQRT1_2, 9);
    });

    it('eases between the two as the globe flattens into Mercator', () => {
        // 1 / (1 + (1 / cos(60) - 1) * 0.5), as MapLibre's own pixel scale is eased.
        expect(unitsPerPx(0.5, 60)).toBeCloseTo(flat / 1.5, 9);
    });
});
