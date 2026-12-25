/**
 * The fragment shader is compiled several ways, and each draw binds the one it needs: a solid
 * lane must not run a program that holds the dash pattern, and a look with open gaps must
 * run the one that reads the ends from its vertices. A uniform belongs to the program it was
 * set on, so what is checked as well is that every uniform follows the draws from one
 * program to the next.
 */
import {describe, it, expect} from 'vitest';
import {LaneLayer, type LaneRenderArgs} from '../src/render/layer';
import {buildLineGraph} from '../src/core/graph';
import {orderLanes} from '../src/core/order';

const line = (id: string, y: number) => ({
    type: 'Feature', properties: {route_id: id},
    geometry: {type: 'LineString', coordinates: [[0, y], [0.002, y], [0.004, y + 0.001]]},
});
const graph = buildLineGraph([line('solid', 0), line('open', 0.01), line('two', 0.02), line('dots', 0.03)] as never, {
    routeProperty: 'route_id',
    routes: {
        open: {dash: [2, 1], dashCap: 'square'},
        two: {dash: [2, 1], dashColor: '#ffffff'},
        dots: {dash: [0, 2], dashCap: 'round'},
    },
});
orderLanes(graph);

interface Draw {defines: string[]; dash: [number, number]; cover: number; first: number; stale: string[]}

function recordingGl() {
    const sources = new Map<object, string>();
    const fragment = new Map<object, string>();
    const locations = new Map<object, {program: object; name: string}>();
    /** Each uniform as last set on each program, and as last set at all. */
    const on = new Map<object, Map<string, string>>();
    const last = new Map<string, string>();
    const draws: Draw[] = [];
    let current: object | null = null;
    const set = (loc: object, value: unknown[]) => {
        const l = locations.get(loc);
        if (!l) return;
        const text = JSON.stringify(value.map((v) => (typeof v === 'number' ? v : Array.from(v as ArrayLike<number>))));
        // A uniform reaches the program that is bound, whichever program its location is of.
        expect(l.program).toBe(current);
        on.get(l.program)!.set(l.name, text);
        last.set(l.name, text);
    };
    const gl = new Proxy({FRAGMENT_SHADER: 2, VERTEX_SHADER: 1} as Record<string, unknown>, {
        get: (target, name: string) => {
            if (name in target) return target[name];
            if (name === 'getProgramParameter' || name === 'getShaderParameter') return () => true;
            // A complete framebuffer, so a translucent look gets its buffer and its marks.
            if (name === 'FRAMEBUFFER_COMPLETE') return 1;
            if (name === 'checkFramebufferStatus') return () => 1;
            if (name === 'getAttribLocation') return () => 0;
            if (name === 'createShader') return (type: number) => ({type});
            if (name === 'shaderSource') return (shader: object, src: string) => sources.set(shader, src);
            if (name === 'createProgram') return () => {
                const p = {};
                on.set(p, new Map());
                return p;
            };
            if (name === 'attachShader') return (p: object, shader: {type: number}) => {
                if (shader.type === 2) fragment.set(p, sources.get(shader)!);
            };
            if (name === 'getUniformLocation') return (program: object, u: string) => {
                const key = {};
                locations.set(key, {program, name: u});
                return key;
            };
            if (name === 'useProgram') return (p: object) => {
                current = p;
            };
            if (/^uniform(1f|2f|4f|4fv)$/.test(name)) return (loc: object, ...v: unknown[]) => set(loc, v);
            if (name === 'uniformMatrix4fv') return (loc: object, _t: boolean, m: unknown) => set(loc, [m]);
            if (name === 'drawElements') return (_m: number, _c: number, _t: number, offset: number) => {
                if (!current || !fragment.has(current)) return;
                const mine = on.get(current)!;
                draws.push({
                    defines: [...fragment.get(current)!.matchAll(/^#define (\w+)$/gm)].map((m) => m[1]),
                    dash: JSON.parse(mine.get('u_dash') ?? '[0,0]'),
                    cover: JSON.parse(mine.get('u_cover') ?? '[0]')[0],
                    first: offset / 4,
                    stale: [...last].filter(([u, v]) => mine.get(u) !== v).map(([u]) => u),
                });
            };
            return () => ({});
        },
    }) as unknown as WebGL2RenderingContext;
    return {gl, draws, programs: on};
}

const args = {
    shaderData: {variantName: 'mercator', vertexShaderPrelude: '', define: ''},
    getProjectionData: () => ({
        mainMatrix: new Float64Array(16), fallbackMatrix: new Float64Array(16),
        tileMercatorCoords: [0, 0, 1, 1], clippingPlane: [0, 0, 0, 1],
        projectionTransition: 0, clipAntimeridian: false,
    }),
} as unknown as LaneRenderArgs;

const view = {zoom: 16};
const mapStub = {
    getTerrain: () => null, getZoom: () => view.zoom, getPixelRatio: () => 1, triggerRepaint: () => {},
    getBounds: () => ({getWest: () => -180, getSouth: () => -85, getEast: () => 180, getNorth: () => 85}),
    unproject: () => ({lng: 0, lat: 0}),
};

function render(options: Record<string, unknown> = {}) {
    const layer = new LaneLayer({id: 'lanes', graph, sizes: () => ({spacing: 9, width: 6, casingWidth: 1}), worker: false, ...options});
    const rec = recordingGl();
    layer.onAdd(mapStub, rec.gl);
    layer.render(rec.gl, args);
    return {layer, ...rec};
}

describe('the shader variants', () => {
    it('draw a pattern only with a program that holds one, and none where there is none', () => {
        const {draws} = render();
        expect(draws.length).toBeGreaterThan(6);
        for (const d of draws) {
            // A pattern is set: the program cuts one. None is set: it holds none, unless the
            // look has its ends in its vertices, which only one program reads.
            if (d.dash[1] > 0) expect(d.defines).toContain('DASH');
            else if (!d.defines.includes('ENDS')) expect(d.defines).toEqual([]);
        }
        // All four are there: solid lanes and dots with no pattern, the two-color dash with
        // one, and the dash with open gaps with its ends.
        const kinds = new Set(draws.map((d) => d.defines.join('+')));
        expect(kinds).toEqual(new Set(['', 'DASH', 'DASH+ENDS']));
        // A dash with open gaps is cased and filled by the one program, pattern set each time.
        const open = draws.filter((d) => d.defines.includes('ENDS'));
        expect(open.length).toBeGreaterThanOrEqual(2);
        expect(open.every((d) => d.dash[0] === 12 && d.dash[1] === 6)).toBe(true);
        // Outside a fade no program holds the last build's pattern.
        expect(draws.some((d) => d.defines.includes('FADE'))).toBe(false);
    });

    it('carry every uniform over to the program a draw binds', () => {
        const {draws} = render();
        expect(draws.every((d) => d.stale.length === 0)).toBe(true);
        // Under a translucent look and a highlight too, where the passes set far more.
        const lit = render({casingColor: 'rgba(0,0,0,0.4)', opacity: 0.6});
        lit.layer.setHighlight(['open', 'solid']);
        lit.draws.length = 0;
        lit.layer.render(lit.gl, args);
        expect(lit.draws.length).toBeGreaterThan(6);
        expect(lit.draws.every((d) => d.stale.length === 0)).toBe(true);
        // The translucent passes ran: the look's own buffer, with full and partial cover.
        expect(new Set(lit.draws.map((d) => d.cover)).size).toBeGreaterThanOrEqual(3);
        // The highlight of a look with open gaps is solid, and still needs its ends.
        expect(lit.draws.some((d) => d.defines.includes('ENDS') && d.dash[1] === 0)).toBe(true);
    });

    it('draw the last build\'s pattern only mid-fade, with every uniform carried over', () => {
        const {layer, gl, draws, programs} = render({dashFade: 300});
        expect(programs.size).toBe(3);
        view.zoom = 17;
        try {
            draws.length = 0;
            layer.render(gl, args);
            const patterned = draws.filter((d) => d.dash[1] > 0);
            expect(patterned.length).toBeGreaterThanOrEqual(3);
            expect(patterned.every((d) => d.defines.includes('FADE'))).toBe(true);
            expect(new Set(patterned.map((d) => d.defines.join('+')))).toEqual(new Set(['DASH+FADE', 'DASH+ENDS+FADE']));
            // A solid lane fades nothing, and keeps the program with no pattern.
            expect(draws.some((d) => d.defines.length === 0)).toBe(true);
            expect(draws.every((d) => d.stale.length === 0)).toBe(true);
        } finally {
            view.zoom = 16;
        }
    });

    it('build each program once, and only those a frame needs', () => {
        const all = render();
        all.layer.render(all.gl, args);
        expect(all.programs.size).toBe(3);
        const solid = new LaneLayer({
            id: 'lanes', worker: false, sizes: () => ({spacing: 9, width: 6, casingWidth: 1}),
            graph: (() => {
                const g = buildLineGraph([line('a', 0), line('b', 0.01)] as never, {routeProperty: 'route_id'});
                orderLanes(g);
                return g;
            })(),
        });
        const rec = recordingGl();
        solid.onAdd(mapStub, rec.gl);
        solid.render(rec.gl, args);
        expect(rec.programs.size).toBe(1);
        expect(rec.draws.every((d) => d.defines.length === 0)).toBe(true);
    });
});
