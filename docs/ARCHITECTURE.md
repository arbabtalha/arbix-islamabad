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
3.2 m with alternating shade and a hairline slab edge, then a flat roof. Storey banding gives
scale at walking distance without manufacturing window geometry that the data does not contain.
The batch is capped by triangle budget and the cap is reported, not hidden.

### 4.4 Roads and water

Road centrelines become ribbons of the class's mapped width, laid on the terrain with a small
lift and polygon offset so they never z-fight. Junctions overlap flat, which reads correctly at
a shallow angle. Water surfaces are triangulated polygons with a two-octave world-space ripple
driven by a uniform, disabled entirely on the low preset.

### 4.5 Camera and control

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
