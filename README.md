# Cipher Islamabad 3D

A playable browser exploration game of Islamabad, built from real geographic data. Walk the
streets, fly over the Margalla foothills, and find the landmarks — the terrain is NASA SRTM
elevation and the city is OpenStreetMap geometry, not a hand-drawn approximation.

**Play it:** https://arbabtalha.github.io/arbix-islamabad/

---

## What is actually in it

| | |
| --- | --- |
| **Buildings** | 5,010 mapped footprints extruded at their documented heights, with per-storey banding |
| **Roads** | 36,335 clipped segments carrying 1,539 km of mapped centreline inside the play window, drawn at their class width |
| **Terrain** | SRTM 1 arc-second on a 22 m grid, no vertical exaggeration, plus a 90 m shell out to the skyline |
| **Trees** | 95,573 instanced positions, placed only where there is no road, water or building |
| **Water** | 130 mapped bodies, including the full mapped shoreline of Rawal Lake |
| **Landmarks** | 8 real OSM entities with real positions, elevations and discovery cards |
| **Tiles** | 154 streamable tiles of 950 m with LOD and eviction |

Every count above is read from the `stats` block of the manifest the live site serves — the world is
built from source in every deploy, so these are the numbers of the currently published city, not
estimates. The tile grid covers 13.3 km east–west by 10.45 km north–south (139 km²) of the capital;
the play window inside it is 73.018–73.148° E, 33.676–33.760° N.

Road length is the length of mapped centreline **inside the grid**, counted once per way. An earlier
version of this README quoted 4,990 km because the pipeline summed each way once per tile it
touched, with a half-tile margin; that is a geometry count, not a road count, and it was wrong by
about three times.

The renderer also adds rule-based roof geometry, recessed windows and data-gated balconies, plus
mapped ground cover and walls/gates. Roads and building bases now follow the rendered terrain
triangles instead of a separate smooth height interpolation. These details use documented OSM
attributes and deterministic geometry rules; they do not randomise or claim unknown building heights.

## Controls

| | |
| --- | --- |
| `W A S D` | move |
| mouse | look (click to lock, `Esc` to release) |
| `Shift` | run / boost |
| `Space` | jump / rise |
| `E` | inspect a landmark you are looking at |
| `M` | map |
| `F` | switch walking ↔ flying |
| `Esc` | pause and settings |

On a phone the game uses a virtual stick, drag-to-look and dedicated buttons, and lowers the
render scale automatically.

## Quick start

```bash
cd app
npm ci
npm run dev          # http://localhost:5173/arbix-islamabad/
```

The published world is committed under `app/public/data`, so the game runs without touching the
pipeline.

To rebuild the world from source data:

```bash
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
python3 scripts/build-world.py
```

A full rebuild downloads a 159 MB OpenStreetMap extract and two elevation tiles, then writes the
tile tree. About six minutes.

## How it works

- `pipeline/download.py` — Geofabrik PBF extract, scanned twice so multipolygon lakes can be
  assembled; SRTM tiles from AWS Open Data.
- `pipeline/process.py` — projects to UTM 43N, shifts to local metres (+x east, **+z south**),
  clips to a 950 m tile grid, and records where every number came from.
- `app/` — Vite + TypeScript + Three.js. Streams tiles, one sampler shared by the renderer, the
  player and collision so nothing floats.

## Verification

Checks run for this checkout:

- `npm run typecheck`, `npm test` (87 tests) and `.venv/bin/python -m pytest tests/test_pipeline.py -q`
  (16 tests) pass.
- `VITE_BASE=/arbix-islamabad/ npm run build` passes locally.
- The local Vite preview serves the game and the updated world manifest successfully.

Not yet run for this branch: the GitHub Pages deployment workflow or an interactive frame-rate
measurement on real hardware. The live site is updated only when these changes reach `main` and
the Pages workflow completes; the quality presets are based on geometry and draw-call budgets,
not on a measured hardware profile.

## Documentation

| Document | Contents |
| --- | --- |
| [`docs/DATA_SOURCES.md`](docs/DATA_SOURCES.md) | every source, its licence, endpoint, limits and its documented fallbacks |
| [`docs/ASSET_CREDITS.md`](docs/ASSET_CREDITS.md) | fonts, libraries, generated assets, and what was deliberately not used |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | coordinate frame, pipeline stages, runtime modules, quality presets, and the rendering bugs found by testing |
| [`docs/GAMEPLAY.md`](docs/GAMEPLAY.md) | controls, cameras, discovery, HUD, settings, and what the world does not contain |
| [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) | the deploy workflow, least-privilege permissions, local dev, failure modes |
| [`LICENSES`](LICENSES) | MIT for the code, ODbL for the derived map data, full texts |

## Credits

© OpenStreetMap contributors, ODbL 1.0. Elevation: NASA SRTM, public domain, via AWS Open Data.
Fonts: Antonio, Figtree and JetBrains Mono, all SIL OFL 1.1. Built with three.js (MIT).

## Licence

Code MIT — see [`LICENSE`](LICENSE). The world data in `app/public/data` is a Derived Database
under the ODbL; see [`LICENSES`](LICENSES).
