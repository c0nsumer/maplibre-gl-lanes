/**
 * Wrong options are refused by name. A page that loads the classic script
 * has no type checker, so a renamed or misspelled option has to fail where
 * it is passed, not as NaN geometry inside the render loop.
 */
import {describe, it, expect} from 'vitest';
import {readFileSync} from 'node:fs';
import {buildLineGraph, filterGraph} from '../src/core/graph';
import {orderLanes} from '../src/core/order';
import {layoutAtZoom} from '../src/core/layout';
import {LaneLayer, type LaneLayerOptions} from '../src/render/layer';

const fc = JSON.parse(readFileSync(new URL('./fixtures/example.src.geojson', import.meta.url), 'utf8'));
const graph = buildLineGraph(fc.features, {routeProperty: 'route_id', colorProperty: 'route_colour'});
orderLanes(graph);
const sizes = () => ({spacing: 8, width: 6, casingWidth: 1});
/** Options as untyped JavaScript would pass them. */
const untyped = (o: object) => o as unknown as LaneLayerOptions;

describe('layer options', () => {
    it('refuses a missing sizes callback when the layer is made', () => {
        expect(() => new LaneLayer(untyped({id: 'lanes', graph, style: sizes}))).toThrow(/`sizes` must be a function/);
        expect(() => new LaneLayer(untyped({id: 'lanes', graph, sizes: {spacing: 8, width: 6, casingWidth: 1}}))).toThrow(/`sizes` must be a function/);
    });

    it('refuses a missing graph', () => {
        expect(() => new LaneLayer(untyped({id: 'lanes', sizes}))).toThrow(/`graph` must be a line graph/);
    });

    it('refuses setSizes without a function', () => {
        const layer = new LaneLayer({id: 'lanes', graph, sizes});
        expect(() => layer.setSizes(untyped({}) as never)).toThrow(/`sizes` must be a function/);
    });

    it('refuses setGraph without a line graph, and keeps the graph it had', () => {
        const layer = new LaneLayer({id: 'lanes', graph, sizes});
        expect(() => layer.setGraph(untyped({}) as never)).toThrow(/`graph` must be a line graph/);
        expect(layer.laneFeatures({zoom: 15, extent: 'full'}).features.length).toBeGreaterThan(0);
    });

    it('refuses numbers that are not numbers, which would reach the shader as NaN', () => {
        expect(() => new LaneLayer({id: 'lanes', graph, sizes, opacity: NaN})).toThrow(/`opacity` must be a finite number/);
        expect(() => new LaneLayer({id: 'lanes', graph, sizes, dashFade: NaN})).toThrow(/`dashFade` must be a finite number/);
        expect(() => new LaneLayer({id: 'lanes', graph, sizes, restDelay: '60' as unknown as number})).toThrow(/`restDelay` must be a finite number/);
        const layer = new LaneLayer({id: 'lanes', graph, sizes});
        expect(() => layer.setOpacity(NaN)).toThrow(/`opacity` must be a finite number/);
        expect(() => layer.setDashFade(undefined as unknown as number)).toThrow(/`dashFade` must be a finite number/);
        // Out of range is still clamped, not refused.
        layer.setOpacity(7);
        layer.setDashFade(-5);
    });

    it('names the field when the sizes are not drawable', () => {
        const oldName = (() => ({spacing: 8, width: 6, casing: 1})) as never;
        expect(() => layoutAtZoom(graph, 15, oldName)).toThrow(/casingWidth.*got.*"casingWidth":"undefined"/);
        expect(() => layoutAtZoom(graph, 15, () => ({spacing: 0, width: 6, casingWidth: 1}))).toThrow(/spacing and width above 0/);
        expect(() => layoutAtZoom(graph, 15, () => ({spacing: 8, width: NaN, casingWidth: 1}))).toThrow(/"width":"NaN"/);
        expect(() => layoutAtZoom(graph, 15, (() => undefined) as never)).toThrow(/got undefined/);
    });

    it('accepts a casing width of 0', () => {
        expect(layoutAtZoom(graph, 15, () => ({spacing: 8, width: 6, casingWidth: 0})).paths.length).toBeGreaterThan(0);
    });
});

describe('graph options', () => {
    it('refuses a snapDegrees that cannot match vertices, where 0 would leave an empty graph', () => {
        for (const snapDegrees of [0, -1e-7, NaN, Infinity]) {
            expect(() => buildLineGraph(fc.features, {routeProperty: 'route_id', snapDegrees})).toThrow(/snapDegrees must be a positive number/);
        }
        expect(buildLineGraph(fc.features, {routeProperty: 'route_id', snapDegrees: 1e-6}).edges.length).toBeGreaterThan(0);
    });
});

describe('the tile a layer anchors its mesh in', () => {
    const line = (route: string, coordinates: [number, number][]) => ({
        type: 'Feature' as const, properties: {route}, geometry: {type: 'LineString' as const, coordinates},
    });
    const tileOf = (g: ReturnType<typeof buildLineGraph>) => (new LaneLayer({id: 'lanes', graph: g, sizes}) as unknown as {tile: {z: number}}).tile;

    it('is sized to the routes left by filterGraph, not to the ones it hid', () => {
        const local = line('local', [[0.1, 0.1], [0.102, 0.102]]);
        const full = buildLineGraph([line('far', [[-5, 0.1], [5, 0.1]]), local]);
        const alone = tileOf(buildLineGraph([local]));
        expect(tileOf(full).z).toBeLessThan(alone.z);
        expect(tileOf(filterGraph(full, (r) => r === 'local'))).toEqual(alone);
    });

    it('is the whole world for a graph with every route hidden', () => {
        const full = buildLineGraph([line('far', [[-5, 0.1], [5, 0.1]])]);
        expect(tileOf(filterGraph(full, () => false))).toEqual({z: 0, x: 0, y: 0});
    });
});
