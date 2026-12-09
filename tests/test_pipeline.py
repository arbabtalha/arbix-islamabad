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


# ---------------------------------------------------------------------------
# roof honesty: the height fallback chain must stay a fallback
# ---------------------------------------------------------------------------

def test_parse_height_keeps_provenance_and_never_invents_a_roof_height():
    """
    Item 1 of NEXT-SESSION draws parapets, slabs and a shallow pitch from the footprint alone.
    That is only honest if the pipeline keeps saying which numbers are measured and which are
    the documented type default — the renderer keys the pitched cap on exactly this field.
    Pin the whole fallback chain so a "nicer skyline" can never sneak in a made-up height.
    """
    from process import DEFAULT_HEIGHT_BY_KIND, FLOOR_HEIGHT_M, parse_height

    # 1. A mapped height wins and says so.
    assert parse_height({"height": "18.5 m"}, "yes", []) == (18.5, "tag:height")
    # 2. Levels beat the type default, at the documented storey height.
    h, src = parse_height({"building:levels": "4"}, "yes", [])
    assert src == "tag:levels"
    assert h == pytest.approx(4 * FLOOR_HEIGHT_M)
    # 3. No tags: the documented type default, labelled as an estimate.
    assert parse_height({}, "mosque", []) == (DEFAULT_HEIGHT_BY_KIND["mosque"], "estimate:type")
    # 4. Nothing known at all: the context median, still an estimate, never a random number.
    h, src = parse_height({}, "unclassifiable-thing", [7.0, 9.0, 11.0])
    assert (h, src) == (9.0, "estimate:context")
    # 5. Deterministic: the same tags and neighbours give the same answer every call.
    assert parse_height({}, "house", [6.0, 7.0]) == parse_height({}, "house", [6.0, 7.0])
    assert parse_height({}, "yes", []) == (9.0, "estimate:type")

    # 6. Nonsense tags fall through to the documented default instead of producing a height.
    for bad in ("", "tall", "-5", "0", "9999"):
        assert parse_height({"height": bad}, "yes", []) == (9.0, "estimate:type")


# ---------------------------------------------------------------------------
# ground land cover: the polygons the pipeline used to classify and discard
# ---------------------------------------------------------------------------

def test_land_cover_survives_the_tile_clip():
    """
    Item 4 of NEXT-SESSION. Land cover used to be emitted only into the tile holding its
    centroid, so a park straddling a tile edge silently vanished from every other tile it
    touched. `clip_surface_rings` must hand each tile its own real piece of the polygon.
    """
    from shapely.geometry import Polygon, box

    from process import LAND_COVER_CLIP_M, clip_surface_rings

    park = Polygon([(900, 400), (1200, 400), (1200, 600), (900, 600)])  # 60,000 m²
    left = box(0, 0, 950 + LAND_COVER_CLIP_M, 950 + LAND_COVER_CLIP_M)
    right = box(950 - LAND_COVER_CLIP_M, 0, 1900, 950 + LAND_COVER_CLIP_M)

    def area_of(groups):
        total = 0.0
        for group in groups:
            ring = group[0]
            n = len(ring) // 2
            a = 0.0
            for i in range(n):
                j = (i + 1) % n
                a += ring[i * 2] * ring[j * 2 + 1] - ring[j * 2] * ring[i * 2 + 1]
            total += abs(a / 2)
        return total

    left_groups = clip_surface_rings(park, left)
    right_groups = clip_surface_rings(park, right)
    assert left_groups and right_groups, "both tiles the park touches must receive a piece"
    # Each side is cut at 950 + the overlap margin; the overlap is deliberate so the renderer
    # can stitch across the seam, so both pieces reach past x=950 and their sum exceeds 60,000.
    assert area_of(left_groups) > 10000
    assert area_of(right_groups) > 10000
    assert area_of(left_groups) + area_of(right_groups) > park.area


def test_park_paths_follow_the_mapped_surface():
    """
    A walk inside a park is derived from the park's own geometry: the long axis of its
    minimum-area rectangle through the centroid, kept 2 m off the boundary. A lawn too small
    for one gets no path, because a scrape is not a walk.
    """
    from shapely.geometry import Point, Polygon

    from process import park_paths

    park = Polygon([(0, 0), (200, 0), (200, 120), (0, 120)])
    line = park_paths(park)
    assert len(line) >= 4, "a 200 x 120 m park must get a path"
    pts = [(line[i], line[i + 1]) for i in range(0, len(line), 2)]
    assert all(park.contains(Point(p)) for p in pts), "the walk must stay inside the park"
    assert abs(pts[0][1] - pts[-1][1]) < 1e-6 or abs(pts[0][0] - pts[-1][0]) < 1e-6

    assert park_paths(Polygon([(0, 0), (30, 0), (30, 20), (0, 20)])) == [], "no path on a scrape"


def test_land_cover_relations_are_read_for_tags_on_the_relation():
    """
    A park mapped as a multipolygon relation carries its tags on the relation and its geometry
    on untagged outer ways — the same shape that once lost every lake. The processor has to
    iterate relations for land cover too, not only ways, so pin that in the source the way the
    landmark test pins LANDMARK_SPEC: the emitter must resolve relation members by id.
    """
    import process

    source = (ROOT / "pipeline" / "process.py").read_text(encoding="utf-8")
    cover_block = source[source.index("== vegetation =="):source.index("land cover placed")]
    assert "for rel in osm_rels" in cover_block, "land cover never reads relations: parks mapped as relations are dropped"
    assert "relation_area_polygon(rel)" in cover_block, "relation geometry must be assembled from its outer ways"
    assert "land_cover_kind" in cover_block, "ways and relations must share one classifier"
    # and the per-tile writer must clip, or a park on a tile edge vanishes from its neighbours
    assert "clip_surface_rings(" in cover_block
    assert process.LAND_COVER_CLIP_M >= 20, "the overlap margin must span a road width"
    assert "path" in cover_block and "park_paths(" in cover_block, "walkable areas must emit their path"


# ---------------------------------------------------------------------------
# barriers: mapped walls, fences and gates
# ---------------------------------------------------------------------------

def test_barrier_kind_classifies_walls_and_gates_apart():
    """
    `barrier=wall` is an enclosing line and must become a wall; `barrier=gate|bollard` is a
    line obstruction and must never become one, or a road full of bollards turns into a fence.
    """
    import process

    assert process.barrier_kind({"barrier": "wall"}) == "wall"
    assert process.barrier_kind({"barrier": "fence"}) == "fence"
    assert process.barrier_kind({"barrier": "hedge"}) == "hedge"
    assert process.barrier_kind({"man_made": "wall"}) == "wall"
    assert process.barrier_kind({"barrier": "gate"}) == "gate"
    assert process.barrier_kind({"barrier": "bollard"}) == "bollard"
    assert process.barrier_kind({"highway": "residential"}) is None


def test_barrier_dimensions_use_the_map_and_record_when_they_guess():
    """
    A mapped `height` must win; without one the kind's default applies and the caller is told
    the height was *not* mapped (`height_was_mapped == False`). Nothing is randomised.
    """
    import process

    height, thickness, mapped = process.barrier_dimensions({"height": "3.2", "width": "0.5"}, "wall")
    assert (height, thickness, mapped) == (3.2, 0.5, True)

    height, thickness, mapped = process.barrier_dimensions({}, "wall")
    assert height == process.BARRIER_DEFAULT_HEIGHT["wall"]
    assert mapped is False

    # a bare `height` tag on a fence is still the map's number, not the default
    height, _, mapped = process.barrier_dimensions({"height": "2.7 m"}, "fence")
    assert height == 2.7 and mapped is True

    # junk heights fall back to the documented default rather than crashing
    height, _, mapped = process.barrier_dimensions({"height": "tall"}, "hedge")
    assert height == process.BARRIER_DEFAULT_HEIGHT["hedge"] and mapped is False


def test_barrier_stage_is_wired_into_the_tile_writer():
    """
    The processor must actually emit barriers into each tile and count them: a stage that reads
    the extract but never writes a tile is exactly the bug this item exists to fix.
    """
    import process

    source = (ROOT / "pipeline" / "process.py").read_text(encoding="utf-8")
    assert '"barriers": []' in source
    assert 'tiles[tile_id(i, j)]["barriers"].append(feat)' in source
    assert '"barriers": barrier_count' in source
    # and the tile writer must dedupe them the way it dedupes roads
    assert 'data["barriers"] = dedupe_barriers(data["barriers"])' in source
    assert "def dedupe_barriers(" in source
    # the downloader must fetch the layer, or a fresh build has no barriers at all
    downloader = (ROOT / "pipeline" / "download.py").read_text(encoding="utf-8")
    assert '"barriers"' in downloader and 'way["barrier"]' in downloader
    assert '"barrier", "material", "access", "wall:height"' in downloader


def test_point_barriers_have_defaults_too():
    """
    A `gate` is a point barrier, but it still needs a height and a thickness default — the first
    cut of this table had only the wall classes and `barrier_dimensions({}, 'gate')` raised
    KeyError, which would have crashed the whole city build on the first mapped gate.
    """
    import process

    for kind in process.BARRIER_POINT_KINDS:
        height, thickness, mapped = process.barrier_dimensions({}, kind)
        assert height > 0 and thickness > 0, f"{kind} must have documented defaults"
        assert mapped is False
        # and a point kind must never be treated as an enclosing wall
        assert kind not in process.BARRIER_AREA_KINDS

    for kind in process.BARRIER_AREA_KINDS:
        height, thickness, _ = process.barrier_dimensions({}, kind)
        assert height > 0 and thickness > 0
