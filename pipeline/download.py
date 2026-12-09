#!/usr/bin/env python3
"""
Download stage for Cipher Islamabad 3D.

Runs on a machine with open internet (this is what the GitHub Actions data workflow is for).
It fetches only what the world needs, from sources whose licences allow redistribution of the
derived geometry:

  * OpenStreetMap via the Overpass API  — building footprints, roads, water, land cover,
    landmark nodes. Licence: ODbL 1.0.
  * SRTM 1 arc-second HGT tiles via the AWS Open Data elevation-tiles-prod bucket
    (NASA/USGS). Public domain.

Overpass is a shared public service, so this script is deliberately gentle:
  - heavy layers are split into a grid of sub-bboxes and merged, which keeps every single
    query small and cheap for the server,
  - requests rotate across three independent instances,
  - each layer has a deadline and backs off exponentially rather than hammering.

Raw downloads land in data/raw (git-ignored). Nothing here is committed as raw data.

Usage:
    python3 pipeline/download.py --config config/islamabad.json [--split 2] [--only roads]
"""

from __future__ import annotations

import argparse
import gzip
import json
import math
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "data" / "raw"
LOG_PATH = ROOT / "pipeline-output.txt"

USER_AGENT = "CipherIslamabad3D/1.0 (open-data city model; https://github.com/arbabtalha/arbix-islamabad)"

DEFAULT_OVERPASS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
]

QUERIES = {
    "buildings": """
[out:json][timeout:{timeout}][maxsize:1073741824];
way["building"]({s},{w},{n},{e});
out tags geom;
""",
    "roads": """
[out:json][timeout:{timeout}][maxsize:1073741824];
way["highway"]({s},{w},{n},{e});
out tags geom;
""",
    "water": """
[out:json][timeout:{timeout}][maxsize:1073741824];
(
  way["natural"="water"]({s},{w},{n},{e});
  relation["natural"="water"]({s},{w},{n},{e});
  way["waterway"~"^(river|canal|stream)$"]({s},{w},{n},{e});
  way["landuse"="reservoir"]({s},{w},{n},{e});
);
out tags geom;
""",
    "landcover": """
[out:json][timeout:{timeout}][maxsize:1073741824];
(
  way["landuse"~"^(forest|grass|meadow|recreation_ground|cemetery|village_green)$"]({s},{w},{n},{e});
  way["natural"~"^(wood|scrub|grassland|heath)$"]({s},{w},{n},{e});
  way["leisure"~"^(park|garden|pitch|golf_course)$"]({s},{w},{n},{e});
  relation["natural"="wood"]({s},{w},{n},{e});
  relation["leisure"="park"]({s},{w},{n},{e});
);
out tags geom;
""",
    "barriers": """
[out:json][timeout:{timeout}][maxsize:1073741824];
(
  way["barrier"]({s},{w},{n},{e});
  way["man_made"~"^(wall|dyke)$"]({s},{w},{n},{e});
);
out tags geom;
""",
    "landmarks": """
[out:json][timeout:{timeout}];
(
  nwr["name"~"Faisal|Monument|Daman|Rawal|Blue Area|Jinnah Avenue|Shakarparian|Lake View|Aabpara|Centaurus|Margalla|Saidpur|Faizabad|Korang"]({s},{w},{n},{e});
);
out tags center;
""",
}

DEM_URL = "https://s3.amazonaws.com/elevation-tiles-prod/skadi/{ns}/{tile}.hgt.gz"

# Authoritative bulk extract. One download, no rate limits, rebuilt daily by Geofabrik from the
# same OSM planet. Preferred over Overpass for the build; used with pyosmium to keep only the
# tags this world needs, inside the configured bbox.
GEOFABRIK_URL = "https://download.geofabrik.de/asia/pakistan-latest.osm.pbf"

# Layers heavy enough to warrant splitting the bbox into sub-queries.
SPLIT_LAYERS = {"buildings", "roads", "landcover", "water"}
# Barriers are a small layer (tens of ways), so they are fetched in one query.


def log(msg: str) -> None:
    print(msg, flush=True)
    try:
        with LOG_PATH.open("a", encoding="utf-8") as fh:
            fh.write(msg + "\n")
    except OSError:
        pass


def post_once(url: str, data: bytes, timeout: int) -> bytes:
    req = urllib.request.Request(
        url,
        data=data,
        headers={
            "User-Agent": USER_AGENT,
            "Content-Type": "application/x-www-form-urlencoded",
            "Accept": "application/json",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as res:
        return res.read()


def get_once(url: str, timeout: int) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=timeout) as res:
        return res.read()


def fetch_layer(name: str, template: str, bbox: dict, endpoints: list[str], timeout: int,
                deadline_s: int, split: int) -> dict:
    """Fetch one layer, splitting the bbox and rotating endpoints until the deadline."""
    started = time.time()
    merged: dict[tuple[str, int], dict] = {}
    boxes = sub_boxes(bbox, split if name in SPLIT_LAYERS else 1)
    attempts = 0
    errors: list[str] = []

    for bi, sub in enumerate(boxes, start=1):
        query = template.format(
            timeout=timeout, s=sub["south"], w=sub["west"], n=sub["north"], e=sub["east"]
        )
        body = urllib.parse.urlencode({"data": query}).encode()
        done = False
        while not done:
            if time.time() - started > deadline_s:
                raise SystemExit(
                    f"Overpass deadline ({deadline_s}s) exceeded fetching {name} "
                    f"(part {bi}/{len(boxes)}). Recent errors: {errors[-3:]}"
                )
            ep = endpoints[attempts % len(endpoints)]
            attempts += 1
            log(f"  {name} part {bi}/{len(boxes)} -> {ep}")
            try:
                raw = post_once(ep, body, timeout + 90)
                payload = json.loads(raw)
                els = payload.get("elements", [])
                for el in els:
                    key = (el.get("type", "?"), el.get("id", 0))
                    merged[key] = el
                log(f"    {len(els)} elements ({len(raw)} bytes), running total {len(merged)}")
                done = True
            except json.JSONDecodeError:
                errors.append(f"{ep}: non-JSON body {raw[:90]!r}")
                log(f"    ! non-JSON response from {ep}: {raw[:90]!r}")
            except urllib.error.HTTPError as exc:
                errors.append(f"{ep}: HTTP {exc.code}")
                log(f"    ! HTTP {exc.code} from {ep}")
            except Exception as exc:  # noqa: BLE001 - transport-level; retry
                errors.append(f"{ep}: {exc}")
                log(f"    ! {type(exc).__name__} from {ep}: {exc}")
            if not done:
                wait = min(40, 4 * attempts)
                log(f"    waiting {wait}s before the next attempt")
                time.sleep(wait)

    elements = list(merged.values())
    log(f"  {name}: {len(elements)} unique elements from {len(boxes)} sub-quer{'y' if len(boxes)==1 else 'ies'}")
    if not elements:
        raise SystemExit(f"Overpass returned no elements for {name}")
    return {"version": 0.6, "generator": "cipher-islamabad-download", "elements": elements}


KEEP_KEYS = (
    "building", "building:levels", "building:min_height", "height", "min_height", "levels",
    "highway", "lanes", "width", "name", "natural", "water", "waterway", "landuse", "leisure",
    "amenity", "tourism", "place", "ele", "wikidata", "religion", "man_made", "bridge", "tunnel",
    "type", "area", "covered", "intermittent", "reservoir_type",
    # walls, fences and gates: `barrier` is the class, `material` and `access` are the two
    # attributes the renderer can honestly use.
    "barrier", "material", "access", "wall:height",
)


def download_pbf(target: Path) -> Path:
    """Fetch the Pakistan extract once and cache it."""
    if target.exists() and target.stat().st_size > 50_000_000:
        log(f"  PBF cached: {target} ({target.stat().st_size / 1e6:.0f} MB)")
        return target
    target.parent.mkdir(parents=True, exist_ok=True)
    part = target.with_suffix(".pbf.part")
    log(f"  PBF <- {GEOFABRIK_URL}")
    last: Exception | None = None
    for attempt in range(1, 5):
        try:
            req = urllib.request.Request(GEOFABRIK_URL, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=900) as res, part.open("wb") as fh:
                while True:
                    chunk = res.read(4 * 1024 * 1024)
                    if not chunk:
                        break
                    fh.write(chunk)
            if part.stat().st_size < 50_000_000:
                raise RuntimeError(f"short download: {part.stat().st_size} bytes")
            part.replace(target)
            log(f"  PBF {target.stat().st_size / 1e6:.0f} MB")
            return target
        except Exception as exc:  # noqa: BLE001
            last = exc
            log(f"    ! attempt {attempt} failed: {exc}")
            time.sleep(6 * attempt)
    raise SystemExit(f"Geofabrik download failed: {last}")


def extract_from_pbf(pbf: Path, bbox: dict) -> dict[str, list[dict]]:
    """
    Pull the layers the world needs out of the extract, inside the bbox.

    Ways are kept when they carry a key the world uses. Relations are kept when they are a
    multipolygon water or wood/park area whose members are tagged; the processor merges their
    outer member ways.
    """
    import osmium  # imported here so --skip-osm does not need the dependency

    layer_of = {
        "building": "buildings",
        "highway": "roads",
        "water": "water",
        "waterway": "water",
        "landuse": "landcover",
        "natural": "landcover",
        "leisure": "landcover",
    }
    layers: dict[str, list[dict]] = {
        "buildings": [], "roads": [], "water": [], "landcover": [], "barriers": [], "landmarks": [],
    }

    def in_box(lat: float, lon: float) -> bool:
        return (
            bbox["south"] <= lat <= bbox["north"]
            and bbox["west"] <= lon <= bbox["east"]
        )

    # Multipolygon areas (every sizable lake in OSM is one) keep their geometry on untagged
    # outer ways and their tags on the relation. Those ways must be kept by id or the lake
    # arrives as a bag of untagged lines and the relation cannot be assembled.
    member_way_ids: set[int] = set()

    class Handler(osmium.SimpleHandler):
        def relation(self, r):  # noqa: ANN001, ANN201
            tags = {k: v for k, v in r.tags if k in KEEP_KEYS}
            outer = [
                m.ref for m in r.members
                if m.type == "w" and m.role == "outer"
            ]
            if not tags or not outer:
                return
            tags = dict(tags)
            tags["type"] = r.tags.get("type", "multipolygon")
            for ref in outer:
                member_way_ids.add(ref)
            layers["landmarks"].append(
                {
                    "type": "relation",
                    "id": r.id,
                    "tags": tags,
                    "members": [{"type": "way", "ref": ref, "role": "outer"} for ref in outer],
                }
            )

        def way(self, w):  # noqa: ANN001, ANN201
            tags = {k: v for k, v in w.tags if k in KEEP_KEYS}
            if not tags and w.id not in member_way_ids:
                return
            lat0 = lon0 = lat1 = lon1 = None
            coords: list[tuple[float, float]] = []
            try:
                for n in w.nodes:
                    lat, lon = n.location.lat, n.location.lon
                    if lat == 0 and lon == 0:
                        return  # location not resolved for this node
                    coords.append((lon, lat))
            except osmium.InvalidLocationError:
                return
            if len(coords) < 2:
                return
            lons = [c[0] for c in coords]
            lats = [c[1] for c in coords]
            lat0, lat1, lon0, lon1 = min(lats), max(lats), min(lons), max(lons)
            if lat1 < bbox["south"] or lat0 > bbox["north"] or lon1 < bbox["west"] or lon0 > bbox["east"]:
                return

            record = {
                "type": "way",
                "id": w.id,
                "tags": tags,
                "nodes": [n.ref for n in w.nodes],
                "geometry": [{"lat": round(la, 7), "lon": round(lo, 7)} for lo, la in coords],
                "center": {
                    "lat": round((lat0 + lat1) / 2, 7),
                    "lon": round((lon0 + lon1) / 2, 7),
                },
            }

            if "building" in tags:
                layers["buildings"].append(record)
            if "highway" in tags:
                layers["roads"].append(record)
            if "barrier" in tags or tags.get("man_made") in ("wall", "dyke"):
                layers["barriers"].append(record)
            if "natural" in tags and tags.get("natural") == "water":
                layers["water"].append(record)
            if "waterway" in tags or "landuse" in tags or ("natural" in tags and tags["natural"] != "water"):
                layers["landcover"].append(record)
            if "name" in tags and any(
                k in tags for k in ("amenity", "tourism", "place", "building", "leisure", "landuse", "natural")
            ):
                layers["landmarks"].append(
                    {k: record[k] for k in ("type", "id", "tags", "center")}
                )

        def node(self, n):  # noqa: ANN001, ANN201
            tags = {k: v for k, v in n.tags if k in KEEP_KEYS}
            if not tags or "name" not in tags:
                return
            if not n.location.valid():
                return
            if not in_box(n.location.lat, n.location.lon):
                return
            layers["landmarks"].append(
                {
                    "type": "node",
                    "id": n.id,
                    "tags": tags,
                    "lat": n.location.lat,
                    "lon": n.location.lon,
                }
            )

    log("  scanning the extract for multipolygon members (first pass)")
    Handler().apply_file(str(pbf), locations=True)
    first = {k: list(v) for k, v in layers.items()}
    # Second pass now that member_way_ids is known: rebuild from scratch so untagged outer
    # ways are kept. Cheap enough (one file read) and keeps the handler simple.
    layers = {k: [] for k in layers}
    member_way_ids.clear()
    for el in first["landmarks"]:
        if el.get("type") == "relation":
            for m in el.get("members", []):
                member_way_ids.add(m["ref"])
    log(f"  {len(member_way_ids)} multipolygon outer ways referenced")
    Handler().apply_file(str(pbf), locations=True)
    for name, els in layers.items():
        log(f"  {name}: {len(els)} elements")
    return layers


def sub_boxes(b: dict, split: int) -> list[dict]:
    split = max(1, split)
    out = []
    dlat = (b["north"] - b["south"]) / split
    dlon = (b["east"] - b["west"]) / split
    for i in range(split):
        for j in range(split):
            out.append(
                {
                    "south": round(b["south"] + i * dlat, 6),
                    "north": round(b["south"] + (i + 1) * dlat, 6),
                    "west": round(b["west"] + j * dlon, 6),
                    "east": round(b["west"] + (j + 1) * dlon, 6),
                }
            )
    return out


def dem_tiles_for(bounds: dict) -> list[str]:
    tiles = []
    for lat in range(math.floor(bounds["south"]), math.floor(bounds["north"]) + 1):
        for lon in range(math.floor(bounds["west"]), math.floor(bounds["east"]) + 1):
            ns = "N" if lat >= 0 else "S"
            ew = "E" if lon >= 0 else "W"
            tiles.append(f"{ns}{abs(lat):02d}{ew}{abs(lon):03d}")
    return sorted(set(tiles))


def download_dem(bounds: dict, out_dir: Path) -> list[str]:
    out_dir.mkdir(parents=True, exist_ok=True)
    got = []
    for tile in dem_tiles_for(bounds):
        target = out_dir / f"{tile}.hgt"
        if target.exists() and target.stat().st_size > 12_000_000:
            log(f"  DEM {tile}: cached ({target.stat().st_size} bytes)")
            got.append(tile)
            continue
        url = DEM_URL.format(ns=tile[:3], tile=tile)
        log(f"  DEM {tile} <- {url}")
        last: Exception | None = None
        for attempt in range(1, 5):
            try:
                data = gzip.decompress(get_once(url, 240))
                break
            except Exception as exc:  # noqa: BLE001
                last = exc
                log(f"    ! attempt {attempt} failed: {exc}")
                time.sleep(4 * attempt)
        else:
            raise SystemExit(f"DEM download failed for {tile}: {last}")
        if len(data) not in (3601 * 3601 * 2, 1201 * 1201 * 2):
            raise SystemExit(f"Unexpected HGT size for {tile}: {len(data)} bytes")
        target.write_bytes(data)
        log(f"  DEM {tile}: {len(data)} bytes")
        got.append(tile)
    return got


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", default=str(ROOT / "config" / "islamabad.json"))
    ap.add_argument("--overpass", nargs="*", default=None)
    ap.add_argument("--skip-dem", action="store_true")
    ap.add_argument("--timeout", type=int, default=120, help="per-query server timeout (s)")
    ap.add_argument("--deadline", type=int, default=900, help="per-layer deadline (s)")
    ap.add_argument("--split", type=int, default=2, help="sub-divide heavy layers into n×n boxes")
    ap.add_argument("--only", nargs="*", default=None)
    ap.add_argument("--source", choices=["pbf", "overpass"], default="pbf")
    args = ap.parse_args()

    LOG_PATH.write_text("", encoding="utf-8")
    cfg = json.loads(Path(args.config).read_text())
    area = cfg["coverage"]["contextArea"]
    b = {"south": area["south"], "west": area["west"], "north": area["north"], "east": area["east"]}
    endpoints = args.overpass if args.overpass is not None else DEFAULT_OVERPASS
    RAW.mkdir(parents=True, exist_ok=True)

    log(f"bbox {b}, source {args.source}, split {args.split}, timeout {args.timeout}s")
    if args.source == "pbf":
        log("== OpenStreetMap / Geofabrik extract ==")
        pbf = download_pbf(RAW / "pakistan-latest.osm.pbf")
        layers = extract_from_pbf(pbf, b)
        for name, els in layers.items():
            (RAW / f"osm-{name}.json").write_text(
                json.dumps({"version": 0.6, "generator": "cipher-pbf-extract", "elements": els})
            )
            log(f"  saved osm-{name}.json ({len(els)} elements)")
        for name in list(layers):
            if not layers[name]:
                raise SystemExit(f"extract produced no {name}; refusing to publish an empty layer")
    else:
        log("== OpenStreetMap / Overpass ==")
        for name, tpl in QUERIES.items():
            if args.only and name not in args.only:
                continue
            payload = fetch_layer(name, tpl, b, endpoints, args.timeout, args.deadline, args.split)
            (RAW / f"osm-{name}.json").write_text(json.dumps(payload))
            log(f"  saved osm-{name}.json")

    if not args.skip_dem:
        log("== SRTM 1 arc-second (AWS Open Data) ==")
        tiles = download_dem(b, RAW / "dem")
        (RAW / "dem-tiles.json").write_text(json.dumps(tiles, indent=2))

    log("download stage complete")


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception:
        import traceback
        log("DOWNLOAD FAILED\n" + traceback.format_exc())
        raise
