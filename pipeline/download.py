#!/usr/bin/env python3
"""
Download stage for Cipher Islamabad 3D.

Runs on a machine with open internet (this is what the GitHub Actions data workflow is for).
It fetches only what the world needs, from sources whose licences allow redistribution of the
derived geometry:

  * OpenStreetMap via the Overpass API  — building footprints, roads, water, land cover,
    landmark nodes. Licence: ODbL 1.0. Attribution and share-alike on the derived database.
  * SRTM 1 arc-second HGT tiles via the AWS Open Data elevation-tiles-prod bucket
    (NASA/USGS). Public domain.

Raw downloads land in data/raw (git-ignored). Nothing here is committed as raw data.

Usage:
    python3 pipeline/download.py --config config/islamabad.json [--overpass URL ...]
"""

from __future__ import annotations

import argparse
import gzip
import json
import math
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "data" / "raw"

USER_AGENT = (
    "CipherIslamabad3D/1.0 (open-data city model; contact: repository owner) "
    "python-urllib"
)

DEFAULT_OVERPASS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
]

# Every OSM key the world uses, fetched in three passes so a single failure is recoverable.
QUERIES = {
    "buildings": """
[out:json][timeout:{timeout}];
(
  way["building"]({s},{w},{n},{e});
);
out tags geom;
""",
    "roads": """
[out:json][timeout:{timeout}];
(
  way["highway"]({s},{w},{n},{e});
);
out tags geom;
""",
    "water": """
[out:json][timeout:{timeout}];
(
  way["natural"="water"]({s},{w},{n},{e});
  relation["natural"="water"]({s},{w},{n},{e});
  way["waterway"~"river|canal|stream"]({s},{w},{n},{e});
  way["landuse"="reservoir"]({s},{w},{n},{e});
);
out tags geom;
""",
    "landcover": """
[out:json][timeout:{timeout}];
(
  way["landuse"~"forest|grass|meadow|recreation_ground|cemetery|village_green"]({s},{w},{n},{e});
  way["natural"~"wood|scrub|grassland|heath"]({s},{w},{n},{e});
  way["leisure"~"park|garden|pitch|golf_course"]({s},{w},{n},{e});
  relation["natural"="wood"]({s},{w},{n},{e});
  relation["leisure"="park"]({s},{w},{n},{e});
);
out tags geom;
""",
    "landmarks": """
[out:json][timeout:{timeout}];
(
  nwr["name"~"Faisal Mosque|Shah Faisal|Pakistan Monument|Daman-e-Koh|Rawal Lake|Blue Area|Jinnah Avenue|Shakarparian|Lake View Park|Aabpara|Centaurus|Margalla|Saidpur"]({s},{w},{n},{e});
);
out tags center;
""",
}

DEM_URL = "https://s3.amazonaws.com/elevation-tiles-prod/skadi/{ns}/{tile}.hgt.gz"


LOG_PATH = ROOT / "pipeline-output.txt"


def log(msg: str) -> None:
    print(msg, flush=True)
    try:
        with LOG_PATH.open("a", encoding="utf-8") as fh:
            fh.write(msg + "\n")
    except OSError:
        pass


def http_post(url: str, data: bytes, timeout: int = 240, retries: int = 3) -> bytes:
    last: Exception | None = None
    for attempt in range(1, retries + 1):
        try:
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
        except Exception as exc:  # noqa: BLE001 - we want to retry on anything transport-level
            last = exc
            wait = min(30, 3 * attempt)
            log(f"  ! {url} attempt {attempt}/{retries} failed: {exc}; retrying in {wait}s")
            time.sleep(wait)
    raise RuntimeError(f"Overpass request failed after {retries} attempts: {last}")


def http_get(url: str, timeout: int = 300, retries: int = 3) -> bytes:
    last: Exception | None = None
    for attempt in range(1, retries + 1):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=timeout) as res:
                return res.read()
        except urllib.error.HTTPError as exc:
            if exc.code in (403, 404):
                raise
            last = exc
        except Exception as exc:  # noqa: BLE001
            last = exc
        wait = min(30, 4 * attempt)
        log(f"  ! GET {url} attempt {attempt}/{retries} failed: {last}; retrying in {wait}s")
        time.sleep(wait)
    raise RuntimeError(f"Download failed: {url}: {last}")


def fetch_overpass(name: str, query: str, endpoints: list[str], out: Path, timeout: int) -> dict:
    body = urllib.parse.urlencode({"data": query}).encode()
    errors: list[str] = []
    for ep in endpoints:
        log(f"  Overpass ({name}) -> {ep}")
        try:
            raw = http_post(ep, body, timeout=timeout + 60)
            payload = json.loads(raw)
            elements = payload.get("elements", [])
            log(f"  got {len(elements)} elements ({len(raw)} bytes)")
            if not elements:
                errors.append(f"{ep}: empty response")
                continue
            out.parent.mkdir(parents=True, exist_ok=True)
            out.write_bytes(raw)
            return payload
        except Exception as exc:  # noqa: BLE001
            errors.append(f"{ep}: {exc}")
            log(f"  ! {ep} failed: {exc}")
    raise SystemExit(f"All Overpass endpoints failed for {name}: {errors}")


def dem_tiles_for(bounds: dict) -> list[str]:
    """SRTM tiles are 1°×1° named by their south-west corner."""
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
        ns = tile[:3]
        target = out_dir / f"{tile}.hgt"
        if target.exists() and target.stat().st_size > 25_000_000:
            log(f"  DEM {tile}: cached")
            got.append(tile)
            continue
        url = DEM_URL.format(ns=ns, tile=tile)
        log(f"  DEM {tile} <- {url}")
        raw = http_get(url)
        data = gzip.decompress(raw)
        # 3601 x 3601 int16 big-endian = 25,930,802 bytes for SRTM1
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
    ap.add_argument("--timeout", type=int, default=180)
    ap.add_argument("--only", nargs="*", default=None, help="subset of queries to run")
    args = ap.parse_args()

    LOG_PATH.write_text("", encoding="utf-8")
    cfg = json.loads(Path(args.config).read_text())
    area = cfg["coverage"]["contextArea"]
    b = {"south": area["south"], "west": area["west"], "north": area["north"], "east": area["east"]}
    endpoints = args.overpass if args.overpass is not None else DEFAULT_OVERPASS
    RAW.mkdir(parents=True, exist_ok=True)

    log("== Overpass ==")
    for name, tpl in QUERIES.items():
        if args.only and name not in args.only:
            continue
        query = tpl.format(timeout=args.timeout, s=b["south"], w=b["west"], n=b["north"], e=b["east"])
        fetch_overpass(name, query, endpoints, RAW / f"osm-{name}.json", args.timeout)

    if not args.skip_dem:
        log("== SRTM 1 arc-second ==")
        tiles = download_dem(b, RAW / "dem")
        (RAW / "dem-tiles.json").write_text(json.dumps(tiles, indent=2))

    log("download stage complete")


if __name__ == "__main__":
    sys.exit(main())
