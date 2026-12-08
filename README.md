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
npm run dev          # http://localhost:5173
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

What has actually been run:

- `npm run typecheck`, `npm test` (20 tests, including three that assert every generated surface
  faces `+Y`) and `python -m pytest tests/test_pipeline.py` (8 tests pinning the frame sign, the
  surface winding, multipolygon lake assembly and the landmark source labels) all pass.
- `npm run build` passes locally and in CI.
- The deploy workflow ran end to end from `main`: world built from the Geofabrik extract and SRTM,
  app built, artefact verified, Pages deployed.
- The published site was fetched and served the app, its `assets/index-*.js`, its data manifest and
  its tiles. The manifest served reported the `generatedAt` timestamp of that build.
- The world was checked visually during development by rendering the built app headlessly at
  street level, from the air, over Rawal Lake and over Faisal Mosque, which is how three winding
  bugs and a too-dark lighting rig were found.

What has **not** been run: an interactive frame-rate measurement on real hardware. The frame
counters in the screenshots came from a software rasteriser (SwiftShader), so they are a lower
bound and are not quoted anywhere as performance figures. The quality presets were set from
triangle and draw-call budgets, not from a measured profile.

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
