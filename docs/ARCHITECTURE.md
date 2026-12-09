# Architecture

Cipher Islamabad 3D is two programs in one repository:

1. **A Python build pipeline** that turns public geographic data into a compact, streamable
   world (JSON tiles plus a manifest).
2. **A static TypeScript/Three.js game** that streams those tiles in the browser. It has no
   server, no database and no API key.

Nothing in the browser invents geography. If the pipeline did not measure it or OpenStreetMap
did not map it, it is not in the world.

---

## 1. Repository layout

```
config/islamabad.json      coverage, projection, tiling, landmark bounds
pipeline/download.py       raw data acquisition (Geofabrik PBF → JSON layers, SRTM DEM)
pipeline/process.py        geometry → local metres → per-tile JSON + manifest
scripts/build-world.py     runs both stages in order
app/                       the game (Vite + TypeScript + Three.js)
app/public/data/           the published world: manifest, terrain, context, tiles/
docs/                      this documentation
.github/workflows/         deploy (build world + app + publish) and tests
```

`data/raw/` holds the downloads and is git-ignored. The published world (`app/public/data/`) is
committed, so a deploy does not depend on a third-party service being up.

---

## 2. The coordinate frame

This is the single most important convention in the codebase, because getting it wrong puts the
whole city in the wrong place (and it did, twice, during development).

| Stage | Frame |
| --- | --- |
| Source | WGS84 lon/lat (EPSG:4326) |
| Intermediate | UTM zone 43N (EPSG:32643), metres |
| Runtime | Local metres about an origin, **+x east, +z south, +y up** |

The origin is `73.0468° E, 33.6937° N`, which is UTM `318967.8 E, 3729907.1 N`.
The conversion is:

```python
def local(lon, lat):
    east, north = to_utm.transform(lon, lat)
    return east - ox, oz - north      # note: z is inverted, south is +z
```

Because `+z` points south, a triangle that is counter-clockwise in the `(x, z)` plane has a
**downward** world normal. `app/src/buildings/BuildingBatch.ts` documents this and normalises
every triangulated surface to face `+Y`; the roads, water and roofs all go through code that
depends on it. See §6.

Vertical: heights are metres above sea level with the EGM96 geoid undulation removed
(`GEOID_UNDULATION_M = 50.2` m at Islamabad), so a ground height in the HUD matches the
published elevation of the place.

---

## 3. The pipeline

### 3.1 Acquisition

`pipeline/download.py --source pbf` downloads the Geofabrik Pakistan extract (~159 MB) and scans
it with `pyosmium`, keeping only the keys the world uses. Two details matter:

- **The extract is read twice.** Multipolygon lakes keep their geometry on *untagged* outer
  ways and their tags on the relation. The first pass collects relation members; the second
  keeps those ways so a lake can be assembled at all. Before this, every large water body in
  the city was silently missing.
- Nodes carry locations (`locations=True`) so ways can be resolved without a second index.

SRTM 1 arc-second tiles come from the AWS Open Data `elevation-tiles-prod` bucket, two files,
cached between builds.

`--source overpass` exists as a fallback. It was **not** reliable: the public Overpass instance
returned HTTP 502 for the road query repeatedly, which is why the PBF path is the default.

### 3.2 Processing

`pipeline/process.py` does, in order:

1. Builds the terrain grids — a 22 m play grid and a 90 m context shell that reaches the
   Margalla skyline.
2. Resolves the eight landmarks against OSM entities (§3.3).
3. Collects water (ways **and** assembled multipolygon relations), then buildings, then roads,
   then land cover and trees. Each stage avoids what the earlier stages claimed, so a tree is
   never inside a lake and a road is never inside a footprint.
4. Clips everything to the tile grid, writes one JSON file per tile, and writes `manifest.json`
   with counts, bounds, landmark list and per-tile feature counts.

Every feature carries the rule that produced it: `heightSource` on buildings, `kind` on roads,
`source` on landmarks. Nothing is a bare number with no provenance.

### 3.3 Landmark matching

Landmarks are editorial entries, not coordinates. `LANDMARK_SPEC` lists, for each landmark, the
names OSM might use, the feature types that are acceptable, and the card text with its reference
class. The resolver scores candidates in a pool of landmark nodes plus named areas:

- exact name match `+6`, other name match `0`
- an acceptable feature type (from `FEATURE_KEYS`) `+4`
- has a `name` tag `+2`
- penalty `−5` for POIs named *after* a place (police station, bus stop, school, bank …)
- penalty `−2` for names containing "stop" or "station"

A candidate scoring zero or less is rejected and the landmark is **skipped**, with a log line,
rather than placed somewhere plausible-looking but wrong. The match, its score, the matched OSM
name and the ground height are all written into the manifest so the choice can be audited.

---

## 4. The runtime

```
main.ts            boot, quality detection, error surface
engine/Game.ts     ownership of everything, the frame loop, mode switching
world/TileManager  streaming: load, attach, evict
buildings/         batched walls + roofs
roads/             road ribbons, water surfaces
vegetation/        instanced trees
terrain/           play mesh, horizon shell, bilinear sampler
player/            walking controller, fly camera, input
physics/           collision field
landmarks/         models and discovery
ui/                HUD, menus, minimap, settings
```

### 4.1 Streaming

The world is 154 tiles of 950 m. `TileManager` keeps a ring of tiles around the focus point,
sized by the quality preset (`maxTiles` 20–48), loads them with a small concurrency limit,
attaches their meshes, and evicts tiles outside a larger hysteresis radius. Eviction frees
geometry and materials. A tile that fails to load is logged and skipped, never faked.

The tile key is derived from `focusPosition`, so walking, flying and the attract camera all
stream from the same code path.

### 4.2 Terrain

`TerrainSampler` performs the bilinear lookup used by the renderer, the player, the prop
placement and the collision field. There is exactly one definition of "the ground height here",
which is why nothing floats and nothing sinks.

`TerrainMesh` displaces a plane with that sampler, so the mesh and the sampler cannot disagree.
`Horizon` renders the coarse context grid outside the play window and skips any quad inside it,
so the two meshes never fight.

Ground colour is computed per vertex from height, slope and two scales of deterministic noise
(broad patches, then a grain about the size of a car). No texture atlas is invented; the tint
is a material response to real geometry.

### 4.3 Buildings

OSM footprints are extruded with a shared batched builder: walls split into per-storey strips of
3.2 m with alternating shade and a hairline slab edge, then a roof. Recessed window openings are
derived deterministically from footprint bays and documented storeys; the renderer does not invent
heights or random facade details. The batch is capped by a triangle budget and the cap is reported,
not hidden.

Roofs are geometry, built from the footprint and the documented top (`height`, `heightSource`),
never from a random number:

* **Slab lip** — a 0.35 m overhang whose visible top face *is* the roofline at the documented
  top; the lip hangs 0.16 m **downward**, so the roof never adds height the data does not have.
* **Parapet (کنارہ)** — for flat roofs, a 0.35 m-wide ring 0.6 m high, inset from the facade.
  It is a roof part, not a storey, and the only thing above the documented top.
* **Shallow pitch (ہلکی ڈھلوان)** — a shallow cone (0.9 m rise) from the slab eave to a single
  apex, drawn only where the data allows it: a four-corner footprint, **no** mapped
  `height`/`building:levels` (so the box was flat *by assumption*), a domestic footprint area
  (25–240 m²), and a footprint kind OSM uses for houses (`house`, `detached`,
  `semidetached_house`, `hut`). `yes` — 95% of this city — is deliberately excluded: the tag
  does not claim a pitched roof. In today's published world 21 of 5,010 buildings qualify; the
  count is reported in the build record, never padded.

Every new roof surface is wound through a helper that recomputes the face normal and checks it
against the direction it must face (up for decks and caps, outward for fascia, inward for parapet
inner faces, down for slab undersides), so a mis-read OSM ring direction cannot produce a black or
invisible roof. The per-tile triangle cost rises from ~370k to ~711k across the 154 published
tiles; the busiest tile is 56,091 triangles, well inside the 420,000 cap, and no building was
dropped.

**Windows are geometry.** Each wall bay (one footprint edge) is cut into floor-height strips by
the same documented storeys the extrusion uses, and one opening is centred in each strip:
width = 45% of the bay clamped to 1.1–3.4 m, sill 0.9 m, clear height 1.5 m, glass plane 0.14 m
behind the facade. Piers, spandrels, sill, head and two jambs are all separate triangles in the
same merged geometry — the wall is not a plane with a shader pattern on it. Rules that keep it
honest:

* bays shorter than 4 m stay solid (4,267 such bays in the published world), and corners are
  never in a bay, so no window floats on a corner;
* upper floors are glazed only when `heightSource` is `tag:*` or `estimate:type`; where it is
  `estimate:context` — a neighbouring median, not this building's height — only the ground floor
  is glazed;
* jambs and returns use the wall tint (frame), the pane is the only dark material, so a 12.6 cm
  recess cannot render as a black hole.

With windows the 154 published tiles total 2.04 M triangles (from 0.71 M), the busiest tile is
167,007 (02_05, 492 buildings), and nothing is dropped by the 420,000 cap. Window geometry is the
dominant cost, so it is the first thing to give back if the cap is ever lowered: set
`windows.minBay` higher, or build with `maxTriangles` per tile.

**Balconies and ledges** are gated the same way. A balcony appears only on a footprint kind OSM
uses for multi-storey homes (`apartments`, `residential`, `hostel`) that has **at least three
documented storeys** — a blank `yes` building never gets one, for the same reason it never gets a
pitched roof. Where it applies, one balcony per storey from floor 2 up (never the ground floor,
where it would be a plinth; capped at 4) hangs on the widest window bay so corners never cut it:
a slab, an underside, a fascia, a railing with two returns and a cap, and two brackets down the
wall. A **sill ledge** sits under every window the building actually received, and a string
course caps every 4th floor; both project only 7 cm, so they read as bands rather than shelves,
and they are safe on any footprint because they never cross an opening. Published world: 179
balconies and 73,767 ledges; all 154 tiles total 2.48 M triangles, busiest tile 203,979, still
nothing dropped.

**Ground land cover** is drawn from the same classification the trees are placed from. The
pipeline reads `leisure=park`, `landuse=grass`, `natural=wood`, `natural=scrub`,
`leisure=pitch`, `landuse=cemetery` and friends for both ways and multipolygon relations, clips
each polygon to every tile it touches (with a 40 m overlap so the two tiles can stitch), and
publishes `{rings: [outer, ...holes], kind}`. Holes are kept: a pond inside a lawn stays a hole.
A walkable surface over 2,000 m² additionally gets **one mapped path** — the long axis of the
polygon's own minimum-area rectangle through its centroid, kept 2 m off the boundary — so a park
has a way through it without anyone inventing a trail network.

The app drapes each polygon on the **rendered terrain mesh**, not on the bilinear field:
`sampler.triangleHeightAt` reproduces the plane of the `PlaneGeometry` triangle under any point.
On the Margalla slopes the bilinear field and the visible mesh disagree by up to 4.8 m, so a
cover lifted off the field alone sinks under the hill in one half of every cell; with the mesh's
own triangles the discrepancy is 0 (verified against a real `PlaneGeometry` in
`app/tests/terrain.test.ts`). The cover itself is cut at the terrain's cell edges **only where
the cell folds** (its four corner heights more than 1 m off one plane, scaled by tilt), and a
folding cell's pieces are also cut on the cell's own diagonal — a flat lawn stays two triangles,
a hillside wood is subdivided until each piece is exactly one flat mesh face. Draw order is one merged mesh per tile plus one for the paths, both with a polygon offset
below the roads' lift, so a road across a lawn still wins.

Published world: 172 land-cover features in 63 of 154 tiles (grass 85, forest 66, scrub 11,
cemetery 10; no park or pitch tag exists in this extract), 336,297 triangles in total — the
largest single tile is 63,510 (`07_08`, the 10.8 km² forest on the slope), still far inside the
420,000 cap. A 2 m interior sample of every feature in `07_02` finds **0.000 % uncovered**: the
cover is closed, and its winding is oriented +Y per triangle (a first cut emitted 7,396
back-facing triangles, which read as white slivers in the depth test). Note that the current revision of
`public/data/tiles` was published before the per-tile clip existed; the renderer clips rings to
its own tile box, so those pre-fix polygons cannot paint their neighbours, but re-running the
pipeline with the new writer is what puts the missing relations' parks into the tiles.

**Terrain drape correction:** Earlier, `BuildingBatch` and `RoadNetwork` sampled `heightAt`,
the bilinear field, while the viewer sees the terrain's flat `PlaneGeometry` triangles. Both now
sample `sampler.triangleHeightAt` (the rendered mesh). A building takes the **highest point under
the whole footprint**, so no corner of a hillside building sinks into the slope. Measured on the
published city across all 5,010 footprints, bilinear and mesh differ by at most **0.47 m** (mean
0.07 m) at building corners — the 4.8 m figure belongs to land cover on the Margalla slopes, not
to buildings, whose footprints are small enough to stay inside one or two terrain cells. Roads
needed adaptive subdivision as well; see §4.4.

### 4.4 Roads and water

Road centrelines become ribbons of the class's mapped width, laid on the terrain with a small
lift (`LIFT = 0.45 m`) and polygon offset so they never z-fight. Junctions overlap flat, which
reads correctly at a shallow angle.

Ribbon geometry samples `triangleHeightAt`, the plane of the terrain **mesh** triangle the eye
actually sees, not the bilinear field: on the Margalla slopes the two disagree — bilinear is a
smooth interpolation of the same four corner heights, while the mesh is two flat triangles per
22 m cell, and the ground crosses the diagonal. Measured on the published city with the old
bilinear code, the terrain poked through the road surface at **3.07 %** of ribbon samples, worst
**18.29 m**.

Long segments are subdivided only where the ground demands it (`adaptiveSteps`): the segment is
tried whole first, then split into n = 1, 2, 3 … pieces until every emitted triangle's plane is
within `ROAD_DRAPE_TOL_M = 0.4 m` of the terrain under it — the same order as the lift, so a
smaller deviation is physically invisible. **The probe samples the two triangles the ribbon is
actually emitted as**, not the quad's bilinear plane; the quad diagonal (A→C) is nearly the whole
segment on a long way, so two 364 m edges are anchored at their own corners and the quad's centre
can look flat while the triangle is metres off. That mistake cost 191 % extra triangles before it
was caught. Cuts are capped at `ROAD_STEP_M = 12 m`.

With both fixes the terrain pokes through the road at **0.062 %** of samples, worst **2.03 m**
(a single 2 m-wide dirt path crossing a terrain-cell diagonal, where no flat panel can help), at
**+34 %** road triangles (432,460 → 578,136). Road junctions still overlap rather than being
stitched; that reads as a junction at a shallow angle, and stitching a slope would not.

Water surfaces are triangulated polygons with a two-octave world-space ripple driven by a
uniform, disabled entirely on the low preset.

### 4.5 Walls and gates

OSM `barrier=*` ways (and `man_made=wall`) become swept walls, fences and hedges standing on the
terrain. The processor classifies each way into the same two families the renderer uses:

- **area barriers** — `wall`, `city_wall`, `retaining_wall`, `wall_and_tree_row`, `fence`, `hedge`,
  `ditch`: mapped lines rendered as swept wall/fence/hedge geometry at the mapped or documented
  default height.
- **point barriers** — `gate`, `bollard`, `lift_gate`, `swing_gate`, `jersey_barrier`: a short bar
  along the mapped line. These are capped at **1.1 m** and never become a fence, because a road
  with mapped bollards must not turn into a walled corridor.

Height is the mapped `height` (or `wall:height`) when present, otherwise the kind's documented
default — `wall` 2.2 m, `city_wall` 2.6, `retaining_wall` 1.4, `wall_and_tree_row` 2.4, `fence`
1.8, `hedge` 1.5, `ditch` 0.8; point bars 0.9–1.1 m. **Nothing is randomised.** The measured data
is sparse: in the play area 34 barrier ways carry only 2 height tags, so on today's extract almost
every wall is drawn at a default. That is a documented guess and the report says so.

Each panel is swept as a box: two side faces plus a coping, six triangles per segment, with the
foot following `triangleHeightAt` and a 0.25 m embed so no gap opens on a slope. **Long mapped
runs are subdivided** at `SEGMENT_STEP_M = 32 m`: an OSM wall can be 600 m of gentle slope, and
sweeping it as one level-topped panel made a 5 m wall stand 16 m tall at the downhill end (this
was a real bug caught before the item was reported, and there is now a test that pins it).

A mapped gate cuts a **3 m gap** in the wall it sits on. The gate's midpoint is projected onto the
wall's line; if it lands within 12 m the wall is split at that point. Two layouts occur on the
ground and both are handled: a gate *inside* a wall way, and a gate drawn as its **own short way
that butts onto the wall's end** (the published data has this: `wall 4813.36,0 → 4750,0` with
`gate 4816.61,0 → 4817.5,0` continuing the same line). A strict "inside the wall" test threw every
real gate away and drew every wall shut; the end case now cuts inward from the end. A gate further
than 12 m from any wall opens nothing, which is correct — most of the mapped gates in this extract
are standalone neighborhood gates in open ground.

Per tile the geometry is batched into at most three meshes — `hedge`, `wall`, `gate` — with
`DoubleSide`, `polygonOffset −2` and shadows on. Triangles: **25,428** across 60 tiles,
max 1,632 (`11_03`), max 2 meshes per tile. These additions are visual only for now: walking
collision still blocks on building footprints and does not yet block on barrier geometry.

### 4.6 Camera and control

Three modes: `attract` (scripted flyover for the title screen), `walk` (pointer-lock or touch
look, gravity, collision, jump) and `fly` (free 6-DoF). Switching modes preserves position so
you never lose your place. Touch controls are first class: a virtual stick, drag-to-look, and
dedicated run/jump/fly buttons.

---

## 5. Quality presets

| | low | medium | high |
| --- | --- | --- | --- |
| render scale (pixel ratio) | 1 | 1.5, device capped | 2, device capped |
| shadows | off | 1024, 260 m | 2048, 520 m |
| `maxTiles` | 20 | 34 | 48 |
| buildings drawn to | 900 m | 1600 m | 2600 m |
| trees drawn to | 520 m | 900 m | 1400 m |
| water ripple | off | on | on |
| antialias | off | on | on |

The preset is chosen from `navigator.hardwareConcurrency`, `navigator.deviceMemory` and the
unmasked renderer string (software rasterisers and old mobile GPUs drop to low), then overridable
in settings and persisted. These numbers are triage from draw-call and triangle budgets, not from a
profile on real hardware — the development harness rendered through SwiftShader, whose frame times
say nothing useful about a real GPU.

---

## 6. Bugs worth remembering

These were real defects found by rendering the built city headlessly and comparing what the data
said with what the screen showed. They are documented because each one is a trap that could
return:

- **Sign-flipped `z`.** The first `local()` returned `north − oz`, mirroring the whole city
  north–south. Every landmark overlay disagreed with its own coordinates.
- **Nested ring arrays.** The pipeline emitted `rings` as a list of ring-sets; the renderer
  expected `rings[0]` to be the outer ring. Buildings silently did not exist. The data contract
  is now documented in `app/src/data/types.ts`.
- **Backwards winding.** Road quads were clockwise seen from above while their normals pointed
  up, so the GPU culled every one of them. Water and roofs had the mirror-image defect: the
  ear-clipper emits `(x, z)`-counter-clockwise triangles, which face *down* in a frame where
  `+z` is south. `triangulateRing` now returns `+Y`-facing triangles unconditionally.
- **Missing relations.** Untagged outer ways were discarded during extraction, so no
  multipolygon lake could ever be assembled.

A geometry defect like this is invisible in unit tests and obvious in a screenshot, which is why
the repo has a headless render check.
