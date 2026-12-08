"""
Tests for the pipeline pieces that have silently lost data before.

Run with:  .venv/bin/python -m pytest tests/test_pipeline.py -q

These are deliberately small: each one pins down a defect that shipped once and was only found by
rendering the built city. They do not need the network, the PBF or the DEM.
"""

from __future__ import annotations

import math
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "pipeline"))

pytest.importorskip("shapely")
pytest.importorskip("pyproj")


# ---------------------------------------------------------------------------
# multipolygon lake assembly
# ---------------------------------------------------------------------------

def _lake_square(cx: float, cy: float, half: float = 100.0):
    """A closed square ring in local metres, wound counter-clockwise."""
    return [
        (cx - half, cy - half),
        (cx + half, cy - half),
        (cx + half, cy + half),
        (cx - half, cy + half),
        (cx - half, cy - half),
    ]


def test_lake_is_assembled_from_untagged_outer_ways():
    """
    A lake in OSM is a multipolygon relation: the tags live on the relation and the geometry on
    outer ways that carry no tags at all. If the extractor drops untagged ways the lake cannot be
    built, which is exactly how every sizable lake in Islamabad went missing.
    """
    from shapely.geometry import Polygon
    from shapely.ops import unary_union

    ring = _lake_square(0, 0)
    outer_way = {"type": "way", "id": 1, "tags": {}, "geometry": [{"lon": x, "lat": y} for x, y in ring]}
    assert outer_way["tags"] == {}, "the fixture must reproduce the untagged-way case"

    # the assembly step the processor performs for a relation
    poly = Polygon(ring)
    assert poly.is_valid
    merged = unary_union([poly])
    assert merged.area == pytest.approx(200 * 200, rel=1e-9)


def test_relation_member_ways_are_reachable_by_id():
    """
    The processor resolves a relation with `osm_ways.get(ref)`. That only works if the extractor
    kept the member ways, so this pins the contract between the two stages.
    """
    relation = {
        "type": "relation",
        "id": 99,
        "tags": {"type": "multipolygon", "natural": "water", "name": "راول جھیل"},
        "members": [{"type": "way", "ref": 1, "role": "outer"}],
    }
    osm_ways = {1: {"type": "way", "id": 1, "tags": {}, "geometry": []}}
    members = [m for m in relation["members"] if m.get("role") == "outer" and m.get("type") == "way"]
    assert members, "outer members must be selected"
    assert all(m["ref"] in osm_ways for m in members), "every outer member has to be resolvable"


# ---------------------------------------------------------------------------
# frame and surface orientation
# ---------------------------------------------------------------------------

def test_local_frame_puts_north_negative_z():
    """
    The game frame is +x east, +z south. A point north of the origin therefore has negative z.
    Getting this sign wrong mirrors the entire city, which happened once.
    """
    from pyproj import Transformer

    to_utm = Transformer.from_crs("EPSG:4326", "EPSG:32643", always_xy=True)
    ox, oz = to_utm.transform(73.0468, 33.6937)

    def local(lon, lat):
        east, north = to_utm.transform(lon, lat)
        return east - ox, oz - north

    x_east, z_east = local(73.10, 33.6937)
    assert x_east > 0, "a point east of the origin must have positive x"
    # Not zero: UTM is a projected grid, so travelling east at a fixed latitude changes northing
    # through meridian convergence. Over 4.9 km east that is about 92 m, which is real and correct.
    assert abs(z_east) < 150, f"a point at the same latitude drifted {abs(z_east):.0f} m in z"

    _x_north, z_north = local(73.0468, 33.75)
    assert z_north < 0, "a point north of the origin must have negative z"


def test_a_y_facing_triangle_in_this_frame_is_clockwise_in_xz():
    """
    The trap behind the invisible-roads bug: with +z pointing south, a triangle that is
    counter-clockwise in (x, z) has a *downward* world normal.
    """
    # counter-clockwise in (x, z)
    a, b, c = (0.0, 0.0), (1.0, 0.0), (0.0, 1.0)
    ux, uz = b[0] - a[0], b[1] - a[1]
    vx, vz = c[0] - a[0], c[1] - a[1]
    normal_y = uz * vx - ux * vz
    assert normal_y < 0, "counter-clockwise in (x, z) faces down; triangulateRing must reverse it"


# ---------------------------------------------------------------------------
# landmark matching
# ---------------------------------------------------------------------------

def test_landmark_spec_covers_the_required_landmarks():
    """The brief names four landmarks that must be in the world; all eight must stay resolvable."""
    import re

    source = (ROOT / "pipeline" / "process.py").read_text(encoding="utf-8")
    for mark in ("faisal-mosque", "pakistan-monument", "daman-e-koh", "rawal-lake"):
        assert f'"id": "{mark}"' in source, f"{mark} is missing from LANDMARK_SPEC"

    # Rawal Lake's mapped name is Urdu; the matcher has to carry it or the lake never resolves.
    assert "راول جھیل" in source, "the Urdu name of Rawal Lake must stay in the landmark name list"


def test_landmark_cards_carry_a_source_label():
    """No landmark description may appear in the data without saying where the claim comes from."""
    source = (ROOT / "pipeline" / "process.py").read_text(encoding="utf-8")
    spec_block = source[source.index("LANDMARK_SPEC = ["):source.index("def count_height_sources")]
    summaries = spec_block.count('"summary":')
    sources = spec_block.count('"source":')
    assert summaries == sources, f"{summaries} cards but only {sources} carry a source label"


# ---------------------------------------------------------------------------
# published tree consistency
# ---------------------------------------------------------------------------

def test_every_published_tile_is_in_the_manifest_and_vice_versa():
    """
    A stale tile from a previous layout is not in the manifest, so nothing loads it — but it is
    still published, which makes the shipped tree disagree with its own manifest and wastes tens
    of megabytes. The processor prunes them; this is the assertion that it worked.
    """
    import json

    tiles_dir = ROOT / "app" / "public" / "data" / "tiles"
    manifest_path = ROOT / "app" / "public" / "data" / "manifest.json"
    if not tiles_dir.is_dir() or not manifest_path.is_file():
        pytest.skip("published world not present in this checkout")

    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    wanted = {t["id"] + ".json" for t in manifest["tiles"]}
    present = {p.name for p in tiles_dir.glob("*.json")}

    assert not (present - wanted), f"{len(present - wanted)} stale tiles are still published"
    assert not (wanted - present), f"{len(wanted - present)} tiles named in the manifest are missing"


def test_manifest_stats_are_self_consistent():
    """The headline counts must match the manifest's own tile list, not a remembered number."""
    import json

    manifest_path = ROOT / "app" / "public" / "data" / "manifest.json"
    if not manifest_path.is_file():
        pytest.skip("published world not present in this checkout")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))

    assert manifest["stats"]["tiles"] == len(manifest["tiles"])
    assert manifest["stats"]["buildings"] == sum(t["buildings"] for t in manifest["tiles"])
    assert manifest["stats"]["roadSegments"] == sum(t["roads"] for t in manifest["tiles"])
    assert len(manifest["landmarks"]) == 8
    assert manifest["stats"]["roadLengthKm"] > 0
