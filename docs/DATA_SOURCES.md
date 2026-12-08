# Data sources

Every geographic fact in Cipher Islamabad 3D comes from one of the two sources below, plus the
landmark descriptions and documented assumptions listed at the end. Nothing about Islamabad's
streets, buildings or hills was written from memory.

Date checked: 8 December 2026.

---

## 1. OpenStreetMap — geometry

| | |
| --- | --- |
| **Official site** | https://www.openstreetmap.org |
| **Documentation** | https://wiki.openstreetmap.org/wiki/Overpass_API |
| **Endpoint used** | `https://download.geofabrik.de/asia/pakistan-latest.osm.pbf` (Geofabrik daily extract of OSM, 159 MB, read with `pyosmium`). An Overpass path exists in `pipeline/download.py --source overpass`, but the public instance returned HTTP 502 for the road query repeatedly during development, so the extract is the default. |
| **Data provided** | building footprints and tags, road centrelines with `highway` class, water bodies and waterways, land cover (forest, scrub, park, grass, cemetery, pitch), landmark positions |
| **Licence** | Open Database Licence 1.0 (ODbL) — https://opendatacommons.org/licenses/odbl/1-0/ |
| **Attribution** | "© OpenStreetMap contributors" — shown in the game's About panel and in this repository |
| **Share-alike** | The derived database (the tile files in `app/public/data`) is offered under the ODbL. Redistribution is permitted with attribution. |
| **Authentication** | None for the volumes used. Overpass is public and rate-limited per IP. |
| **Rate limits** | Geofabrik asks for polite use; one 159 MB download per build, cached between runs. Under the Overpass fallback the pipeline issues five bounded queries with three retries and exponential backoff. |
| **Coverage** | The context box in `config/islamabad.json`: 72.96–73.20° E, 33.61–33.80° N. The playable window inside it is 73.018–73.148° E, 33.676–33.760° N. |
| **Integrated and tested** | Yes. Counts per build are recorded in `data/manifests/world.json` and reported in the workflow summary. The last verified build placed 5,010 footprints, 36,335 road segments carrying 1,539 km of centreline, 130 water bodies and 95,573 trees in 154 tiles. |
| **Known gap** | Large lakes in OSM are multipolygon *relations* whose outer ways carry no tags. The extractor keeps those member ways explicitly and assembles the relation; without that step every sizable lake in the city disappears, which is a bug this project shipped once and now guards with a log line and `tests/test_pipeline.py`. |

### What OSM does not tell us, and what we do instead

| Missing | Documented fallback |
| --- | --- |
| Building height | `height` tag → `building:levels` × 3.2 m → type default from the table in `pipeline/process.py`. Each building stores which rule fired, and the count per rule is in the build record. |
| Road width | `width` tag → `lanes` × 3.35 m → class default from the same file. |
| Roof shape | Flat roofs. OSM `roof:shape` is not used for geometry, so no roof is invented. |
| Water surface elevation | Median of the SRTM elevation sampled along the mapped shoreline at ~25 m spacing, minus 0.4 m, clamped so the surface never sits above the ground inside the body. For rivers the shoreline median is kept without that clamp. |
| Building interiors, balconies, individual windows | Not modelled. Facades are a material response, not per-window geometry. |

---

## 2. SRTM 1 arc-second — elevation

| | |
| --- | --- |
| **Dataset** | NASA Shuttle Radar Topography Mission, 1 arc-second global, version 3 |
| **Distribution used** | AWS Open Data `elevation-tiles-prod` bucket, `skadi/N33/N33E073.hgt.gz` and neighbours |
| **Documentation** | https://registry.opendata.aws/terrain-tiles/ and https://lpdaac.usgs.gov/products/srtmgl1v003/ |
| **Data provided** | 30 m elevation grid (1 arc-second ≈ 30.8 m at this latitude) used for the terrain mesh, water levels and landmark ground heights |
| **Licence** | Public domain (work of the US Government). No attribution required; credited anyway. |
| **Authentication** | None. Anonymous HTTPS. |
| **Limits** | Two tiles are downloaded per build, about 13 MB each compressed. Cached between builds. |
| **Coverage** | N33 E073 covers the whole window; N33 E072 is fetched for the western margin. |
| **Vertical datum** | EGM96 geoid heights, metres above sea level. The pipeline subtracts a 50.2 m geoid undulation for Islamabad (`GEOID_UNDULATION_M`) so a height in the HUD matches the published elevation of the place. |
| **Integrated and tested** | Yes. The terrain grid is 22 m and the relief across the window is recorded in the build record. |

### Projection

Raw coordinates are EPSG:4326. The pipeline transforms them with **EPSG:32643 (WGS 84 / UTM zone
43N)** and subtracts a local origin, giving metres with +x east, +z south and y up. The runtime uses
the same local frame through an equirectangular approximation — over an 8 km radius the difference
from the UTM transform is below the terrain sampling resolution, and this is stated in
`app/src/utils/geo.ts`. Vertical scale is never exaggerated.

---

## 3. Sources evaluated and not used

| Source | Why not |
| --- | --- |
| Google Photorealistic 3D Tiles | Requires a billing account and its terms do not permit redistributing derived geometry in a public repository. |
| Mapbox / Cesium ion terrain | Paid tiers, and the free tiers require an API key that would have to be embedded in a public site. Not used. |
| Copernicus DEM 30 m | Verified reachable and freely licensed, but SRTM is public domain and already covers the window, so a second DEM adds no accuracy at city scale. Recorded here for future use. |
| Microsoft/Google building footprints | Do not cover Pakistan. |
| geoboundaries.org ADM2 | Reachable, but the play window is defined by a documented bbox around the real landmarks rather than by an administrative boundary that does not follow the built-up area. |
| Sentinel-2 imagery, satellite basemaps | Licence and attribution for redisplay in a game would need per-provider review; the terrain reads better with a procedural ground material than with a low-resolution satellite drape. |

---

## 4. Landmark descriptions

Landmark positions are OSM entities. The one-sentence descriptions are written for this project and
carry a source label in the data file and in the game. Where a fact goes beyond OSM (construction
era, architect, minaret height) it is stated in `pipeline/process.py` in `LANDMARK_SPEC` with the
reference class, and the game shows that label beside the description.

---

## 5. Reproducing the world

```bash
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
python3 scripts/build-world.py
```

Or run the `Build world data` workflow, which does the same on a GitHub runner and commits the
processed tiles. Raw downloads land in `data/raw` and are git-ignored; the published world is the
`app/public/data` tree, a few megabytes.
