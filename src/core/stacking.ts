/**
 * Which routes draw above which. The renderer draws each route in one pass, in one order for the
 * whole map, so that order decides what is seen wherever lanes meet. Three things can go wrong.
 * A route that crosses a group of lanes turning together can fall between them, and then passes
 * over one lane of the group and under the next. A lane that ends at a junction can be drawn over
 * a route that passes it. And where a bundle forks and its routes take both branches, the
 * straighter branch can be drawn over the turning one and cut it. This picks one order that
 * weaves no route it can avoid weaving, and then has the fewest lane ends and forks drawn the
 * wrong way up.
 *
 * The order is worked out from the graph and its lane orders alone, never from a layout, so it is
 * the same at every zoom, lane size and viewport: an order chosen again at each zoom changes
 * wherever two near-equal answers trade places, and a whole route pops above another as the map
 * zooms. It does not come from the papers cited in docs/algorithms.md; it was worked out for this
 * project.
 */

import type {LineGraph} from './graph.js';
import {startDirection, endDirection, startDirectionOver, endDirectionOver, polylineLength, ccwAngle, type Vec} from './geometry.js';

/** The exact search doubles with every route in it, so one search takes no more than this. */
const MAX_ROUTES = 16;
/** One route woven through a group outweighs any number of lane ends a map has. */
const WEAVE_COST = 1e6;
/**
 * A fork drawn with the straighter branch on top is still whole, so one crossing of it counts for
 * less than one lane end drawn over a route. It is not a simple fraction of a lane end, so the
 * two seldom tie.
 */
export const FORK_COST = 0.4;
/** Two branches whose bends differ by less than this, as a dot product, have no turn to prefer. */
export const SAME_BEND = 1e-6;
/**
 * Small enough to decide only between orders that are otherwise equal: sixteen routes moved all
 * the way cost less than a lane end at a hundredth of its weight.
 */
const MOVE_COST = 1e-5;
/** Costs are sums of weights, and a sum past a weave is not exact to less than this. */
const COST_EPSILON = 1e-7;
/**
 * How far along a leg its heading is read for a bend, in world units: 24 px at zoom 16. A path
 * often has a vertex a few meters from a junction, and that first stub can point tens of degrees
 * off the way the leg leaves.
 */
export const BEND_WINDOW = 24 / (512 * 2 ** 16);
/**
 * A lane end counts by how much of the zoom range its edge is long enough to be drawn as an edge:
 * this many pixels, from the lowest of these zooms to the highest. An edge shorter than that at a
 * zoom is merged into a junction there or is too small to read, and its lane ends with it, so a
 * short stub's lane end must not outvote one that is on screen at every zoom. The length is the
 * edge's own, in world units, so no lane size enters the order.
 */
const END_SEEN_PX = 12;
const END_ZOOM_LOW = 9;
const END_ZOOM_HIGH = 19;

/** A route and the lanes it crosses together: above them all or below them all. With how often. */
interface Weave {
    across: string;
    group: string[];
    count: number;
}

/** What it costs to draw `under` above `over`. */
type PairCosts = Map<string, Map<string, number>>;

export interface Terms {
    weaves: Weave[];
    pairs: PairCosts;
    /** Bottom first: the order with nothing else to decide it, and the one ties are broken toward. */
    tie: string[];
}

const cache = new WeakMap<LineGraph, {signature: string; order: string[]}>();

/**
 * The drawing order of the graph's routes, bottom first. The same for a graph and its lane
 * orders whatever the zoom; the caller owns the array. `signature` is `graphSignature(g)`, for a
 * caller that has just read it.
 */
export function stackingOrder(g: LineGraph, signature = graphSignature(g)): string[] {
    let known = cache.get(g);
    if (!known || known.signature !== signature) {
        known = {signature, order: solve(collect(g))};
        cache.set(g, known);
    }
    return known.order.slice();
}

/**
 * What an order worked out from the graph depends on. The lane orders decide which routes cross,
 * so a re-order makes the answer stale. So does a route added to the graph's list or taken off it.
 */
export function graphSignature(g: LineGraph): string {
    return JSON.stringify([[...g.routes.keys()], g.edges.map((e) => (e.order.length > 1 ? e.order : 0))]);
}

/** The cheapest order of `terms.tie` by its weaves and pair costs, bottom first (see `tiers.ts`). */
export function orderOf(terms: Terms): string[] {
    return solve(terms);
}

function addPair(pairs: PairCosts, under: string, over: string, cost: number): void {
    let row = pairs.get(under);
    if (!row) pairs.set(under, (row = new Map()));
    row.set(over, (row.get(over) ?? 0) + cost);
}

function collect(g: LineGraph): Terms {
    const weaves = new Map<string, Weave>();
    const pairs: PairCosts = new Map();
    // An edge can carry a route the graph does not list. It has no place in the order, and
    // nothing is asked of it or because of it.
    const listed = (r: string) => g.routes.has(r);
    const length = new Float64Array(g.edges.length);
    const routeLength = new Map<string, number>();
    for (const e of g.edges) {
        length[e.id] = polylineLength(e.coords);
        for (const r of e.routes) routeLength.set(r, (routeLength.get(r) ?? 0) + length[e.id]);
    }
    const endWeight = (edge: number): number => {
        const e = g.edges[edge];
        if (!(length[edge] > 0)) return 0;
        // A loop or a spur is never merged into a junction, however short.
        if (e.a === e.b || g.nodes[e.a].ports.length < 2 || g.nodes[e.b].ports.length < 2) return 1;
        const seenFrom = Math.log2(END_SEEN_PX / (512 * length[edge]));
        return Math.max(0, Math.min(1, (END_ZOOM_HIGH - Math.max(END_ZOOM_LOW, seenFrom)) / (END_ZOOM_HIGH - END_ZOOM_LOW)));
    };
    const endsUnder = new Map<string, number>();

    for (const node of g.nodes) {
        const np = node.ports.length;
        if (np < 2) continue;
        const dirs: Vec[] = node.ports.map((p) => {
            const e = g.edges[p.edge];
            return p.end === 'a' ? startDirection(e.coords) : (endDirection(e.coords).map((v) => -v) as Vec);
        });
        const headings: Vec[] = node.ports.map((p) => {
            const e = g.edges[p.edge];
            // A loop comes back to the node, and a window that reaches round it reads the return.
            const window = e.a === e.b ? Math.min(BEND_WINDOW, length[e.id] / 4) : BEND_WINDOW;
            return p.end === 'a' ? startDirectionOver(e.coords, window) : (endDirectionOver(e.coords, window).map((v) => -v) as Vec);
        });
        // Two branches cross once, and both of their groups come to it below.
        const met = new Set<string>();
        const sweep = (from: number, to: number) => ccwAngle(dirs[from], dirs[to]);
        const sweepPast = (from: number, to: number) => ccwAngle(headings[from], headings[to]);
        // 1 for a hairpin, -1 for straight on: the legs point away from the node.
        const bend = (u: number, v: number) => headings[u][0] * headings[v][0] + headings[u][1] * headings[v][1];
        // Lane position looking outward from the node, as the orderer reads it.
        const position = (port: number, route: string) => {
            const p = node.ports[port];
            const order = g.edges[p.edge].order;
            const i = order.indexOf(route);
            return p.end === 'a' ? i : order.length - 1 - i;
        };
        const turns = node.transitions.filter((t) => t.from >= 0 && t.to >= 0 && t.from !== t.to && listed(t.route));
        const groups = new Map<string, {u: number; v: number; routes: string[]}>();
        for (const t of turns) {
            const u = Math.min(t.from, t.to), v = Math.max(t.from, t.to);
            const key = `${u}:${v}`;
            let grp = groups.get(key);
            if (!grp) groups.set(key, (grp = {u, v, routes: []}));
            if (!grp.routes.includes(t.route)) grp.routes.push(t.route);
        }
        for (const grp of groups.values()) {
            if (grp.routes.length < 2) continue;
            for (const t of turns) {
                const shared = [t.from, t.to].filter((p) => p === grp.u || p === grp.v);
                // Its own lane of the group, not a turn across it.
                if (shared.length === 2) continue;
                // A route of the group that has this other turn too crosses the rest of the group.
                const forked = grp.routes.includes(t.route);
                const others = forked ? grp.routes.filter((r) => r !== t.route) : grp.routes;
                let crossed: string[] = [];
                if (!shared.length) {
                    // A turn between other legs crosses the whole group where it parts the group's two.
                    const through = sweep(grp.u, grp.v);
                    if ((sweep(grp.u, t.from) < through) !== (sweep(grp.u, t.to) < through)) crossed = others;
                } else {
                    // Leaving a shared leg for another, it crosses the lanes on its wrong side.
                    const leg = shared[0];
                    const myLeg = t.from === leg ? t.to : t.from;
                    const theirLeg = grp.u === leg ? grp.v : grp.u;
                    const mySweep = sweep(leg, myLeg), theirSweep = sweep(leg, theirLeg);
                    const left = mySweep < theirSweep;
                    const at = position(leg, t.route);
                    crossed = others.filter((r) => (at < position(leg, r)) !== left);
                    // Which branch is on which side is read at the node, as the lane order is. If
                    // the legs past their first stubs say otherwise, or the stubs leave as one,
                    // which branches cross as drawn is not known, and no turn is preferred.
                    if (forked && mySweep !== theirSweep && left === (sweepPast(leg, myLeg) < sweepPast(leg, theirLeg))) {
                        // This route takes both branches, so which of the two is on top is not
                        // settled by one ending or passing: the sharper turn is, and with it the
                        // whole turning bundle stays nested instead of being cut by straight lanes.
                        const tighter = bend(t.from, t.to) - bend(grp.u, grp.v);
                        if (Math.abs(tighter) > SAME_BEND) {
                            const mine = [t.route, Math.min(t.from, t.to), Math.max(t.from, t.to)];
                            for (const r of crossed) {
                                const theirs = [r, grp.u, grp.v];
                                const crossing = JSON.stringify(mine[0] < theirs[0] ? [mine, theirs] : [theirs, mine]);
                                if (met.has(crossing)) continue;
                                met.add(crossing);
                                // The straighter branch's route goes under.
                                if (tighter > 0) addPair(pairs, r, t.route, FORK_COST);
                                else addPair(pairs, t.route, r, FORK_COST);
                            }
                        }
                    }
                }
                if (crossed.length > 1) {
                    // Every place it happens counts: the same routes can meet at several nodes.
                    const group = crossed.slice().sort();
                    const key = JSON.stringify([t.route, group]);
                    const w = weaves.get(key);
                    if (w) w.count++;
                    else weaves.set(key, {across: t.route, group, count: 1});
                }
            }
        }
        // A lane that ends here goes under every other route on another edge at the node, each
        // counted once: drawn above one, its end shows as a cut in that route's line.
        node.ports.forEach((p, pi) => {
            const weight = endWeight(p.edge);
            if (!weight) return;
            for (const r of g.edges[p.edge].routes) {
                if (!listed(r) || turns.some((t) => t.route === r && (t.from === pi || t.to === pi))) continue;
                const passed: string[] = [];
                for (const q of node.ports) {
                    if (q.edge === p.edge) continue;
                    for (const o of g.edges[q.edge].routes) if (o !== r && listed(o) && !passed.includes(o)) passed.push(o);
                }
                if (!passed.length) continue;
                endsUnder.set(r, (endsUnder.get(r) ?? 0) + weight);
                for (const o of passed) addPair(pairs, r, o, weight);
            }
        });
    }
    // Where the costs leave two routes equal: the one with more lane ends under, then the longer
    // one, as a long route is the map's ground and a short loop sits on it. The id comes last, so
    // that numbering the same routes another way seldom changes what is drawn.
    // Both are sums of floats, and are compared on a grid far finer than any real difference:
    // "equal within a margin" is not an ordering, and a sort by it depends on the order it is
    // handed the routes in.
    const ends = (r: string) => Math.round((endsUnder.get(r) ?? 0) * 1e6);
    const longer = (r: string) => Math.round((routeLength.get(r) ?? 0) * 1e12);
    const tie = [...g.routes.keys()].sort((x, y) => ends(y) - ends(x) || longer(y) - longer(x) || (x < y ? -1 : x > y ? 1 : 0));
    return {weaves: [...weaves.values()], pairs, tie};
}

/**
 * Sets of two or more routes with no weave between one set and another, and with `withPairs` no
 * pair cost either.
 */
function parts(routes: string[], terms: Terms, withPairs: boolean): string[][] {
    const head = new Map<string, string>(routes.map((r) => [r, r]));
    const find = (r: string): string => {
        const h = head.get(r)!;
        if (h === r) return r;
        const top = find(h);
        head.set(r, top);
        return top;
    };
    const join = (a: string, b: string) => {
        if (head.has(a) && head.has(b)) head.set(find(a), find(b));
    };
    for (const w of terms.weaves) for (const r of w.group) join(w.across, r);
    if (withPairs) for (const [under, row] of terms.pairs) for (const over of row.keys()) join(under, over);
    const sets = new Map<string, string[]>();
    for (const r of routes) {
        const h = find(r);
        let set = sets.get(h);
        if (!set) sets.set(h, (set = []));
        set.push(r);
    }
    return [...sets.values()].filter((set) => set.length > 1);
}

/** `order` with the routes of `set` rearranged to `solved`, in the places the set held. */
function place(order: string[], set: string[], solved: string[]): string[] {
    const member = new Set(set);
    let next = 0;
    return order.map((r) => (member.has(r) ? solved[next++] : r));
}

function solve(terms: Terms): string[] {
    let order = terms.tie;
    // Routes that never meet ask nothing of each other, so each set is its own search, and each
    // keeps the places its routes hold in the tie order.
    for (const set of parts(terms.tie, terms, true)) {
        order = place(order, set, set.length <= MAX_ROUTES ? exact(terms, set) : improve(terms, set));
    }
    return order;
}

/** The pair costs between the routes of `routes`, as a square table: [a * n + b] is a above b. */
function table(terms: Terms, routes: string[]): Float64Array {
    const n = routes.length;
    const index = new Map(routes.map((r, i) => [r, i]));
    const above = new Float64Array(n * n);
    for (const [under, row] of terms.pairs) {
        const a = index.get(under);
        if (a === undefined) continue;
        for (const [over, cost] of row) {
            const b = index.get(over);
            if (b !== undefined) above[a * n + b] += cost;
        }
    }
    return above;
}

/** The cheapest order of `routes`, given in tie order: every order is weighed. */
function exact(terms: Terms, routes: string[]): string[] {
    const n = routes.length;
    const index = new Map(routes.map((r, i) => [r, i]));
    const above = table(terms, routes);
    const groupsOf: {mask: number; cost: number}[][] = routes.map(() => []);
    for (const w of terms.weaves) {
        const x = index.get(w.across);
        // A weave's routes are all in one set or none of them is.
        if (x === undefined) continue;
        let mask = 0;
        for (const r of w.group) mask |= 1 << index.get(r)!;
        groupsOf[x].push({mask, cost: w.count * WEAVE_COST});
    }
    // Cheapest way to have drawn each set of routes so far, bottom first.
    const full = (1 << n) - 1;
    const cost = new Float64Array(full + 1).fill(Infinity);
    const last = new Int8Array(full + 1).fill(-1);
    cost[0] = 0;
    for (let drawn = 0; drawn < full; drawn++) {
        if (cost[drawn] === Infinity) continue;
        let at = 0;
        for (let b = drawn; b; b &= b - 1) at++;
        for (let x = 0; x < n; x++) {
            if (drawn & (1 << x)) continue;
            let c = cost[drawn] + Math.abs(x - at) * MOVE_COST;
            for (const grp of groupsOf[x]) {
                const below = drawn & grp.mask;
                if (below && below !== grp.mask) c += grp.cost;
            }
            for (let b = drawn; b; b &= b - 1) c += above[x * n + 31 - Math.clz32(b & -b)];
            const then = drawn | (1 << x);
            if (c < cost[then] - COST_EPSILON) {
                cost[then] = c;
                last[then] = x;
            }
        }
    }
    const stack: string[] = [];
    for (let drawn = full; drawn; drawn ^= 1 << last[drawn]) stack.push(routes[last[drawn]]);
    return stack.reverse();
}

/**
 * A good order of a set too large to weigh every order of. The routes that weave are put right
 * first, each woven set by the exact search, because moving one route at a time cannot undo a
 * weave that takes two moves. Then each route in turn moves to the place that lowers the cost
 * most, until none does. On sets small enough to check, this finds the exact search's answer.
 * More than MAX_ROUTES routes woven with each other get the second step alone, which can leave
 * some of them woven.
 */
function improve(terms: Terms, routes: string[]): string[] {
    const n = routes.length;
    let order = routes;
    for (const set of parts(routes, terms, false)) {
        if (set.length <= MAX_ROUTES) order = place(order, set, exact(terms, set));
    }
    const index = new Map(routes.map((r, i) => [r, i]));
    const above = table(terms, routes);
    const weaves = terms.weaves.filter((w) => index.has(w.across)).map((w) => ({
        across: index.get(w.across)!,
        group: w.group.map((r) => index.get(r)!),
        cost: w.count * WEAVE_COST,
    }));
    // Moving a route that is in no weave leaves every weave as it was: the others keep their
    // order. Only the rest are worth the count, which reads every weave for every place tried.
    const inWeave = new Uint8Array(n);
    for (const w of weaves) {
        inWeave[w.across] = 1;
        for (const r of w.group) inWeave[r] = 1;
    }
    const at = new Int32Array(n);
    const woven = (perm: number[]): number => {
        for (let i = 0; i < n; i++) at[perm[i]] = i;
        let c = 0;
        for (const w of weaves) {
            let lo = n, hi = -1;
            for (const r of w.group) {
                if (at[r] < lo) lo = at[r];
                if (at[r] > hi) hi = at[r];
            }
            if (at[w.across] > lo && at[w.across] < hi) c += w.cost;
        }
        return c;
    };
    let perm = order.map((r) => index.get(r)!);
    // What the pairs cost with route r in each place among the others, in one pass.
    const pairAt = new Float64Array(n);
    // Each sweep that moves a route lowers the cost, so this ends; the cap is for certainty.
    for (let sweep = 0, moved = true; moved && sweep < 100; sweep++) {
        moved = false;
        for (let r = 0; r < n; r++) {
            const from = perm.indexOf(r);
            const rest = perm.filter((x) => x !== r);
            let c = 0;
            for (const o of rest) c += above[o * n + r];
            pairAt[0] = c;
            for (let j = 1; j < n; j++) {
                const o = rest[j - 1];
                c += above[r * n + o] - above[o * n + r];
                pairAt[j] = c;
            }
            let best = pairAt[from] + (inWeave[r] ? woven(perm) : 0), to = from;
            for (let j = 0; j < n; j++) {
                if (j === from) continue;
                let cj = pairAt[j];
                if (inWeave[r]) cj += woven([...rest.slice(0, j), r, ...rest.slice(j)]);
                if (cj < best - COST_EPSILON) {
                    best = cj;
                    to = j;
                }
            }
            if (to !== from) {
                perm = [...rest.slice(0, to), r, ...rest.slice(to)];
                moved = true;
            }
        }
    }
    return perm.map((i) => routes[i]);
}
