# How maplibre-gl-lanes works, and where each idea comes from

This page maps every technique in the plugin to its source. The plugin is
an independent implementation written from the published papers. No code
from LOOM or any other GPL project was used, which is why the plugin can be
MIT licensed.

## The problem

Several routes travel along the same physical path. Drawing them on top of
each other hides all but one. Transit maps solve this by drawing each route
as its own lane, side by side, in a consistent order, with smooth curves
where routes join and leave. The academic name for choosing the order is
metro-line crossing minimization.

## Pipeline

### 1. Line graph

Every run of path shared by the same set of routes becomes one edge. Nodes
are the points where that set changes or paths meet. This is the "line
graph" of Bast, Brosi and Storandt [1], built here from GeoJSON by matching
shared vertex coordinates. Routes are traced into chains by always
continuing along the straightest unused edge, and a route that revisits a
junction gets its loop end merged back into the stem. The chain tracing and
the merge rule are this project's own.

Shared paths are found by exact vertex match, so the input has to be
digitized on a common network. LOOM's topology extraction [1, chapter 3
of 2] recovers that from geometry that is not, which is a problem in its
own right and out of this plugin's scope.

### 2. Lane ordering

The cost function is the metro-line node crossing minimization (MLNCM)
model of [1]: a single order per edge, crossings charged inside nodes
(weight 4 when two lines continue onto the same edge, 1 when they diverge),
and a separation penalty (weight 3) when lines that were adjacent stop
being adjacent. A small "periphery" hint (0.5) nudges lines that end at a
node to the outside of their bundle, after the periphery condition of
Bekos, Kaufmann, Potika and Symvonis [4].

The background for the crossing model is Benkert, Nöllenburg, Uno and
Wolff [3], who introduced the problem, and Fink and Pupyrev [5], who
settled which crossings are avoidable and proved the hardness results.

The solver is this project's own, and it runs in two passes.

The first pass starts with greedy propagation from the busiest edge. Then
it runs simulated annealing whose move swaps two adjacent lines and carries
the swap along every edge on which they stay adjacent. A per-edge
exhaustive descent finishes. Before the annealing, the edges that carry
more than one line are split into groups that share no node. Cost terms
only couple edges that meet at a node, and an edge with one line has no
terms of its own, so each group is an independent problem. Each group is
solved on its own with a share of the move budget in proportion to its
size. This has the effect of LOOM's graph simplification, which prunes
single-line edges and contracts degree-two nodes before solving [1, 2],
without rewriting the graph. Random restarts after the annealing were tried
and never beat it on the test networks, so the whole budget goes to the
annealing.

The first pass's move has a blind spot. Two lines can swap sides between
two edges they share, with nothing joining or leaving there. The move
flips both sides of such a swap together, so it can never remove one, and
the greedy start creates them where two of its fronts meet. The second
pass removes them. At each node where a pair swaps sides, it aligns one
side's run of edges to the other, as far along the run as that lowers the
cost, best gain first. Then it descends again, with the per-edge descent,
with the first pass's swaps and with one-way swaps. A one-way swap leaves
its start edge through one end only. Each pair of lines that leaves the
first pass's order costs 0.25 in this pass, a quarter of a diverging
crossing, so a lane moves only where that saves a crossing. The alignment
step charges 0.1 instead. It acts only where a pair swaps sides, so it
cannot disturb a junction that has no such swap.
This matters because the cost model counts events and cannot see how much
room a junction has: two orders of one cost can draw differently at a
cramped junction, and the first pass's order is the one that has been
looked at. The second pass is not from the cited papers. It was worked out
for this project.

LOOM uses an integer linear program with untangling rules. Neither was
ported. `scripts/exact-order.py` proves the best possible order of a
network with an exact solver, and the two passes land within a few percent
of it on the fixtures: RAMBA 47 against a proven 45, MFO 47 against 47,
example 7 against 7.

A seeded solve starts from a previous result, so that hiding or showing a
line keeps the other lanes where they were. It adds a stability term to the
cost: a fixed amount (default 1, a quarter of a same-edge crossing) for each
pair of lines that ends in the opposite order to the seed. It is one pass:
annealing with the full budget on this combined objective, with the
one-way swaps among its moves, then the descents. The result is kept only
if it beats the seed itself after a descent. Lanes move only where
the crossings saved are worth it. On the RAMBA fixture without its four
winter routes, hiding the busiest of the other ten moves no lane, and
showing it again moves none.

### 3. Stable lanes

With centered bundles, a route leaving a five-lane corridor shifts every
other lane by half a lane. The stable-lane pass chooses a per-edge sideways
baseline that cancels those shifts, subject to a clamp, by minimizing the
total lateral movement across all transitions. This pass does not come
from the papers cited here. It was worked out for this project. It may
exist elsewhere in the transit-map literature under another name; the
author has not found it there.

A lane that runs alone takes that shift only where it meets a bundle. It
holds the shift at each junction its route continues through. From there it
eases back onto the path over twelve lane spacings, and it follows the path
itself for the rest of the edge. Where its route ends, it ends on the path.
If an edge is too short for both eases, the lane moves toward the path only
as far as the same gentle slope allows. Without this, a solo lane would run
half a lane beside the path for its whole length. That shows over a basemap
that draws the path, and beside a marker placed on the path. A bundle keeps
its shift for its whole length, because half a lane does not show on a
bundle. This step is also not from the cited papers, and was worked out for
this project.

### 4. Layout

The geometric construction follows LOOM's renderer [1, section 5; 2,
chapter 6]:

- Each lane is a parallel offset of the edge centerline. Offsetting joins
  consecutive shifted segments by intersection on the inside of a turn and
  by a circular arc on the outside, then removes the loops that offsetting
  creates on tight bends, as LOOM does. Loop removal looks twelve offsets
  ahead along the path: the loop on the inside of a hairpin has a throat
  several offsets long, and a shorter window left it as a spike. It cuts
  only the loops the offset made. Such a loop winds against the bend it
  came from. A loop the line itself makes, a ring or a lollipop, winds
  the same way as the ground under it, and is kept. This test is not from
  the cited papers; it was worked out for this project. Before
  offsetting, the centerline is simplified with a tolerance of a quarter
  of the edge's widest lane offset, so zigzags too small to show under the
  bundle at that zoom do not throw the lanes of both legs across each
  other. Switchbacks whose legs run closer together than one lane pitch
  still overlap: at that zoom there is no room to draw them apart.
- Each bundle is cut back from its nodes by a "node front" distance so that
  bundles arriving at different angles do not overlap.
- Every route is reconnected across a node from its lane on one edge to its
  lane on the next. Where the two meet at a real angle the lane runs to the
  point their lines cross and rounds that corner by 1.5 lane pitches, so
  the legs of a junction keep their own geometry: a T reads as a T rather
  than as one leg swung into another. The radius is in lane pitches, so it
  is the same on the screen at every zoom. Where the turn is gentle, or
  where the legs meet so obliquely that their lines cross far away, the
  connector is a cubic Bezier instead. The control-handle rule there is
  LOOM's: when the tangent rays meet at a point, the handles are scaled so
  the curve approximates a circular arc (k = 4/3 (sqrt 2 - 1)); otherwise
  the curve is an S.
- Routes that make the same turn between the same two edges, keeping their
  relative lane positions, get connectors that are parallel offsets of the
  longest connector in the group, as in LOOM's renderer [2, chapter 6].
  Separate Beziers through each route's own end points are concentric only
  for a symmetric turn; anywhere else the lanes pinch or spread mid-turn.
  A route keeps its own curve when the offset loses much of its length to
  loop removal on the inside of a tight turn. Only the arcs are derived
  this way. A parallel offset of a corner is an arc of radius equal to the
  offset, which is the sweep a corner exists to avoid, so a lane that turns
  at a corner keeps its own: the corners of a bundle are staggered, each on
  its own line, the way a hand-drawn junction stacks them.
- A corner or a curve is built between the two cut ends of a lane, which
  at low zoom can be eight lanes from the node. Where the path bends inside
  that cut, the curve would leave the mapped line. Where it would leave it
  by more than one lane beyond the lane's own offset, the whole group of
  connectors follows the line instead, the way connectors over merged edges
  do. A lane turning on its own also follows the line when its curve
  misses the node, that is, when the drawn lane would not cover it. Across
  a switchback the curve stays close to both legs while cutting the corner
  by lanes, and a trail that ends at that node, a spur into the apex, was
  left hanging in the gap. Following the line rounds the node by the
  corner radius, as the same bend inside an edge is rounded. A bundle keeps
  its curve there, because its inside lane pinches at that fillet. These
  rules are not from the cited papers. They were worked out for this
  project.
- Junctions closer together than a bundle is wide merge into one junction,
  LOOM's "meta node" [2, chapter 6]. At each zoom, an edge is merged into
  the junctions at its ends when it is shorter than the widest bundle
  meeting there, or shorter than the room the lane changes across it need.
  Its own lanes are not drawn. Each route crosses the merged junction on
  one piece that follows the merged edges' geometry, with its offset
  sliding from the lane it arrives on to the lane it leaves by, so the
  trail's shape stays visible and nothing cuts a corner. A route that
  starts or ends inside the merged junction gets one such piece from its
  lane to its end point. So does a loop the route makes inside the
  junction, and a branch that hangs off a merged edge where the route
  enters it. A route whose every edge has merged, or a chain joined to
  the rest of its route only through merged edges, is drawn as one such
  piece on its own, sliding from the lane it would hold on its first edge
  to the lane on its last. A route that crosses the junction by two ways
  between the same two lanes, a short path and a shorter one beside it,
  gets a piece for each, both joined to those lanes. A route that forks inside the merged junction
  crosses one merged edge on two pieces. Each of those slides by way of
  the lane the route holds on that edge, so the two share one line across
  it and the route stays one lane wide. Left alone, the cut-backs and lane-change
  curves at the two ends of such an edge overlap and fold into loops and
  blobs, which is what dense networks showed at overview zooms. The
  clearance two bundles need to pass each other at a shallow angle is not
  a trigger: it can exceed a whole hairpin, and merging that replaces a
  smooth turn with a corner. A sliding piece is snapped to the lane ends
  it joins, and the hook that can leave at an end is cut like an offset
  loop. The plain Bezier connector takes over only where there is nothing
  left to slide along.
- Every connector is cut where it crosses a node, so each piece belongs to
  the edge it lies along. That edge sets the piece's look, its highlight,
  its hit, and its feature. A connector owned whole by one edge carried
  that edge's look a node front's length past the node. A corner or a curve
  is cut on the line through its own corner point, where the lane's two
  legs would meet, square to the mean of the two directions. That line runs
  through the node when the lane keeps its offset across it, and moves by
  at most the change when the offset changes. The lanes of one group share
  that change, so they share the line, and a change of look runs straight
  across the bundle. A sliding piece is cut where the line it follows
  crosses the node. A lane that turns back before it reaches either line,
  at a switchback, is cut at its point nearest the node. A piece with no
  length is left out. This is not from the cited papers. It was worked out
  for this project.

Differences from LOOM: the layout is computed in screen pixels for the
current zoom rather than in map units for a fixed scale; lanes of routes
that end where other routes pass are not cut back; centerlines optionally
have every bend rounded by a quadratic fillet, so the line stays within 1.5
px of the path at every zoom (under a bundle, within a quarter of the
bundle's half width, where the simplification tolerance grows the same way),
and a bend sharper than 60 degrees is rounded by 1.5 lane pitches instead,
so a corner in the path stays a corner. Under a single lane on its path that
corner fillet is shortened until it passes within 1.5 px of the corner's
vertex too: the full fillet is there to give a bundle's inside lane room to
turn, and at a switchback it passed 4 px inside the vertex, off a marker
drawn there. A bundle of two lanes or more keeps the full fillet. And the
whole thing is culled to the viewport. The rounding is a fillet and not an interpolating spline because a
spline through sparse vertices bows meters off the path at gentle bends,
which put a lane beside markers drawn on the source line. A lane is a claim
about where the path is: rounding it is fine, relocating it is not.

A bundle drawn along a line needs the line to keep clear of itself. Two
legs of a hairpin closer together than the bundle is wide put the lanes of
one leg over the lanes of the other. An apex tighter than the bundle's
half width does worse. The inner lanes' offset meets itself short of the
apex while the outer lanes go round it, so a lane cuts the turn short or
drops out of it. The layout therefore opens such folds on the centerline,
before any lane is offset from it. Two points are folded back when they
are closer than the bundle's width, their directions are within 60 degrees
of opposite, and they are further apart along the line than the half
circle a bend of that width would put between them. A bend the bundle fits
round cannot meet all three, and neither can a corner. The pairs across a
fold are matched outward from its tip. Each leg is pushed away from the
other by half of what the gap lacks, which tapers to nothing where the
legs part. The apex becomes a half circle of the bundle's width that still
passes through the tip. Every lane is then offset from the one moved line,
so the lane pitch holds through the turn. A leg with a neighbor on both
sides would be pushed both ways, so a stack of switchbacks is left alone,
as is anything within a lane of a node front. This step does not come
from the papers cited here either. It was worked out for this project.

Everything above the culling depends on the zoom alone, not on the
viewport: the merge decisions, the junctions, the node fronts and each
edge's centerline in pixels. The layer keeps them, and each lane and
connector it has built, from one rebuild to the next, so panning at one
zoom only lays out the pieces the view has newly reached. The viewport
decides what is emitted, never the shape of a piece. The simplification of
a centerline (Douglas-Peucker) makes the same splits at every zoom. Each
edge therefore ranks its vertices once, by the tolerance at which each one
survives, and every zoom filters that ranking instead of simplifying again.

### 5. Rendering

The renderer is this project's own, modeled on MapLibre GL JS's line
layer [6]: triangle strips whose width is applied in the vertex shader from
a per-vertex extrude vector, with anti-aliasing computed from a unit normal
in the fragment shader. It adds:

- Each vertex stores a ground anchor plus a pixel-space vector, so a mesh
  built for one zoom stays pixel-exact at nearby zooms and rebuilds are
  rare. A rebuild runs in a worker, which keeps the graph and the caches
  above, and the map draws the mesh it has until the new one arrives.
- MapLibre's projection shader prelude is compiled in, so the same mesh
  renders under mercator and globe projections.
- The fragment shader is compiled in variants: one with no dash pattern,
  one with a pattern, one that also reads the ends of a dashed lane with
  open gaps, and the last two again with the previous build's pattern for a
  dash fade. Each draw binds the smallest variant that serves it. A
  software rasterizer that shades several pixels at a time runs both sides
  of a branch, so in a single program every solid lane paid for the
  pattern code. A program is compiled when a frame first needs it.
- A translucent casing is blended once per pixel. Every lane draws its
  casing as a ribbon under its fill, so casings overlap: along the seam
  between adjacent lanes, and where one path's end cap lies over the
  next path's casing. Blended twice, a translucent casing reads stronger
  there than on the outside of the bundle. The layer keeps a mark per pixel
  that says a casing is showing. A casing draws only where the mark is not
  set, and sets it. A fill clears it, because a later lane's casing does
  belong over an earlier lane's fill where the two cross. The mark is a
  depth value in a depth buffer of the layer's own: a translucent look is
  drawn into an offscreen buffer, with its marks, and laid on the map once,
  tested at the layer's depth against the map's depth buffer, so an opaque
  layer above covers the lanes. Kept in the map's depth buffer, clearing
  a mark wrote a farther depth over such a layer's, and a later route's
  lanes showed through it. The mark is not in the map's stencil buffer,
  where MapLibre keeps tile clipping masks that a custom layer has no way
  to invalidate.
- A translucent fill is blended once per pixel too. A route's pieces
  overlap at every joint, in their caps and joins, so a dimmed lane
  would show a bright spot at each one. The fill keeps a second mark,
  nearer than the casing's, and clears it once the route is drawn. Lanes of
  different routes still blend where they cross. On a two-color dashed
  lane, the dashes take their pixels first and the dash color fills the
  rest, so the dash color does not show through the dashes.
- A route's casing is kept off the route's own fill. A route is drawn
  once for each tier it has pieces in (see below), and a piece in an
  upper tier can lie over one in a lower tier: at a narrow fork, or where
  a lane bends back next to a junction. Its casing would land on the
  route's own fill there, as a dark tick inside the lane. So each pixel
  names the route whose fill was drawn on it last, and a casing leaves
  alone the pixels that name its own route. A translucent fill leaves
  alone the ones its route has already filled whole, so two pieces of a
  route blend once where they overlap. Only a fill that covers its pixel
  whole keeps a later one off it, so along the soft edge of the lower
  piece the two still blend, a device pixel wide, and so do two
  translucent casings. A fill that shows nothing, of a route with a
  transparent color, names no pixel. The name is a stencil value in the
  layer's offscreen buffer, never in the map's stencil buffer. So a look
  with a casing is drawn into that buffer wherever a route has pieces in
  more than one tier, translucent or not. There are 63 names, for the
  routes that have pieces in more than one tier in the built area: the
  view and the margin around it, or the whole map with `cull: false`.
  Where the built area holds more such routes, routes that meet at no
  node share a name, spread evenly. Two routes that share one and cross
  without a node, as at a bridge, are drawn there as if they were one
  route: the upper one's casing is left off the lower one's fill, and so
  is the upper one's fill if it is translucent.
- Under a highlight that dims the map and keeps some edges bright, a
  route's bright casings are drawn after its dimmed ones. A dimmed piece
  has then taken the mark, so a casing at full strength never lies under
  the dimmed fill of its own route. Where the dimmed piece is in a later
  tier than the bright one, it has taken nothing yet. So before a tier
  draws a route's bright casings, it takes the mark wherever the route's
  dimmed casings of later tiers will set it, and gives it back after
  them. One more stencil bit says which pixels to give back. With the
  layer's `opacity` below 1 as well, the bright fill shows what is under
  it, and on that stretch it has no casing under it: the dimmed casing
  of the later tier is kept off the route's own fill. The bright lane is
  a little lighter there.

What is drawn over what is settled junction by junction. One order for
the whole map cannot suit every junction: where one junction wants a
route above another, the next may want it below. So the map is drawn in
tiers, from tier 0 up, and each route of a tier is drawn in one pass.
This is not from the cited papers either. It was worked out for this
project.

Tier 0 holds the lanes on every edge, and every piece that ends in its
junction. A route that passes through a junction has its connectors
there in one tier. If a lane of another route ends in the junction, that
tier is above tier 0. So a lane end is never drawn over a passing route,
where it would show as a cut in that route. The tier is also one above
the highest route under it that it crosses there. Routes that do not
cross share a tier, so a map needs as many tiers as its busiest junction
and no more: three or four on a dense trail network.

Which of two routes that cross at a junction is under the other is read
at that junction. Where a route crosses a group of lanes that turn
together, it is drawn above the whole group or below it. Drawn between
them, it would pass over one lane of the group and under the next. At a
fork, the branch that turns more goes over, as described below. Where
the junction prefers neither route, the order for the whole map decides,
which is also described below.

A junction's tiers are read from the graph and its lane orders, never
from a layout. So a junction has the same tiers at every zoom, at every
lane size, and in every viewport, and no route pops above another as the
map zooms. The exception is a junction that changes shape: nodes joined
by an edge too short to draw at a zoom are one junction at that zoom,
with tiers of its own. There, the connectors can cross differently from
the paths they stand for, and the tiers do not see that crossing.

A lane has to be in its route's tier before it reaches the junction. A
connector swings wide of its lanes, so a piece of another route in a
lower tier can lie over the last of a lane. So the last stretch of a
lane next to a junction its route passes is drawn in the route's tier
there. The stretch is two lane spacings long and at most half the lane.
It is never shorter than the round end of a connector's casing reaches
back along the lane. Where a lane of another leg of the junction runs
beside it at a narrow angle, under it at the junction and over it
farther back, the stretch runs on until the two are clear of each other,
up to eight lane spacings. Past that, they are two paths side by side,
and they change places where the stretch ends.

The lane is cut square where the stretch begins. Both parts hold the
same two corners at the cut, so no pixel of it is drawn twice or left
out. The cut leans a tenth of the half width into the upper part, so the
upper part's casing begins under its own fill. A joint between a lane
and a connector in another tier is cut the same way, on the miter of
the two, in place of two round ends: a round end would reach back over
the piece in the lower tier. A lane with open gaps between its dashes,
or a dotted one, is not cut in two. Its pattern and its ends are worked
out over the whole lane, so it stays in tier 0 and changes tier where it
meets its connector.

A casing wider than the gap between two lanes lies over the edge of the
lane drawn first. Along a lane that is its neighbor's casing over its
own edge. In a stretch that is above the neighbor, it is the other way
round, and the line between the two lanes would step sideways at the
cut. So such a stretch is narrowed at its cut by the width of that
overlap, on the neighbor's side, and widens to its full width at the
junction. The line between the two lanes then crosses over along the
stretch. A highlighted route is drawn over every other, so its stretches
keep their width.

Within a tier, and wherever a junction prefers neither of two routes,
one order for the whole map decides. It is the order that would go wrong
least if it were the only rule, by three counts. A route can be drawn
between the lanes of a group it crosses. A lane that ends at a junction
can be drawn over a route that passes it. And a fork can be drawn with
the wrong branch on top. The order is the one that costs least by these
three counts.

The order is worked out once, from the graph and its lane orders. It does
not read the layout, so it too is the same at every zoom, at every lane
size, and in every viewport.

A bundle can fork with its routes on both branches, as where a course
passes a junction twice: once straight on and once turning. Each lane's
one branch then crosses the other branch of the lanes beside it, and no
lane ends there to settle which is on top. A route's branch is not drawn
between the lanes it crosses, and the branch that turns more is drawn
above the straighter one it crosses. So the turning bundle stays whole
and nested, and the straighter lanes end against it. How much a branch
turns is read over the first 24 px of each leg at zoom 16, not from its
first segment: a path often has a vertex a few meters from the junction.
If the first segments and the legs past them disagree on which branch
leaves on which side, no turn is preferred there.

The search adds up what an order costs. A route drawn between the lanes
it crosses costs the most, once for every place it happens. A lane end
drawn over a route on another edge at its node costs far less, once for
every such end and route. A fork crossing drawn with the straighter
branch on top costs less than half a lane end. The order of the routes
that cross at one junction is found by the same search, with the costs
of that junction alone and no lane ends, as the tiers keep every lane
end under the routes that pass it.

A lane end does not always count in full. An edge that is short on
screen is merged into a junction, or is too small to read, and its lane
ends with it. So a lane end counts by the share of the zooms from 9 to
19 at which its edge is at least 12 px long. An edge that long at zoom 9
counts in full, and one shorter than that at zoom 19 does not count. The
edge's length is its length on the ground, so no lane size enters the
order. A loop and a dead-end edge are never merged, and their lane ends
count in full.

Orders that cost the same are settled in turn by three things. The route
with more lane ends under other routes is drawn first. Then the longer
route is drawn first, so a long route lies under a short loop. The route
id comes last. So numbering the same routes another way does not change
what is drawn, unless it changes the lane order itself.

Routes that never meet ask nothing of each other, so the routes are split
into sets with no crossing, fork, or lane end between one set and
another, and each set is searched on its own. The search weighs every
order of a set of up to 16 routes, and it doubles with every route. A
larger set is put in order in two steps. The routes that cross groups
are put right first, by the same exact search. Then each route in turn
moves to the place that lowers the cost most, until no move lowers it.
On sets small enough to check, the two steps find the same order as the
exact search. If more than 16 routes all cross groups of each other, the
first step is left out for them, and some can stay woven.

Dash patterns are computed per fragment from a per-vertex distance along
the route, with the phase carried through junctions. Dots are geometry
instead, one quad per dot at the same positions along the route. A dot
computed per fragment is only a disc where the ribbon is straight.

A dash or dot with no color between it and the next is cased in its own
shape: the casing pass is cut to the same pattern as the fill. A round
dash and a dot grow with the casing's wider ribbon. A butt or square dash
is also lengthened by the casing width at each end, or its casing would
stop flush with the dash and cover only its sides.

A dashed lane with open gaps ends as its dashes do. A round cap drawn as a
fan has one distance along the route over its whole area, so it would fill
with whatever the pattern holds at that one point. Instead the cap is a
quad, and the vertices of the cap and of the path near the end carry their
place from the end where a normal would be. They also all give the end's
distance along the route as their own. So the fragment shader knows where
the end falls in the pattern, the same for every fragment, and how far each
fragment lies from it.

Lane pieces meet end to end at every junction. Pieces of one look of a
route that meet at a point, where the route's distance runs on from one to
the other, carry one pattern and form a run. The two outer ends of a run
are where the pattern stops: the end of the route, or the point where the
lane's look changes. Ends that meet where the distance does not run on, as
where a loop closes on its start, are two such ends. Where a route forks,
each branch forms a run of its own with the pieces before the fork, so a
branch that ends just inside a dash leaves that dash out while the other
branch draws it.

At some forks two branches leave the end of one lane along the same line
before they part, and the route's distance runs down one branch and up the
other. Their patterns do not fit each other there. Each branch would draw
its own dashes over ground the other also covers, and two dashes that
overlap at an angle show as one shape with odd corners. So the branch that
the distance does not carry on into from the lane gives way. Its pattern
starts a short way inside its end, beyond the last point at which one of
its dashes would touch a dash of another branch or of the lane. Two dashes
touch where their fills come within one casing width of each other. A dash
that start cuts is closed there, as at any end. Only the pattern gives way:
the lane keeps its geometry, so a highlight's solid passes and a hit test
are whole. The start lies at most about half a lane width less than the
ribbon's coded stretch from the fork (18 px for a 7 px lane), and nothing
further along the branches is read. If both branches carry the distance
on, their dashes fall at the same places and part as the branches do, and
neither gives way. This step is not from the cited papers; it was worked
out for this project.

Which dashes a run draws is decided when the mesh is built, once per dash.
A dash is drawn if enough of it lies between the run's two ends: half a
lane width, or half the dash for a shorter dash. Less than that would be a
sliver of casing. A dash an outer end cuts is closed there in its own
shape, casing included. A dash that would begin past the end is not begun,
so none of its cap or casing reaches back in.

The shader does not decide this, because it cannot do so consistently. A
fragment knows one end of its piece, and a value interpolated across a
triangle differs in its last bits from the same value in the next
triangle, more so on a long route, on a pitched map, or on the globe. A
choice made by comparing such a value with a threshold flips from pixel to
pixel wherever the two are nearly equal. So the tessellator passes the
decision in the vertices as small whole numbers, which survive the
interpolation exactly. They tell the shader which point of each dash to
compare with which threshold, and the two are chosen so that no dash has
that point near the threshold: the middle of a dash against an end that
falls in a gap, the inner end of a dash against an end that cuts it, and
the middle of a gap as the limit toward the run's other end. At a joint
inside a run both pieces know the dashes on both sides of it, since a
dash's cap and casing reach across. Each piece draws up to half a pixel
past the joint, so no seam shows where the two meet at an angle.

No vertex is added to the path for this, except in the straight run of a
segment that reaches from near an end to more than 72 px from it. The cut
is at least 12 px from the vertex nearer the end and 16 px from the other.
A lane with a `dashColor` keeps round fan caps, since its gaps are filled.

A dash fade dissolves the pattern of the last build into the new one. It
uses the new mesh alone. Each vertex of a dashed lane gets a second
distance along, read from the nearest point on the last build's lane of
the same route. The search reaches 24 px and is bucketed in a grid. Two
small tie-breakers settle where passes of a route cross, or meet at a loop
seam with distances far apart: a penalty for a segment running across the
vertex's line, and one per pixel between the segment's distance along and
the one expected from the vertex's own. The fragment shader computes both
patterns and mixes them over the fade. The decisions in the vertices are
for the new pattern only. Of the last build's pattern, every dash that
reaches inside an end is drawn, closed where the pattern stops, so a dash
that build left out shows as a sliver for the length of the fade. Dots are drawn as ribbon-cut dots
for the length of a fade, since a quad can't carry two positions. The
mixing is the idea behind MapLibre's own dash cross-fade between zooms.
The phase read is not from the cited papers and was worked out for this
project.

## References

1. Hannah Bast, Patrick Brosi, Sabine Storandt. Efficient Generation of
   Geographically Accurate Transit Maps. ACM Transactions on Spatial
   Algorithms and Systems 5(4), article 25, 2019.
   https://doi.org/10.1145/3337790 (preprint: https://arxiv.org/abs/1710.02226)
2. Patrick Brosi. Automated Generation of Transit Maps. PhD thesis,
   University of Freiburg, 2022.
   https://ad-publications.cs.uni-freiburg.de/theses/PhD_Thesis_Patrick_Brosi.pdf
3. Marc Benkert, Martin Nöllenburg, Takeaki Uno, Alexander Wolff.
   Minimizing Intra-Edge Crossings in Wiring Diagrams and Public
   Transportation Maps. Graph Drawing 2006, LNCS 4372, pp. 270-281.
   https://doi.org/10.1007/978-3-540-70904-6_27
4. Michael A. Bekos, Michael Kaufmann, Katerina Potika, Antonios Symvonis.
   Line Crossing Minimization on Metro Maps. Graph Drawing 2007, LNCS 4875,
   pp. 231-242. https://doi.org/10.1007/978-3-540-77537-9_24
5. Martin Fink, Sergey Pupyrev. Metro-Line Crossing Minimization: Hardness,
   Approximations, and Tractable Cases. Graph Drawing 2013.
   https://arxiv.org/abs/1306.2079
6. MapLibre GL JS, line bucket and line shaders (BSD-3-Clause).
   https://github.com/maplibre/maplibre-gl-js
7. LOOM, the software suite behind [1] and [2]. Patrick Brosi, Hannah
   Bast, Sabine Storandt, University of Freiburg. GPL-3.0.
   https://github.com/ad-freiburg/loom
   Its design was studied for the topology, ordering, and rendering
   stages, and the parallel-offset connectors and merged junctions of
   section 4 follow its renderer's construction. No code was used.
8. QGIS LOOM Transit Map Generator. Transport for Cairo, 2026. GPL-3.0.
   https://github.com/transportforcairo/loom_qgis
   A QGIS front end for LOOM, reviewed for how the pipeline is used in
   practice and which parameters it exposes.

Further reading: Wu, Niedermann, Takahashi, Roberts, Nöllenburg. A Survey
on Transit Map Layout. Computer Graphics Forum 39(3), 2020.
https://doi.org/10.1111/cgf.14030
