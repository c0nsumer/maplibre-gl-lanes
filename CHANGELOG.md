# Changelog

All notable changes to maplibre-gl-lanes are recorded here. The format
follows Keep a Changelog, and the project uses semantic versioning.

## 1.12.0 - 2026-12-31

### Changed

- What is drawn over what is now settled at each junction. The map is
  drawn in tiers: the lanes and every lane end first, then the routes
  that pass through each junction, over the lane ends there and over the
  routes they cross. One order for the whole map could not suit every
  junction, so a lane end was drawn over a passing route at some of them
  and showed as a cut in it. That no longer happens. Where two routes
  cross, which is on top is read at that junction: a route is not drawn
  between the lanes of a group it crosses, and at a fork the branch that
  turns more goes over.
- A junction keeps the same tiers at every zoom, lane size, and viewport,
  as `Layout.drawOrder` did and still does. The exception is a junction
  beside an edge too short to draw at a zoom: the nodes at its two ends
  are one junction at that zoom, with tiers of its own. `drawOrder` now
  orders the routes within a tier and decides wherever a junction
  prefers neither of two routes.
- A lane changes tier on a short stretch of its own next to the junction,
  cut square against the rest of the lane. Where the casing is wider than
  the gap between two lanes, such a stretch is narrowed at its cut by the
  overlap, so the line between the two lanes does not step there.
- The layer draws a route once for each tier it has pieces in, so it
  makes about three times the draw calls on a dense network. See
  "The draw" in `docs/performance.md` for what that costs on a phone.
- Where a route has pieces in more than one tier, the layer keeps the
  casing of an upper piece off the route's own fill below it, and blends
  two translucent pieces of the route once. To do so it names the route
  of each pixel in a stencil buffer of its own offscreen buffer. So a
  look with a casing is now drawn into the offscreen buffer on such a
  map, and laid on the map once, as a translucent look already was.
  MapLibre's stencil buffer is still never written.
- With the layer's `opacity` below 1, a highlight's `dim`, and `bright`
  edges together, a bright lane is a little lighter where a dimmed piece
  of its route from a later tier lies over it. The bright fill has no
  casing under it on that stretch.

### Added

- `LanePath.tier`, `liftStart`, `liftEnd`, `trimStart` and `trimEnd` say
  which tier a path is drawn in, and which stretch of a lane goes up to
  its route's tier at a junction. They are optional and absent on most
  paths. Code that draws `Layout.paths` itself can ignore them and draw
  each route in `drawOrder`, as before.

## 1.11.0 - 2026-12-30

### Changed

- `GraphEdge.direction` is typed `Map<string, 1 | -1 | 0>`, where it was
  `Map<string, number>`. It never held another value. An `arrowsFor`
  callback written in TypeScript can return `edge.direction.get(route)`
  as its `direction` with no cast, once it has ruled out `undefined`.
  Code that assigns `edge.direction` to a `Map<string, number>` of its
  own no longer type checks. The built JavaScript is the same.
- The drawing order is now one order for the graph, the same at every
  zoom, lane size, and viewport. It was chosen again at each zoom from
  the lane ends the layout had at that zoom, so near-equal orders traded
  places and a route could pop above another as the map zoomed.
  `Layout.drawOrder` holds the same order in every layout of a graph.
- Every route that meets another is now put in order by the search. Only
  the routes that crossed a group of lanes were searched, and the rest
  were sorted by how many of their lanes ended under a bundle. Fewer
  lane ends are drawn over a passing route.
- A lane end counts for less in the search when its edge is short, as a
  short edge is merged into a junction at most zooms.
- Routes that the costs leave equal are ordered by their length before
  their ids, so numbering the same routes another way does not change
  what is drawn.

### Fixed

- Where a bundle forks and its routes take both branches, the drawing
  order no longer falls to the route ids. Each lane's straight branch
  crosses the turns of the lanes outside it, and nothing said which was
  on top, so the same data drew a clean turn or a tangled one depending
  on its ids. The branch that turns more is now drawn above the
  straighter one it crosses, and no route's branch is drawn between the
  lanes it crosses. The turning bundle stays whole, and the straighter
  lanes end against it.
- The search for the drawing order counts every place a route is drawn
  between the lanes it crosses, and every lane end drawn over a route.
  It counted each once per set of routes, however many nodes it happened
  at.
- A map with more than 16 routes to put in order is searched in parts.
  The routes are split into sets that never meet. A set of more than 16
  is put in order by moving one route at a time. One search held every
  route, and gave up past 16.
- Route ids that hold a comma can no longer make the drawing order go
  stale after the lanes are ordered again.

Most maps draw their routes in a different order than before. The lane
geometry is unchanged.

## 1.10.0 - 2026-12-29

### Added

- `rideProperty` in `LineGraphOptions` makes a route directed: its
  features say in which order and direction they are ridden, as a race
  course does. A directed route has one lane on a path, as any route has.
  Its legs join in riding order, and its direction on an edge is that of
  its ride: `0` where it is ridden both ways. `LineGraph` holds each
  directed route's ride in `rides`. A graph with no directed route is
  built as before.
- Direction arrows, drawn by the layer on its lanes. The caller decides
  them: `arrowsFor` says for each edge whether it has arrows, which way
  they point (or both ways in turn), and whether the row is centered on
  the edge's lanes or sits on one route's lane. `arrows` sets their
  color, halo, spacing, size, and shape: one outline or several, so an
  arrowhead can have pieces and holes. `setArrows` and `setArrowsFor`
  change them without rebuilding the lanes, and `getArrows` lists the
  arrows placed. Arrows are off by default.
- `GraphEdge.drawn`: which way the features on a one-way, `reversible`,
  or `alternating` path are drawn along the edge.

### Changed

- Where `onewayProperty` is `reversible` or `alternating`, an edge ends
  where a route's features meet head on, so each piece keeps its own
  direction. Such a path is still not one-way for the joins.

## 1.9.0 - 2026-12-25

### Changed

- A dashed lane with no `dashColor` is cased dash by dash, as a dotted
  lane is cased dot by dot. The casing runs along the sides and across the
  ends of each dash, for every `dashCap`, and the gaps stay open to the
  map. The solid casing that ran under the whole pattern showed through
  the gaps as a line. The casing takes its width from each end of the gap,
  so the dashes keep their length. If the gap between two dashes, caps
  included, is no wider than two casing widths, the casing closes it. A
  lane with a `dashColor` keeps its solid casing. With an opaque casing
  and layer, setting `dashColor` to the casing color brings the solid line
  back. With a translucent one it does not: the gaps come out darker than
  the casing's rim. Every one-color dashed lane with a casing draws
  differently.
- The leading end of a butt or square dash has the same soft edge as its
  trailing end. It was cut half a pixel harder.
- The fragment shader is compiled in variants, and a draw binds the
  smallest one that serves it, so a solid lane no longer runs the dash
  pattern's code. This matters on a software rasterizer, which runs both
  sides of a shader branch. Up to five programs are compiled per
  projection, each when a frame first needs it, where there was one.

### Fixed

- `dashCap: 'square'` draws square caps. Each end of a dash reaches half
  a lane width into the gap, as MapLibre's `line-cap` does and as
  `'round'` already did. It drew the same as `'butt'` before. A square
  dash is now one lane width longer and its gap one lane width shorter,
  so a gap of one lane width or less closes. To keep the old look, use
  `'butt'`.
- A dashed lane with open gaps ends as its dashes do. Where a route ends,
  or one piece of it meets the next at a junction, the lane drew a round
  cap in whatever the pattern held at that point: a round bulge past a butt
  dash, or half a dash at the very start of a route. The pattern now runs
  through a junction with no cap. Where it stops, at the end of a route or
  where the lane's look changes, a dash the end cuts is closed there in its
  own shape, with its casing. A dash that would begin past the end is not
  drawn, and neither is one with less than half a lane width inside the
  end. A lane with a `dashColor` keeps its round caps.
- Where a dashed route with open gaps forks and two branches leave the
  fork along the same line, the pattern of the branch that turns off
  starts beyond the point where its dashes would touch a dash of the
  other branch. The two branches each drew a dash on the same ground, and
  the pair showed as one misshapen dash.
## 1.8.0 - 2026-12-09

### Changed

- A single lane holds a sharp corner to its path. A bend over 60 degrees
  was rounded by a fillet sized for a bundle, which moved a lone lane up
  to ~4 px inside the corner and could skip a narrow spur altogether. The
  lane now stays within 1.5 px of the path's vertex there, as it does at a
  gentle bend, so a marker drawn on the path sits on the lane. Bundles of
  two or more lanes, and turns across a node, keep the full corner. Every
  map with sharp bends on single lanes draws a little differently.
- `buildLineGraph` throws a `RangeError` if `snapDegrees` is not a number
  above 0. At 0 the graph came out broken or empty with no error.
- `LaneLayer` throws a `TypeError` if `opacity`, `dashFade`, or `restDelay`
  is NaN, in the constructor and the setters. The lanes vanished with no
  error before. `setGraph` checks its argument as the constructor does.
- With `onewayProperty` set, an edge on a one-way path ends where a
  route's features meet head on or part ways, so each edge has one flow.
- A route whose merged pieces were drawn in opposite directions reports
  direction `0` on that edge. It reported the direction of whichever
  piece came first in the input.

### Fixed

- Where a route crosses a junction of merged edges by two short paths
  side by side, both are joined to the route's lanes. The longer one was
  drawn alone, as a stub a few pixels off the route.
- A one-way loop that leaves a node and returns to it is walked the way
  it flows. Its connectors could report travel against the loop.
- With `restBuild` on, a zoom that came to rest while a worker build was
  in flight gets its rest build. The map could stay on a mesh laid out
  for another zoom, with `restBuildPending()` false.
- A layer added again after `setStyle` or `map.remove` releases what its
  first add held. The mesh on screen froze.
- A dash fade under way keeps running if `setDashFade(0)` is called
  during it.
- On the globe, lane widths and spacing stay in pixels away from the
  map's center latitude. They were drawn too wide.
- On the globe with `cullMargin: 0`, the layer draws when a pole is in
  view. It drew nothing.
- The lanes keep their place in the depth order after 3D terrain is
  turned on and off again.
- `filterGraph` on a few routes of a much wider graph no longer costs
  precision at high zoom.
- `rgb()` and `rgba()` colors with a channel that is not a number are
  resolved as CSS would, in place of drawing a wrong color or nothing.
- The composite program's shaders are deleted once it is linked.
- The demo and the highlight example put route and trail names into the
  page as text, so a name holding markup or `&` no longer breaks the popup.
- `scripts/serve-examples.mjs` listens on 127.0.0.1 unless `HOST` says
  otherwise, and answers a malformed URL with a 400 in place of exiting.

## 1.7.0 - 2026-11-15

### Added

- `LaneLayer` takes a `restBuild` option. Once the zoom holds still (on
  `moveend`, or `restDelay` ms after the last `zoom` event, 60 by default),
  the layer builds for the zoom it came to rest at. Without it, a map
  resting inside the `zoomEpsilon` margin keeps a mesh built for another
  zoom, and its dashes stay stretched by up to ~1.4x, some more than their
  neighbors. `restBuildPending()` says whether such a build is still to
  come, for a consumer that refreshes once per gesture.
- `LaneLayer` takes a `dashFade` option, in ms, and `setDashFade(ms)`. When
  a build for another zoom lands, dashed lanes dissolve from the pattern on
  screen into the new one instead of jumping. Solid lanes are untouched.
  The default, `0`, snaps as before. The old pattern is read into the new
  mesh in the worker, so the render thread only uploads it.
- `LaneBuildInfo.timings` gains `fadeMs` and `fadeReadMs`.

With both options off, nothing changes: the layer adds no map listeners,
and its worker keeps nothing extra.

## 1.6.0 - 2026-11-14

### Added

- `buildLineGraph` takes a `onewayProperty` option naming the feature
  property that marks a path as one-way. Where a route meets a node on
  one-way paths, a leg that leaves the node now joins one that arrives,
  even where a leg leaving the other way is straighter. Without it, a
  route that rides straight through a T on one lap and turns on another
  could be drawn turning between the two legs that leave the node. `yes`,
  `true`, `1`, and `-1` count as one-way; `reversible` does not. Each
  route's features must run in its direction of travel on those paths.
  Graphs built without the option are unchanged.

## 1.5.0 - 2026-11-13

### Changed

- A connector is now cut at each node it crosses, one piece per edge it lies
  along, and each piece carries the edge on its side of the node: its
  `edge`, its per-edge look, its highlight under `bright`, its `queryLane`
  hit, and its `laneFeatures` feature. A connector used to belong whole to
  the edge it arrived from. So that edge's look, highlight, and feature ran
  a node front's length past the node, onto an edge that may have another
  name or rating, and the next edge's lane started that far short of it.
  `laneFeatures` and `Layout.paths` now hold more connector pieces. Each
  piece of one connector keeps its `node` and `between`, and the pieces
  follow each other end to start. The drawn geometry is unchanged.

## 1.4.1 - 2026-11-07

### Fixed

- A lane turning on its own through a switchback junction now reaches the
  node. The curve between its two cut ends stayed close to both legs while
  passing the apex by up to two lanes, so a trail that ended at that node, a
  spur into the apex, stopped short of the lane it joins. Where the curve
  would not cover the node, the lane follows the line and rounds the node by
  the corner radius, as the same bend inside an edge is rounded. Bundles are
  unchanged.

## 1.4.0 - 2026-11-01

### Changed

- Centerlines are rounded with fillets at every bend instead of a
  Catmull-Rom spline through the vertices. A lane drawn on its own now
  stays within 1.5 px of its path at every zoom; the spline bowed up to 8
  px off a path mapped with sparse vertices at z18, which put the lane
  beside one-way markers drawn on the same line. Corners sharper than 60
  degrees are rounded by 1.5 lane pitches as before. Under a bundle the
  rounding may go a quarter of the bundle's half width off the path, as the
  simplification already does.
- The connectors of one bundle leave a cut in the direction the bundle
  arrives there, read off the centerline, rather than each in the direction
  of its own lane's last vertices. The inside lane of a tight hook could
  point its connector across its neighbor's.

## 1.3.0 - 2026-10-02

### Changed

- Layouts at overview zooms are faster, by up to about a sixth at z9 to
  z11.
- The layer no longer waits on the GPU in every frame to read its depth or
  to check for a lost context, so a frame takes less of the main thread.

### Fixed

- Lanes stay sharp at high zoom for a network that crosses lon 0 or the
  equator, such as one in London. They wobbled from z16 and broke up by
  z20.
- An opaque fill layer above the lane layer now covers the lanes, with
  every look. A translucent casing, `opacity` below 1 and a highlight's
  `dim` are drawn into an offscreen buffer of the layer's own and laid on
  the map once, so the marks that blend them once per pixel never touch
  the map's depth buffer. Blended pixels of those looks can differ from
  before by up to 3 of 255 from the 8-bit buffer in between.
- A lane no longer shoots a spike far across the map at low zoom. On a
  twisty trail whose hairpins shrink to a fraction of a pixel, the inside
  corner of a bend could land kilometers away.
- Every route now draws at every zoom. At overview zooms, a route whose
  edges had all merged into one junction drew nothing, and parts of routes
  came and went between zooms: a branch joined to a merged edge at the end
  a route entered it by, and a loop inside a merged junction, were left
  out. A loop or a ring the mapped line itself makes is now kept at every
  zoom. Loop removal cut it as if the lane offset had made it, which also
  shortcut some hairpin lanes at z13 to z16.
- Dashes no longer jump when the map pans. The dash phase was read off the
  pieces the viewport had built, so a lane outside the view counted its
  edge's length instead of its own. It is now read off every piece of the
  route once per zoom. A connector that joins a branch to its trunk, or a
  loop end to its stem, now carries the phase on instead of starting it
  over. A dashed route makes the first build at a zoom cost more (see
  docs/performance.md).
- While the map zooms between rebuilds, a lane no longer bends off its
  path where it was cut to remove a loop.
- After `setGraph`, `laneFeatures` and `queryLane` no longer mix the old
  layout with the new graph's edges, and the old lanes stay in place
  until the new ones are drawn.
- `laneFeaturesAsync` no longer returns an answer laid out before a
  `setSizes` or `setLaneStyle` call.
- Without a worker, `setLaneStyle` with the same function now reads the
  callback again, as documented.
- A route ending over parallel edges no longer loses one of its pieces
  when the layer rebuilds at the same zoom.
- Lane, casing and highlight colors written as `oklch()`, `lab()`,
  `color()` or `color-mix()` no longer draw gray.
- A lane that turns left and nearly reverses now has a round tip, not a
  square one.
- More than four lane layers on a page no longer resend their graphs to
  the worker as they take turns rebuilding.

## 1.2.0 - 2026-09-30

### Added

- `HighlightStyle.bright` keeps the lanes on some graph edges at full
  opacity while a highlight dims the rest. Use it to show a path picked
  off the highlighted route. Those lanes get no halo and no outline,
  and keep their place in the drawing order. A translucent casing stays
  blended once where a bright lane meets a dimmed piece of its own route.

### Fixed

- A lane below full opacity, through `setOpacity` or a highlight's `dim`,
  no longer shows bright spots at its joints. Its pieces overlap there, and
  each overlap was blended twice. The fill is now blended once per pixel,
  as a translucent casing already was. On a two-color dashed lane, the dash
  color no longer shows through the dashes.
- A highlight's `dim` now applies wherever the map is. Before, it stopped
  when no highlighted route was in the area last built, such as after
  panning away from the route.

## 1.1.0 - 2026-09-30

### Changed

- Lane ordering runs a second pass that removes routes swapping sides
  while running together. The first pass could not remove them, and on a
  dense network it left a dozen. Lane orders change on existing maps
  where that happened. A stored snapshot keeps its old order until the map
  is solved again. The second pass adds between a few percent and an
  eighth to a solve, and the speedups below more than make up for it.
- A connector follows the mapped path where a corner or curve would leave
  it by more than one lane, which happened at low zoom where a path bends
  inside the cut-back of a bundle.
- The drawing order no longer weaves a route through a group of lanes it
  crosses. Maps without such a crossing keep their order.
- Faster: a cold layout of a zoom takes about a quarter less, its mesh a
  fifth less, a lane ordering a fifth less and the graph build a seventh
  less than without the speedups, measured in Node on the RAMBA network of
  trailmaps.app. With the second ordering pass included, a lane ordering
  of the RAMBA fixture still takes about a sixth less than in 1.0.0. The
  speedups change no output: every lane, connector and mesh is the same to
  the last bit as without them. `scripts/layout-dump.ts` is the check.
  On an iPhone 16 the graph build of that network takes a third less than
  in 1.0.0 and on a Pixel 8 a quarter less; a lane ordering there, second
  pass included, takes about as long as in 1.0.0.

### Added

- `scripts/exact-order.py` proves the best possible lane order of a
  network with an exact solver, for checking the solver. It is a
  development tool that needs Python and OR-Tools; the library does not
  depend on it.
- Measurement scripts, described in `docs/performance.md`:
  `scripts/bench-startup.ts` times the graph build and the lane ordering
  in Node, `scripts/order-probe.js` times the lane ordering on a device,
  and `scripts/pixel-trace.mjs` records a performance trace from an
  Android phone. `scripts/device-probe.js` now tags every frame over
  32 ms with the motion it fell in.

### Fixed

- The demo's native line-offset baseline draws dashed and dotted routes
  as dashed and dotted lines, so the comparison with the lanes is only
  about the lanes. Its stats fit the panel.

## 1.0.0 - 2026-09-27

The first release. Nothing was published before it, so there is no
upgrade to describe.

### Added

- `buildLineGraph` builds a line graph from GeoJSON routes and finds the
  paths they share. `filterGraph` hides routes without rebuilding it.
- `orderLanes` and `orderLanesAsync` order the lanes of every bundle to
  keep crossings low. The async form runs in a worker. `stabilizeLanes`
  shifts bundles sideways so lanes do not jump where a route joins or
  leaves. A lane that runs alone eases back onto its path after the
  junction, and ends on the path where its route ends.
- `snapshotLaneOrders`, `applyLaneOrders` and `seedFromSnapshot` cache a
  lane order between sessions.
- `LaneLayer` is a MapLibre custom layer that draws the lanes at a
  constant pixel spacing at every zoom. It supports the mercator and globe
  projections.
- Lane looks: solid, dashed and dotted lanes, a dash underlay color, a
  casing, and a `laneStyle` hook that styles a lane by the properties of
  the path under it. A translucent casing blends once where casings
  overlap.
- `setHighlight` highlights one or more routes with a halo, an outline
  and a dim for the rest.
- `queryLane` hit-tests a screen point. `laneFeatures` and
  `laneFeaturesAsync` return the drawn lanes as GeoJSON, for labels and
  arrows in ordinary MapLibre layers.
- Short edges merge into their junctions at low zoom, and routes cross a
  merged junction on one continuous lane.
- A hairpin narrower than its bundle is opened to fit it. `openFolds:
  false` turns that off.
- Layout rebuilds run in a worker, and pieces that depend only on the
  zoom are kept between rebuilds.
- `layoutAtZoom` and `LayoutCache` expose the layout core without
  MapLibre.
- ESM and script-tag builds with type declarations, six examples, and
  documentation of the API, the algorithms and the measured performance.
