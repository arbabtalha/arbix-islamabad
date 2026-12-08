# Cipher Islamabad 3D

A playable browser exploration game of Islamabad, built from real geographic data. Walk the
streets, fly over the Margalla foothills, and find the landmarks — the terrain is NASA SRTM
elevation and the city is OpenStreetMap geometry, not a hand-drawn approximation.

**Play it:** https://arbabtalha.github.io/arbix-islamabad/

---

## What is actually in it

| | |
| --- | --- |
| **Buildings** | 4,856 mapped footprints placed in the play window, extruded with per-storey banding |
| **Roads** | 33,650 clipped segments, 4,484 km of mapped centreline, drawn at their class width |
| **Terrain** | SRTM 1 arc-second at a 22 m grid, no vertical exaggeration, plus a 90 m shell out to the skyline |
| **Trees** | 28,244 instanced positions, placed only where there is no road, water or building |
| **Water** | 128 mapped bodies including the assembled Rawal Lake multipolygon |
| **Landmarks** | 8 real OSM entities with real positions, elevations and discovery cards |
| **Tiles** | 132 streamable tiles of 950 m with LOD and eviction |

Every count above comes from `data/manifests/world.json`, written by the build that produced the
published tiles.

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
