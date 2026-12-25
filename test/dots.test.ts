/**
 * A dotted look, `dash: [0, gap]`, is drawn from one quad per dot. A dot
 * worked out in the fragment shader from the distance along the ribbon and
 * across it is only a disc where the ribbon is straight; at a bend it came
 * out as a wedge or half a disc. What is checked here is the geometry the
 * tessellator hands over, and that the layer draws it with no pattern set.
 */
import {describe, it, expect} from 'vitest';
import {tessellate, TessellateCache, FLOATS_PER_VERTEX, decodeEnd, END_JOIN, END_STOP_GAP, END_STOP_KEEP, END_STOP_DROP, type Mesh} from '../src/render/tessellate';
import {LaneLayer, type LaneRenderArgs} from '../src/render/layer';
import {buildLineGraph} from '../src/core/graph';
import {orderLanes} from '../src/core/order';
import type {LaneLook, LanePath} from '../src/core/layout';

const dotted: LaneLook = {color: '#808080', dash: [0, 2], dashCap: 'round'};
const opts = {scale: 1, origin: [0, 0] as [number, number], width: 5};

function path(coords: number[], startDistance: number, look = dotted): LanePath {
    return {route: 'r', look, coords, anchors: coords.slice(), kind: 'lane', travel: 0, startDistance, edge: 0};
}

/** Centers of the dot quads of group `gi`, from the mesh alone: anchor plus delta of each quad's first vertex. */
function dotCenters(mesh: Mesh, gi = 0): [number, number][] {
    const [first, count] = mesh.groupDots[gi];
    const out: [number, number][] = [];
    for (let k = first; k < first + count; k += 6) {
        const o = mesh.indices[k] * FLOATS_PER_VERTEX;
        out.push([mesh.vertices[o] + mesh.vertices[o + 2], mesh.vertices[o + 1] + mesh.vertices[o + 3]]);
    }
    return out;
}

describe('dots as geometry', () => {
    it('puts a dot every gap lane widths, half a period in, as the shader did', () => {
        const mesh = tessellate([path([0, 0, 100, 0], 0)], opts);
        // Period 2 x 5 px: centers at 5, 15, ... 95.
        expect(dotCenters(mesh).map(([x]) => x)).toEqual([5, 15, 25, 35, 45, 55, 65, 75, 85, 95]);
        expect(mesh.groupDots[0][1]).toBe(10 * 6);
        // The ribbon is still there, for a color between the dots and for the highlight.
        expect(mesh.groups[0][1]).toBeGreaterThan(0);
        expect(mesh.groupDots[0][0]).toBe(mesh.groups[0][0] + mesh.groups[0][1]);
    });

    it('makes each dot a square of normals, so the shader reads the distance from its center', () => {
        const mesh = tessellate([path([0, 0, 100, 0], 0)], opts);
        const [first] = mesh.groupDots[0];
        const corners = new Set<string>();
        for (let k = first; k < first + 6; k++) {
            const o = mesh.indices[k] * FLOATS_PER_VERTEX;
            // Extrude and normal agree, one unit along each axis.
            expect([mesh.vertices[o + 4], mesh.vertices[o + 5]]).toEqual([mesh.vertices[o + 6], mesh.vertices[o + 7]]);
            corners.add(`${mesh.vertices[o + 4]},${mesh.vertices[o + 5]}`);
        }
        expect([...corners].sort()).toEqual(['-1,-1', '-1,1', '1,-1', '1,1']);
    });

    it('keeps round a bend, where each dot sits on the path itself', () => {
        // A hairpin tighter than a dot is wide.
        const bend = [0, 0, 50, 0, 52, 2, 50, 4, 0, 4];
        const centers = dotCenters(tessellate([path(bend, 0)], opts));
        expect(centers.length).toBeGreaterThanOrEqual(10);
        for (const [x, y] of centers) {
            const onPath = (Math.abs(y) < 1e-4 && x <= 50) || (Math.abs(y - 4) < 1e-4 && x <= 50) || (x >= 50 && x <= 52.01);
            expect(onPath).toBe(true);
        }
    });

    it('hands the rhythm from one piece of a route to the next, and along a piece traveled backward', () => {
        // 0 to 37 px, then 37 to 100: one dot each 10 px straight through the joint.
        const mesh = tessellate([path([0, 0, 37, 0], 0), path([37, 0, 100, 0], 37)], opts);
        expect(dotCenters(mesh).map(([x]) => x).sort((a, b) => a - b)).toEqual([5, 15, 25, 35, 45, 55, 65, 75, 85, 95]);
        // The same second piece drawn from its far end: the route runs 37 to 100 from x = 100 back to x = 37.
        const back = tessellate([path([0, 0, 37, 0], 0), path([100, 0, 37, 0], -100)], opts);
        expect(dotCenters(back).map(([x]) => Math.round(x * 1e6) / 1e6).sort((a, b) => a - b)).toEqual([5, 15, 25, 35, 45, 55, 65, 75, 85, 95]);
    });

    it('draws a dot on a joint once', () => {
        const mesh = tessellate([path([0, 0, 35, 0], 0), path([35, 0, 70, 0], 35)], opts);
        expect(dotCenters(mesh).map(([x]) => x).sort((a, b) => a - b)).toEqual([5, 15, 25, 35, 45, 55, 65]);
    });

    it('has none for a dash, or when it is not told the lane width', () => {
        expect(tessellate([path([0, 0, 100, 0], 0, {color: '#808080', dash: [2, 2]})], opts).groupDots).toEqual([[expect.any(Number), 0]]);
        expect(tessellate([path([0, 0, 100, 0], 0)], {scale: 1, origin: [0, 0]}).groupDots).toEqual([[expect.any(Number), 0]]);
    });
});

describe('the ends of a dashed path', () => {
    // 5 px wide: dashes of 10 px every 20, and none drawn under 2.5 px.
    const dashedLook: LaneLook = {color: '#808080', dash: [2, 2]};
    /** How far back from an end the ribbon carries a code on a lane this narrow. */
    const BACK = 24;
    interface Coded {x: number; y: number; nx: number; ny: number; ex: number; ey: number; s: number; kind: number; inward: number | null; outward: number | null; start: number; cap: boolean; from: number; across: number}
    /** The vertices that carry a code where a normal would be: ny beyond any unit normal. */
    function codedVertices(mesh: Mesh): Coded[] {
        const out = [];
        for (let i = 0; i < mesh.vertexCount; i++) {
            const o = i * FLOATS_PER_VERTEX;
            const v = mesh.vertices;
            const end = decodeEnd(v[o + 6], v[o + 7]);
            if (end) out.push({x: v[o] + v[o + 2], y: v[o + 1] + v[o + 3], nx: v[o + 6], ny: v[o + 7], ex: v[o + 4], ey: v[o + 5], s: v[o + 8], ...end});
        }
        return out;
    }
    /** The kind and the limits the vertices of the end at x carry, which must all agree. */
    function endAt(coded: Coded[], x: number, s: number): {kind: number; inward: number | null; outward: number | null} {
        const at = coded.filter((v) => v.cap && v.x === x && v.s === s);
        expect(at.length).toBeGreaterThan(0);
        const all = coded.filter((v) => v.s === s && Math.sign(v.ny) === Math.sign(at[0].ny));
        expect(new Set(all.map((v) => `${v.kind}:${v.inward}:${v.outward}`)).size).toBe(1);
        return {kind: at[0].kind, inward: at[0].inward, outward: at[0].outward};
    }
    const meshXs = (m: Mesh) => {
        const set = new Set<number>();
        for (let i = 0; i < m.vertexCount; i++) set.add(Math.round((m.vertices[i * FLOATS_PER_VERTEX] + m.vertices[i * FLOATS_PER_VERTEX + 2]) * 1000) / 1000);
        return [...set].sort((a, b) => a - b);
    };

    it('are a quad past the end and a ribbon that counts back from it, not a fan', () => {
        const mesh = tessellate([path([0, 0, 100, 0], 40, dashedLook)], opts);
        const coded = codedVertices(mesh);
        // The one segment is cut BACK from each end, so a short run counts from each: three
        // quads of ribbon, and a quad a cap.
        expect(mesh.indexCount).toBe(5 * 6);
        expect(meshXs(mesh)).toEqual([0, BACK, 100 - BACK, 100]);
        expect(coded.filter((v) => !v.cap && v.ny < 0).map((v) => `${v.x}:${v.from}`).sort()).toEqual(['0:0', '0:0', '24:24', '24:24']);
        expect(coded.filter((v) => !v.cap && v.ny > 0).map((v) => `${v.x}:${v.from}`).sort()).toEqual(['100:0', '100:0', '76:24', '76:24']);
        const caps = coded.filter((v) => v.cap);
        expect(caps).toHaveLength(8);
        // The far corners are pushed out along the path by the lane's half width, one cap
        // length past the end; the near ones lie on the end.
        const far = caps.filter((v) => v.from === 1);
        expect(far).toHaveLength(4);
        expect(caps.filter((v) => v.from === 0)).toHaveLength(4);
        expect(far.every((v) => Math.abs(v.ex) === 1 && Math.abs(v.ey) === 1)).toBe(true);
        expect(far.filter((v) => v.x === 0).every((v) => v.ex === -1 && v.ny < 0)).toBe(true);
        expect(far.filter((v) => v.x === 100).every((v) => v.ex === 1 && v.ny > 0)).toBe(true);
        // All of them give the end's distance along the route as their own.
        expect(coded.every((v) => v.s === (v.ny < 0 ? 40 : 140))).toBe(true);
        // Nothing carries the pattern on from a piece alone, and both ends fall where a dash
        // starts. Inward, each is held to the last dash before the other end: the gap beyond
        // the dash from 120 has its middle at 135, and the one before the dash from 40 at 35.
        expect(endAt(coded, 0, 40)).toEqual({kind: END_STOP_GAP, inward: 95, outward: null});
        expect(endAt(coded, 100, 140)).toEqual({kind: END_STOP_GAP, inward: 105, outward: null});
        // Across the lane, never a direction: the shader reads the distance from the center.
        expect(coded.every((v) => Math.abs(v.across) === 1)).toBe(true);
    });

    it('count back along the path over whole segments', () => {
        // Vertices 10, 20 and 40 px from the end; the segment from 40 to 20 starts within
        // BACK of the end, so it is the last to count, and its far vertex says 40.
        const line = [0, 0, 200, 0, 260, 0, 280, 0, 290, 0, 300, 0];
        const mesh = tessellate([path(line, 0, dashedLook)], opts);
        const end = codedVertices(mesh).filter((v) => v.x >= 200 && !v.cap && v.ny > 0);
        expect([...new Set(end.map((v) => `${v.x}:${v.from}`))].sort()).toEqual(['260:40', '280:20', '290:10', '300:0']);
        // The same line, vertex for vertex, where its own vertices serve: only the long first
        // segment is cut, in its straight run.
        expect(meshXs(mesh)).toEqual([...meshXs(tessellate([path(line, 0, {color: '#808080'})], opts)), BACK].sort((a, b) => a - b));
    });

    it('cut a long segment clear of the joins at both its vertices', () => {
        // The last vertex before the end lies 23 px back: a cut at BACK would land 1 px
        // from it, inside its join. The cut goes 12 px further.
        const mesh = tessellate([path([0, 0, 200, 80, 277, 80, 300, 80], 0, dashedLook)], opts);
        expect(meshXs(mesh).filter((x) => x > 200)).toEqual([265, 277, 300]);
        // A segment that ends just beyond what a code can count is cut too, far from both
        // its vertices; one that a code can count is left whole.
        expect(meshXs(tessellate([path([0, 0, 0, 80, 227, 80, 277, 80, 300, 80], 0, dashedLook)], opts)).filter((x) => x > 200)).toEqual([227, 265, 277, 300]);
        expect(meshXs(tessellate([path([0, 0, 0, 80, 229, 80, 277, 80, 300, 80], 0, dashedLook)], opts)).filter((x) => x > 200)).toEqual([229, 277, 300]);
    });

    it('carry the code back further on a wide lane, whose caps and casing reach further', () => {
        const mesh = tessellate([path([0, 0, 300, 0], 0, dashedLook)], {...opts, width: 32});
        expect(meshXs(mesh)).toEqual([0, 40, 260, 300]);
    });

    it('tell each segment of a short piece of the end it is nearer', () => {
        const coded = codedVertices(tessellate([path([0, 0, 4, 0, 8, 0, 12, 0], 0, dashedLook)], opts)).filter((v) => !v.cap);
        // The first segment counts from the start, the last from the end, the same either way.
        expect(coded.filter((v) => v.ny < 0).map((v) => v.x).sort((a, b) => a - b).at(-1)).toBeLessThanOrEqual(8);
        expect(coded.filter((v) => v.ny > 0).map((v) => v.x).sort((a, b) => a - b)[0]).toBeGreaterThanOrEqual(4);
        const mirrored = codedVertices(tessellate([path([12, 0, 8, 0, 4, 0, 0, 0], 0, dashedLook)], opts)).filter((v) => !v.cap);
        expect(mirrored.map((v) => v.from).sort()).toEqual(coded.map((v) => v.from).sort());
    });

    it('decide each dash of a short piece once, for both its ends', () => {
        // From 0 to 12 along the route: the dash from 0 to 10 lies inside. Both ends fall
        // outside a dash, and each holds the other to that one dash: the limit lies in the
        // middle of the gap beyond it, 15 px from the start and 17 from the end.
        let coded = codedVertices(tessellate([path([0, 0, 12, 0], 0, dashedLook)], opts));
        expect(endAt(coded, 0, 0)).toEqual({kind: END_STOP_GAP, inward: 15, outward: null});
        expect(endAt(coded, 12, 12)).toEqual({kind: END_STOP_GAP, inward: 17, outward: null});
        // From 8 to 23: 2 px of the dash to 10, which is under half a lane width and so not
        // drawn, and 3 px of the dash from 20, which is.
        coded = codedVertices(tessellate([path([0, 0, 15, 0], 8, dashedLook)], opts));
        expect(endAt(coded, 0, 8)).toEqual({kind: END_STOP_DROP, inward: 27, outward: null});
        expect(endAt(coded, 15, 23)).toEqual({kind: END_STOP_KEEP, inward: 8, outward: null});
        // From 8 to 22: 2 px of each, and nothing to draw. No dash lies wholly inside an
        // end with its middle 16 px outside it.
        coded = codedVertices(tessellate([path([0, 0, 14, 0], 8, dashedLook)], opts));
        expect(endAt(coded, 0, 8)).toEqual({kind: END_STOP_DROP, inward: -16, outward: null});
        expect(endAt(coded, 14, 22)).toEqual({kind: END_STOP_DROP, inward: -16, outward: null});
        // Under 2 px no vertex can be added, and the caps alone must agree: they do.
        coded = codedVertices(tessellate([path([0, 0, 1.5, 0], 9, dashedLook)], opts));
        expect(endAt(coded, 0, 9)).toEqual({kind: END_STOP_DROP, inward: -16, outward: null});
        expect(endAt(coded, 1.5, 10.5)).toEqual({kind: END_STOP_DROP, inward: -16, outward: null});
    });

    it('turn the sign round on a piece the route travels backward', () => {
        const coded = codedVertices(tessellate([path([100, 0, 0, 0], -100, dashedLook)], opts));
        // The piece starts at x 100, where the route's distance is 100 and rises outward.
        expect(coded.filter((v) => v.cap && v.x === 100).every((v) => v.ny > 0 && v.s === 100)).toBe(true);
        expect(coded.filter((v) => v.cap && v.x === 0).every((v) => v.ny < 0 && v.s === 0)).toBe(true);
        // The dash from 0 to 10 and the one from 100: the same rules as traveled forward.
        expect(endAt(coded, 0, 0).kind).toBe(END_STOP_GAP);
        expect(endAt(coded, 100, 100).kind).toBe(END_STOP_GAP);
        const cut = codedVertices(tessellate([path([97, 0, 3, 0], -97, dashedLook)], opts));
        expect(endAt(cut, 3, 3).kind).toBe(END_STOP_KEEP);
        expect(endAt(cut, 97, 97).kind).toBe(END_STOP_GAP);
    });

    it('leave every other vertex a normal no longer than one, so a code is never mistaken', () => {
        // A sharp bend, for its round join, and a gentle one, for its miter, both far from an end.
        const mesh = tessellate([path([0, 0, 200, 0, 200, 200, 100, 100, 300, 120, 500, 120], 0, dashedLook)], opts);
        let longest = 0, plain = 0;
        for (let i = 0; i < mesh.vertexCount; i++) {
            const o = i * FLOATS_PER_VERTEX;
            if (Math.abs(mesh.vertices[o + 7]) > 1.5) continue;
            plain++;
            longest = Math.max(longest, Math.hypot(mesh.vertices[o + 6], mesh.vertices[o + 7]));
        }
        expect(plain).toBeGreaterThan(8);
        expect(longest).toBeLessThanOrEqual(1 + 1e-6);
    });

    it('stay fans on a solid lane, a dotted one, and a dash with a color in its gaps', () => {
        expect(codedVertices(tessellate([path([0, 0, 100, 0], 0, {color: '#808080'})], opts))).toHaveLength(0);
        expect(codedVertices(tessellate([path([0, 0, 100, 0], 0)], opts))).toHaveLength(0);
        // Under the dash color the cap is solid, and round as the casing around it.
        expect(codedVertices(tessellate([path([0, 0, 100, 0], 0, {color: '#808080', dash: [2, 2], dashColor: '#fff'})], opts))).toHaveLength(0);
    });

    it('know an end another piece of the look runs on from, and no other', () => {
        const a = path([0, 0, 105, 0], 0, dashedLook), b = path([105, 0, 200, 10], 105, dashedLook);
        let coded = codedVertices(tessellate([a, b], opts));
        // The joint cuts the dash from 100 to 110. Each piece knows the dashes on both sides:
        // from the first, as far in as the gap before the dash from 0, and as far beyond as
        // the gap after the last dash the second draws, from 180.
        const joint = coded.filter((v) => v.s === 105);
        expect(joint.length).toBeGreaterThan(8);
        expect(joint.every((v) => v.kind === END_JOIN)).toBe(true);
        expect(joint.filter((v) => v.ny > 0).every((v) => v.inward === 110 && v.outward === 90)).toBe(true);
        expect(joint.filter((v) => v.ny < 0).every((v) => v.inward === 90 && v.outward === 110)).toBe(true);
        expect(coded.filter((v) => v.s !== 105).every((v) => v.kind !== END_JOIN)).toBe(true);
        // The same two pieces under two looks: each stops its own pattern at the point.
        const other = path([105, 0, 200, 10], 105, {color: '#808080', dash: [3, 1]});
        expect(codedVertices(tessellate([a, other], opts)).every((v) => v.kind !== END_JOIN)).toBe(true);
        // Where the route's distance does not run on, as where a loop closes on its start,
        // the two patterns do not fit each other, and each stops.
        const loop = path([105, 0, 200, 10], 400, dashedLook);
        expect(codedVertices(tessellate([a, loop], opts)).every((v) => v.kind !== END_JOIN)).toBe(true);
        // A piece that closes on itself has two ends there, not a joint.
        coded = codedVertices(tessellate([path([0, 0, 100, 0, 100, 100, 0, 100, 0, 0], 0, dashedLook)], opts));
        expect(coded.length).toBeGreaterThan(0);
        expect(coded.every((v) => v.kind !== END_JOIN)).toBe(true);
        // Two ends a rounding error apart are one point, wherever a grid line falls between them.
        for (const at of [105, 105.0625, 105.015625, 104.99999]) {
            const near = codedVertices(tessellate([path([0, 0, at, 0], 0, dashedLook), path([at + 1e-7, 1e-7, 200, 10], at, dashedLook)], opts));
            expect(near.filter((v) => Math.abs(v.s - at) < 1e-3).every((v) => v.kind === END_JOIN)).toBe(true);
            expect(near.filter((v) => Math.abs(v.s - at) < 1e-3).length).toBeGreaterThan(8);
        }
        // And a piece with no length joins nothing.
        expect(codedVertices(tessellate([a, path([105, 0, 105, 0], 105, dashedLook)], opts)).every((v) => v.kind !== END_JOIN)).toBe(true);
    });

    it('decide a dash over all the pieces that carry the pattern, not piece by piece', () => {
        // From 0 to 8 and from 8 to 11: the second piece holds 2 px of the dash to 10, too
        // little alone, but the two hold all of it.
        let coded = codedVertices(tessellate([path([0, 0, 8, 0], 0, dashedLook), path([8, 0, 11, 0], 8, dashedLook)], opts));
        expect(coded.filter((v) => v.s === 8 && v.ny > 0).every((v) => v.kind === END_JOIN && v.inward === 13 && v.outward === 7)).toBe(true);
        expect(coded.filter((v) => v.s === 8 && v.ny < 0).every((v) => v.kind === END_JOIN && v.inward === 7 && v.outward === 13)).toBe(true);
        expect(endAt(coded, 11, 11)).toEqual({kind: END_STOP_GAP, inward: 16, outward: null});
        // From 8 to 17 and from 17 to 22: 2 px of a dash at each outer end, drawn by neither,
        // and nothing between.
        coded = codedVertices(tessellate([path([0, 0, 9, 0], 8, dashedLook), path([9, 0, 14, 0], 17, dashedLook)], opts));
        expect(endAt(coded, 0, 8)).toEqual({kind: END_STOP_DROP, inward: -16, outward: null});
        expect(coded.filter((v) => v.s === 17).every((v) => v.kind === END_JOIN && v.inward === -16 && v.outward === -16)).toBe(true);
        expect(endAt(coded, 14, 22)).toEqual({kind: END_STOP_DROP, inward: -16, outward: null});
        // Three pieces, traveled either way, are one chain from 0 to 30.
        coded = codedVertices(tessellate([path([0, 0, 8, 0], 0, dashedLook), path([21, 0, 8, 0], -21, dashedLook), path([21, 0, 30, 0], 21, dashedLook)], opts));
        expect(coded.filter((v) => v.s === 8).every((v) => v.kind === END_JOIN)).toBe(true);
        expect(coded.filter((v) => v.s === 21).every((v) => v.kind === END_JOIN)).toBe(true);
        expect(coded.filter((v) => v.s === 21 && v.ny > 0).every((v) => v.inward === 26 && v.outward === 14)).toBe(true);
        expect(endAt(coded, 0, 0).kind).toBe(END_STOP_GAP);
        expect(endAt(coded, 30, 30).kind).toBe(END_STOP_GAP);
    });

    it('keep every code a whole number of steps and a place clear of the next', () => {
        // What the shader reads back must survive the interpolation: the place never comes
        // within 8 of a step, whatever the piece, joined or not.
        for (const width of [3, 5, 12, 32]) {
            for (const len of [1.5, 7, 30, 95, 180, 400]) {
                const mesh = tessellate([path([0, 0, len * 0.4, 3, len, 0], 13, dashedLook), path([len, 0, len + 30, 5], 13 + Math.hypot(len * 0.4, 3) + Math.hypot(len * 0.6, 3), dashedLook)], {...opts, width});
                for (let i = 0; i < mesh.vertexCount; i++) {
                    const code = Math.abs(mesh.vertices[i * FLOATS_PER_VERTEX + 7]);
                    if (code <= 1.5) continue;
                    const place = code % 128;
                    expect(place).toBeGreaterThanOrEqual(8);
                    expect(place).toBeLessThanOrEqual(104);
                    expect(Math.floor(code / 128)).toBeGreaterThanOrEqual(1);
                    // And across the lane, the place stays within 1 of a multiple of 4.
                    const nx = mesh.vertices[i * FLOATS_PER_VERTEX + 6];
                    expect(Math.abs(nx - Math.round(nx / 4) * 4)).toBeLessThanOrEqual(1);
                }
            }
        }
    });

    it('have no cap where a piece is joined to the next of its connector, and keep the code', () => {
        // One connector cut at a node: its pieces share the `between` they were cut from.
        const between = [1, 2];
        const a = {...path([0, 0, 50, 0], 0, dashedLook), kind: 'connector', between} as LanePath;
        const b = {...path([50, 0, 100, 10], 50, dashedLook), kind: 'connector', between} as LanePath;
        const coded = codedVertices(tessellate([a, b], opts));
        // The two outer ends only: four cap corners each, far from the seam.
        expect(coded.filter((v) => v.cap)).toHaveLength(8);
        expect(coded.filter((v) => v.cap).every((v) => v.x === 0 || v.x === 100)).toBe(true);
        // The seam carries the pattern on, and says so on both sides.
        const seam = coded.filter((v) => v.s === 50);
        expect(seam.length).toBeGreaterThanOrEqual(4);
        expect(seam.every((v) => !v.cap && v.kind === END_JOIN)).toBe(true);
        // A short piece after the seam, with 2 px of the dash from 80: it leaves the dash out,
        // and the piece before the seam knows the last dash drawn is the one from 60.
        const long = {...path([0, 0, 81, 0], 0, dashedLook), kind: 'connector', between} as LanePath;
        const short = {...path([81, 0, 82, 0], 81, dashedLook), kind: 'connector', between} as LanePath;
        const cut = codedVertices(tessellate([long, short], opts));
        expect(endAt(cut, 82, 82).kind).toBe(END_STOP_DROP);
        const before = cut.filter((v) => v.s === 81 && v.ny > 0);
        expect(before.length).toBeGreaterThanOrEqual(4);
        expect(before.every((v) => v.kind === END_JOIN && v.outward === -6)).toBe(true);
    });

    it('keep a limit that lies far inside a joined end apart from nothing to draw', () => {
        // A lane 12 px wide: dashes of 24 px from 0, 48 and 96. The run ends at 101, with 5 px
        // of the last, which is left out. The joint at 100 lies 16 px past the middle of the
        // gap after the dash from 48: a limit of its own, not the mark of an empty run.
        const a = path([0, 0, 100, 0], 0, dashedLook), b = path([100, 0, 101, 0], 100, dashedLook);
        const coded = codedVertices(tessellate([a, b], {...opts, width: 12}));
        const joint = coded.filter((v) => v.s === 100 && v.kind === END_JOIN);
        expect(joint.filter((v) => v.ny > 0).length).toBeGreaterThanOrEqual(4);
        expect(joint.filter((v) => v.ny > 0).every((v) => v.inward === 110 && v.outward === -16)).toBe(true);
        expect(joint.filter((v) => v.ny < 0).every((v) => v.inward === -16 && v.outward === 110)).toBe(true);
    });

    it('give each branch of a fork its own run', () => {
        // The route forks at 100, where a dash starts. One branch ends 2 px on, under half a
        // lane width: it leaves the dash out, though the other branch draws it.
        const trunk = path([0, 0, 100, 0], 0, dashedLook);
        const stub = path([100, 0, 100, 2], 100, dashedLook), on = path([100, 0, 200, 0], 100, dashedLook);
        const coded = codedVertices(tessellate([trunk, stub, on], opts));
        expect(endAt(coded, 100, 102).kind).toBe(END_STOP_DROP);
        expect(endAt(coded, 200, 200).kind).toBe(END_STOP_GAP);
        // The trunk draws as far as the long branch does.
        const fork = coded.filter((v) => v.s === 100 && v.ny > 0);
        expect(fork.length).toBeGreaterThanOrEqual(4);
        expect(fork.every((v) => v.kind === END_JOIN && v.outward === 95)).toBe(true);
        // Two pieces that leave one point the same way carry nothing on from each other.
        expect(codedVertices(tessellate([stub, on], opts)).every((v) => v.kind !== END_JOIN)).toBe(true);
    });

    it('start the pattern of a branch that leaves a fork along another inside its end', () => {
        // A lane comes down the route's distance to the fork at 100. One branch carries the
        // distance on down. The other leaves along it for 20 px and turns away, with the
        // distance running up: its dash from 100 to 110 lies on the first branch's line, over
        // the end of the lane's dash and up to the first branch's dash from 90. So its pattern
        // starts 11 px inside its end, in the gap, and the piece keeps all of its geometry.
        const trunk = path([100, 0, 0, 0], -200, dashedLook);
        const on = path([0, 0, -100, 0], -100, dashedLook);
        const off = path([-100, 80, -20, 0, 0, 0], -(100 + 20 + Math.hypot(80, 80)), dashedLook);
        const stops = (m: Mesh) => codedVertices(m).filter((v) => v.kind !== END_JOIN);
        const mesh = tessellate([trunk, on, off], opts);
        const started = stops(mesh).filter((v) => v.start > 0);
        expect(started.length).toBeGreaterThanOrEqual(4);
        expect(started.every((v) => v.kind === END_STOP_GAP && v.start === 11 && v.s === 100)).toBe(true);
        expect(mesh.indexCount).toBe(tessellate([trunk, on], opts).indexCount + tessellate([off], opts).indexCount);
        // The first branch no longer carries a pattern on from the one that gives way.
        const fork = codedVertices(mesh).filter((v) => v.s === 100 && v.kind === END_JOIN);
        expect(fork.length).toBeGreaterThanOrEqual(8);
        // The order of the pieces does not matter.
        const other = stops(tessellate([off, on, trunk], opts)).filter((v) => v.start > 0);
        expect(other.length).toBe(started.length);
        expect(other.every((v) => v.start === 11)).toBe(true);
        // Branches that both carry the distance on draw their dashes at the same places.
        const up = path([100, 0, 0, 0], 0, dashedLook), straight = path([0, 0, -100, 0], 100, dashedLook);
        const same = path([0, 0, -20, 0, -100, 80], 100, dashedLook);
        expect(stops(tessellate([up, straight, same], opts)).every((v) => v.start === 0)).toBe(true);
        // A hairpin is two pieces at a point, not a fork: nothing gives way.
        const there = path([0, 0, 100, 0], 0, dashedLook), back = path([100, 0, 0, 1], 100, dashedLook);
        expect(stops(tessellate([there, back], opts)).every((v) => v.start === 0)).toBe(true);
        // A branch that leaves across the other is clear of it within its own casing.
        const across = path([0, 100, 0, 0], -200, dashedLook);
        const tee = stops(tessellate([trunk, on, across], opts)).filter((v) => v.start > 0);
        expect(tee.length).toBe(0);
        // A short first piece of the branch, with the start past its middle: the fork end
        // tells all of it, for the far end knows no start and would draw up to the middle.
        const between: [number, number] = [1, 2];
        const cut = (at: number): LanePath[] => [
            {...path([-100, 80, -20, 0, -at, 0], -(100 + 20 + Math.hypot(80, 80)), dashedLook), kind: 'connector', between} as LanePath,
            {...path([-at, 0, 0, 0], -(100 + at), dashedLook), kind: 'connector', between} as LanePath,
        ];
        const short = codedVertices(tessellate([trunk, on, ...cut(16)], opts)).filter((v) => v.start > 0);
        expect(short.every((v) => v.start === 11 && v.s === 100)).toBe(true);
        expect(Math.max(...short.filter((v) => !v.cap).map((v) => -v.x))).toBe(16);
        // A first piece that ends before the start draws nothing, and the next has the rest
        // of the start, with room for a cut dash's casing, though a seam has no code of its own.
        const dead = codedVertices(tessellate([trunk, on, ...cut(10.5)], opts)).filter((v) => v.start > 0);
        expect(dead.filter((v) => v.s === 100).every((v) => v.start === 126 && v.kind === END_STOP_DROP)).toBe(true);
        const next = dead.filter((v) => v.s === 110.5 && v.start < 126);
        expect(next.length).toBeGreaterThanOrEqual(2);
        expect(next.every((v) => v.start === 3 && !v.cap)).toBe(true);
        // The work at a fork does not grow with the length of its pieces.
        const far = 4e6, steps = 20000;
        const long = (start: number) => {
            const c: number[] = [];
            for (let i = 0; i <= steps; i++) c.push(-i * far / steps, 0);
            return path(c, start, dashedLook);
        };
        const longOff: number[] = [];
        for (let i = steps; i >= 1; i--) longOff.push(-20 - i * far / steps, i * far / steps);
        longOff.push(-20, 0, 0, 0);
        // The least of a few runs each, so that a busy machine does not decide.
        const least = (list: LanePath[]) => {
            let best = Infinity;
            for (let i = 0; i < 4; i++) {
                const t = performance.now();
                tessellate(list, opts);
                best = Math.min(best, performance.now() - t);
            }
            return best;
        };
        const branches = [long(-100), path(longOff, -(100 + 20 + Math.hypot(far, far)), dashedLook)];
        expect(least([trunk, ...branches])).toBeLessThan(least(branches) * 3 + 50);
    });

    it('carry a run on through a piece shorter than the ends may differ by', () => {
        // The middle piece is 0.2 px long and starts 0.4 px short of where the first ends:
        // near enough to meet it, though its far end lies before the first piece's. The dash
        // from 120 is drawn by the run as a whole, so the first piece must know it too.
        for (const [from, to] of [[121.6, 121.8], [121.7, 122]]) {
            const a = path([0, 0, 122, 0], 0, dashedLook), b = path([122, 0, 122 + to - from, 0], from, dashedLook);
            const c = path([122 + to - from, 0, 200.2, 0], to, dashedLook);
            for (const list of [[a, b, c], [c, b, a], [b, a, c]]) {
                const coded = codedVertices(tessellate(list, {...opts, width: 10}));
                const joint = coded.filter((v) => v.s === 122 && v.ny > 0 && v.kind === END_JOIN);
                expect(joint.length).toBeGreaterThanOrEqual(4);
                expect(new Set(joint.map((v) => v.outward))).toEqual(new Set([68]));
            }
        }
    });

    it('builds a new mesh from the cache when the casing changes how far back the codes reach', () => {
        const cache = new TessellateCache();
        const a = path([0, 0, 300, 0], 0, dashedLook);
        const wide = {...opts, width: 20};
        for (let i = 0; i < 3; i++) tessellate([a], {...wide, casingWidth: 2, cache});
        const thick = tessellate([a], {...wide, casingWidth: 12, cache});
        expect(Array.from(thick.vertices)).toEqual(Array.from(tessellate([a], {...wide, casingWidth: 12}).vertices));
        expect(meshXs(thick)).not.toEqual(meshXs(tessellate([a], {...wide, casingWidth: 2})));
    });

    it('builds the same mesh from the cache, and a new one when an end stops being joined', () => {
        const cache = new TessellateCache();
        const a = path([0, 0, 100, 0, 150, 40], 0, dashedLook), b = path([150, 40, 300, 40], Math.hypot(50, 40) + 100, dashedLook);
        const plain = tessellate([a, b], opts);
        expect(codedVertices(plain).some((v) => v.kind === END_JOIN)).toBe(true);
        tessellate([a, b], {...opts, cache});
        const second = tessellate([a, b], {...opts, cache});
        const third = tessellate([a, b], {...opts, cache});
        expect(Array.from(second.vertices)).toEqual(Array.from(plain.vertices));
        expect(Array.from(third.vertices)).toEqual(Array.from(plain.vertices));
        // Alone, the same path object ends its pattern where it was joined.
        const alone = tessellate([a], {...opts, cache});
        expect(Array.from(alone.vertices)).toEqual(Array.from(tessellate([a], opts).vertices));
        expect(codedVertices(alone).every((v) => v.kind !== END_JOIN)).toBe(true);
        // On a wider lane the codes reach further back, and the dashes fall elsewhere.
        const wide = tessellate([a], {...opts, width: 32, cache});
        expect(Array.from(wide.vertices)).toEqual(Array.from(tessellate([a], {...opts, width: 32}).vertices));
        // And under a solid look it must not get the codes back.
        (a as {look: LaneLook}).look = {color: '#808080'};
        expect(codedVertices(tessellate([a], {...opts, cache}))).toHaveLength(0);
    });
});

describe('the layer', () => {
    it('draws dots from their quads with no pattern set, casing and fill alike', () => {
        const fc = {type: 'FeatureCollection', features: [{type: 'Feature', properties: {route_id: 'd'}, geometry: {type: 'LineString', coordinates: [[0, 0], [0.002, 0], [0.002, 0.002]]}}]};
        const graph = buildLineGraph(fc.features as never, {routeProperty: 'route_id', routes: {d: {dash: [0, 2], dashCap: 'round'}}});
        orderLanes(graph);
        const draws: {dash: [number, number]; first: number; count: number}[] = [];
        const names = new Map<object, string>();
        let dash: [number, number] = [0, 0];
        const gl = new Proxy({}, {
            get: (_, name: string) => {
                if (name === 'getProgramParameter' || name === 'getShaderParameter') return () => true;
                if (name === 'getAttribLocation') return () => 0;
                if (name === 'getUniformLocation') return (_p: unknown, u: string) => {
                    const key = {};
                    names.set(key, u);
                    return key;
                };
                if (name === 'uniform2f') return (loc: object, x: number, y: number) => {
                    if (names.get(loc) === 'u_dash') dash = [x, y];
                };
                if (name === 'drawElements') return (_m: number, count: number, _t: number, offset: number) => {
                    draws.push({dash, first: offset / 4, count});
                };
                return () => ({});
            },
        }) as unknown as WebGL2RenderingContext;
        const layer = new LaneLayer({id: 'lanes', graph, sizes: () => ({spacing: 7, width: 6, casingWidth: 1}), worker: false});
        layer.onAdd({
            getTerrain: () => null, getZoom: () => 16, getPixelRatio: () => 1, triggerRepaint: () => {},
            getBounds: () => ({getWest: () => -180, getSouth: () => -85, getEast: () => 180, getNorth: () => 85}),
            unproject: () => ({lng: 0, lat: 0}),
        }, gl);
        layer.render(gl, {
            shaderData: {variantName: 'mercator', vertexShaderPrelude: '', define: ''},
            getProjectionData: () => ({mainMatrix: new Float64Array(16), fallbackMatrix: new Float64Array(16), tileMercatorCoords: [0, 0, 1, 1], clippingPlane: [0, 0, 0, 1], projectionTransition: 0, clipAntimeridian: false}),
        } as unknown as LaneRenderArgs);
        // Casing, then fill: the same range of quads both times, and whole quads.
        expect(draws).toHaveLength(2);
        expect(draws[0]).toEqual(draws[1]);
        expect(draws[0].dash).toEqual([0, 0]);
        expect(draws[0].count % 6).toBe(0);
        expect(draws[0].first).toBeGreaterThan(0);
    });
});
