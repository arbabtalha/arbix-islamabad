#!/usr/bin/env python3
"""
One command that produces the game's world data from public sources.

    python3 scripts/build-world.py                # download (cached) + process
    python3 scripts/build-world.py --reuse-raw    # process what is already in data/raw
    python3 scripts/build-world.py --skip-dem     # Overpass only (fast iteration)

Raw downloads are cached in data/raw and are never committed. The processed output is small
enough to commit: app/public/data is the whole published world.
"""

from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PY = sys.executable


def run(cmd: list[str]) -> None:
    print(f"\n$ {' '.join(cmd)}", flush=True)
    started = time.time()
    proc = subprocess.run(cmd, cwd=ROOT)
    if proc.returncode != 0:
        raise SystemExit(f"command failed ({proc.returncode}): {' '.join(cmd)}")
    print(f"  done in {time.time() - started:.1f}s", flush=True)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--reuse-raw", action="store_true", help="skip the download stage")
    ap.add_argument("--skip-dem", action="store_true", help="skip the DEM download")
    ap.add_argument("--terrain-cell", default="22")
    ap.add_argument("--context-cell", default="90")
    args = ap.parse_args()

    if not args.reuse_raw:
        cmd = [PY, "pipeline/download.py"]
        if args.skip_dem:
            cmd.append("--skip-dem")
        run(cmd)
    else:
        raw = ROOT / "data" / "raw"
        if not raw.exists() or not any(raw.glob("osm-*.json")):
            raise SystemExit("--reuse-raw given but data/raw holds no OSM files")

    run([PY, "pipeline/process.py", "--terrain-cell", args.terrain_cell, "--context-cell", args.context_cell])

    # Copy the processed world into the app's static folder so a plain `vite build` ships it.
    src = ROOT / "app" / "public" / "data"
    print(f"\nworld data ready in {src.relative_to(ROOT)}")
    total = sum(p.stat().st_size for p in src.rglob('*') if p.is_file())
    print(f"  {len(list(src.rglob('*.json')))} json files, {total / 1024 / 1024:.1f} MB")


if __name__ == "__main__":
    main()
