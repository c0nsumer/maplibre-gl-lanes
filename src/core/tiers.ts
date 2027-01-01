/**
 * Which routes draw above which at one junction. `stacking.ts` picks one order for the whole map,
 * and one order cannot suit every junction: where one junction wants a route above another, the
 * next may want it below. Here each junction gets its own answer, as tiers, drawn from tier 0 up.
 * Tier 0 holds the lanes on every edge and every lane end, drawn in the map's one order. A route
 * that passes through a junction has its connectors there in one tier: above tier 0
 * where another route's lane ends in the junction, so a lane end never cuts a passing line, and
 * above every passing route it crosses and is drawn over. Routes that never touch share a tier,
 * so a map is drawn in as few tiers as its busiest junction needs.
 *
 * A junction's tiers are read from the graph and its lane orders, node by node, and never from a
 * layout. A junction is one node, or the nodes joined by edges too short to draw at a zoom, so
 * its tiers depend on the graph and on which of its edges are merged, and on nothing else: a
 * junction whose edges are all drawn has the same tiers at every zoom, lane size and viewport.
 * Not from the papers cited in docs/algorithms.md; worked out for this project.
 */

import type {LineGraph} from './graph.js';
import {startDirection, endDirection, startDirectionOver, endDirectionOver, polylineLength, ccwAngle, type Vec} from './geometry.js';
import {orderOf, graphSignature, FORK_COST, SAME_BEND, BEND_WINDOW, type Terms} from './stacking.js';

/** What one node asks of the routes at it. */
export interface NodeTerms {
    /** Routes with a turn at the node. */
    passing: Set<string>;
    /** Routes with a lane that ends at the node. */
    ending: Set<string>;
    weaves: {across: string; group: string[]}[];
    /** [under, over, cost]: what it costs to draw `under` above `over`. */
    pairs: [string, string, number][];
    /** Pairs of routes whose turns cross here: in one tier, their fills would run into each other. */
    crosses: Set<string>;
}

const pairKey = (a: string, b: string) => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);

const NO_TIERS: ReadonlyMap<string, number> = new Map();

/** What a graph's nodes ask, and the tiers already worked out from it. */
export interface TierTerms {
    signature: string;
    terms: NodeTerms[];
    single: (ReadonlyMap<string, number> | undefined)[];
}

const cache = new WeakMap<LineGraph, TierTerms>();

/**
 * The terms of a graph, kept until its lanes are ordered again. Reading the graph's signature
 * costs a pass over the graph, so a layout asks once and hands the answer to `junctionTiers`.
 */
export function tierTerms(g: LineGraph, signature = graphSignature(g)): TierTerms {
    let known = cache.get(g);
    if (!known || known.signature !== signature) {
        known = {signature, terms: collect(g), single: new Array(g.nodes.length)};
        cache.set(g, known);
    }
    return known;
}

/**
 * The tier of the connectors of each route that passes through the junction of `nodes`, for the
 * routes above tier 0. `drawOrder` is the graph's one order (see `stackingOrder`), which decides
 * between two routes that cross wherever the junction itself prefers neither.
 */
export function junctionTiers(known: TierTerms, nodes: readonly number[], drawOrder: readonly string[]): ReadonlyMap<string, number> {
    // A junction of one node is the same at every zoom, so it is worked out once for the graph.
    if (nodes.length === 1) return (known.single[nodes[0]] ??= tiersAt(known.terms, nodes, drawOrder));
    return tiersAt(known.terms, nodes, drawOrder);
}

function tiersAt(terms: NodeTerms[], nodes: readonly number[], drawOrder: readonly string[]): ReadonlyMap<string, number> {
    const passing = new Set<string>();
    const ending = new Set<string>();
    let crossed = false;
    for (const n of nodes) {
        const t = terms[n];
        for (const r of t.passing) passing.add(r);
        for (const r of t.ending) ending.add(r);
        if (t.crosses.size) crossed = true;
    }
    if (!passing.size || (!crossed && !ending.size)) return NO_TIERS;
    const crosses = new Set<string>();
    const weaves = new Map<string, {across: string; group: string[]; count: number}>();
    const pairs: Terms['pairs'] = new Map();
    for (const n of nodes) {
        const t = terms[n];
        for (const m of t.crosses) crosses.add(m);
        for (const w of t.weaves) {
            const key = JSON.stringify([w.across, w.group]);
            const had = weaves.get(key);
            if (had) had.count++;
            else weaves.set(key, {across: w.across, group: w.group, count: 1});
        }
        for (const [under, over, cost] of t.pairs) {
            let row = pairs.get(under);
            if (!row) pairs.set(under, (row = new Map()));
            row.set(over, (row.get(over) ?? 0) + cost);
        }
    }
    const tie = drawOrder.filter((r) => passing.has(r));
    const order = crossed ? orderOf({weaves: [...weaves.values()], pairs, tie}) : tie;
    const tier = new Map<string, number>();
    const all = new Map<string, number>();
    for (let i = 0; i < order.length; i++) {
        const r = order[i];
        // Above a lane end anywhere in the junction: its nodes are a few pixels apart, and which
        // end lies under which connector there is the layout's to say, at each zoom another way.
        let t = 0;
        for (const e of ending) if (e !== r) t = 1;
        // One tier above the highest route under it that it crosses.
        for (let k = 0; k < i; k++) if (crosses.has(pairKey(order[k], r))) t = Math.max(t, all.get(order[k])! + 1);
        all.set(r, t);
        if (t > 0) tier.set(r, t);
    }
    return tier.size ? tier : NO_TIERS;
}

function collect(g: LineGraph): NodeTerms[] {
    // An edge can carry a route the graph does not list. It has no place in the order, and
    // nothing is asked of it or because of it.
    const listed = (r: string) => g.routes.has(r);
    const length = new Float64Array(g.edges.length);
    for (const e of g.edges) length[e.id] = polylineLength(e.coords);
    const out: NodeTerms[] = [];
    for (const node of g.nodes) {
        const terms: NodeTerms = {passing: new Set(), ending: new Set(), weaves: [], pairs: [], crosses: new Set()};
        out.push(terms);
        if (node.ports.length < 2) continue;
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
        const seen = new Set<string>();
        const turns = node.transitions.filter((t) => {
            if (!(t.from >= 0 && t.to >= 0 && t.from !== t.to && listed(t.route))) return false;
            const key = `${t.route}|${Math.min(t.from, t.to)}|${Math.max(t.from, t.to)}`;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });
        for (const t of turns) terms.passing.add(t.route);

        // Every two turns of different routes that cross, as the legs and the lane order say.
        for (let i = 0; i < turns.length; i++) {
            for (let j = i + 1; j < turns.length; j++) {
                const s = turns[i], t = turns[j];
                if (s.route === t.route) continue;
                const shared = [s.from, s.to].filter((p) => p === t.from || p === t.to);
                if (shared.length === 2) {
                    // The same two legs: side by side, unless the two change sides on the way.
                    if ((position(s.from, s.route) < position(s.from, t.route)) === (position(s.to, s.route) < position(s.to, t.route))) terms.crosses.add(pairKey(s.route, t.route));
                    continue;
                }
                if (!shared.length) {
                    // A turn between other legs crosses this one where it parts its two legs.
                    const through = sweep(s.from, s.to);
                    if ((sweep(s.from, t.from) < through) !== (sweep(s.from, t.to) < through)) terms.crosses.add(pairKey(s.route, t.route));
                    continue;
                }
                // Leaving a shared leg for different legs, the two cross when each starts on the
                // other's side of it.
                const leg = shared[0];
                const mine = s.from === leg ? s.to : s.from, theirs = t.from === leg ? t.to : t.from;
                const mySweep = sweep(leg, mine), theirSweep = sweep(leg, theirs);
                // Two legs that leave as one are told apart past their first stubs, and two
                // that never part do not cross: asked with no side, the answer would turn on
                // which of the two turns was read first.
                const myPast = mySweep === theirSweep ? sweepPast(leg, mine) : mySweep;
                const theirPast = mySweep === theirSweep ? sweepPast(leg, theirs) : theirSweep;
                if (myPast === theirPast) continue;
                const left = myPast < theirPast;
                if ((position(leg, s.route) < position(leg, t.route)) === left) continue;
                terms.crosses.add(pairKey(s.route, t.route));
                // Which branch is on which side is read at the node, as the lane order is. If the
                // legs past their first stubs say otherwise, or the stubs leave as one, which
                // branches cross as drawn is not known, and no turn is preferred.
                if (mySweep === theirSweep || left !== (sweepPast(leg, mine) < sweepPast(leg, theirs))) continue;
                // The sharper turn goes over: the turning lane stays whole, and the straighter one
                // passes under it. `stacking.ts` can ask this only of a route that takes both
                // branches, since one order for the map has ends and weaves to settle first.
                const tighter = bend(s.from, s.to) - bend(t.from, t.to);
                if (Math.abs(tighter) <= SAME_BEND) continue;
                if (tighter > 0) terms.pairs.push([t.route, s.route, FORK_COST]);
                else terms.pairs.push([s.route, t.route, FORK_COST]);
            }
        }

        // A route that crosses a group of lanes turning together goes above them all or below.
        const groups = new Map<string, {u: number; v: number; routes: string[]}>();
        for (const t of turns) {
            const u = Math.min(t.from, t.to), v = Math.max(t.from, t.to);
            const key = `${u}:${v}`;
            let grp = groups.get(key);
            if (!grp) groups.set(key, (grp = {u, v, routes: []}));
            if (!grp.routes.includes(t.route)) grp.routes.push(t.route);
        }
        const weaves = new Set<string>();
        for (const grp of groups.values()) {
            if (grp.routes.length < 2) continue;
            for (const t of turns) {
                const shared = [t.from, t.to].filter((p) => p === grp.u || p === grp.v);
                if (shared.length === 2) continue;
                const others = grp.routes.filter((r) => r !== t.route);
                let crossed: string[] = [];
                if (!shared.length) {
                    const through = sweep(grp.u, grp.v);
                    if ((sweep(grp.u, t.from) < through) !== (sweep(grp.u, t.to) < through)) crossed = others;
                } else {
                    const leg = shared[0];
                    const myLeg = t.from === leg ? t.to : t.from;
                    const theirLeg = grp.u === leg ? grp.v : grp.u;
                    const mine = sweep(leg, myLeg), theirs = sweep(leg, theirLeg);
                    const minePast = mine === theirs ? sweepPast(leg, myLeg) : mine;
                    const theirsPast = mine === theirs ? sweepPast(leg, theirLeg) : theirs;
                    // Legs that never part have no side to cross to (see the pairs above).
                    if (minePast === theirsPast) continue;
                    const left = minePast < theirsPast;
                    const at = position(leg, t.route);
                    crossed = others.filter((r) => (at < position(leg, r)) !== left);
                }
                if (crossed.length < 2) continue;
                const group = crossed.slice().sort();
                const key = JSON.stringify([t.route, group]);
                if (weaves.has(key)) continue;
                weaves.add(key);
                terms.weaves.push({across: t.route, group});
            }
        }

        // A lane that ends here: drawn above a route that passes, its end shows as a cut in that
        // route's line.
        node.ports.forEach((p, pi) => {
            for (const r of g.edges[p.edge].routes) {
                if (listed(r) && !turns.some((t) => t.route === r && (t.from === pi || t.to === pi))) terms.ending.add(r);
            }
        });
    }
    return out;
}
