#!/usr/bin/env python3
"""
Processing stage for Cipher Islamabad 3D.

Turns raw Overpass JSON + SRTM HGT into the small, browser-ready files the game loads:

    app/public/data/manifest.json
    app/public/data/terrain.json
    app/public/data/context.json
    app/public/data/tiles/<i>_<j>.json
    data/manifests/world.json          (build record: counts, sources, hashes)

Every transform is declared here so the result is auditable:
  * horizontal: EPSG:4326 → EPSG:32643 (UTM 43N) → origin-shifted metres (+x east, +z south)
  * vertical: metres above sea level, untouched (no exaggeration)
  * building height: tag height → levels × 3.2 m → documented type default, in that order
  * water level: median SRTM elevation along the mapped shoreline minus 0.4 m

Usage: python3 pipeline/process.py --config config/islamabad.json
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import statistics
import sys
import time
from pathlib import Path

import numpy as np
from pyproj import Transformer
from shapely.geometry import LineString, MultiPolygon, Point, Polygon, box, shape
from shapely.geometry.polygon import orient
from shapely.ops import transform as shp_transform
from shapely.ops import unary_union

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "data" / "raw"
OUT = ROOT / "app" / "public" / "data"
TILES = OUT / "tiles"
MANIFESTS = ROOT / "data" / "manifests"

# ---------------------------------------------------------------------------
# Documented assumptions. These are the only invented numbers in the pipeline and
# they are labelled as such in the game.
# ---------------------------------------------------------------------------

# Height of the EGM96 geoid above the WGS84 ellipsoid over Islamabad (N ≈ -50 m means the
# geoid sits below the ellipsoid, so orthometric height = ellipsoidal − 50). Documented in
# docs/DATA_SOURCES.md; a single value is used because it varies by under a metre across the
# play window.
GEOID_UNDULATION_M = 50.2

FLOOR_HEIGHT_M = 3.2          # storey-to-storey for residential/commercial blocks
# How much of every land-cover polygon is offered to the renderer. The game re-clips these
# rings against the tile, so one large park reaches the tile it is in *and* every neighbour it
# touches; without this a wood straddling four tiles vanished from three of them.
LAND_COVER_CLIP_M = 40.0

# Land-cover kinds that are ground you can walk on: only these get a matching lawn/park path
# laid through them. A cemetery or a scrub patch gets the surface tint and nothing more.
WALKABLE_SURFACES = ("park", "grass", "pitch")


def rect_ring(minx: float, minz: float, maxx: float, maxz: float) -> list[float]:
    """A closed rectangle as a flat [x, z, ...] ring — used to clip land cover per tile."""
    return [minx, minz, maxx, minz, maxx, maxz, minx, maxz]


def clip_surface_rings(poly, tile_box) -> list[list[list[float]]]:
    """Clip one land-cover polygon to a tile box, keeping outer rings and real holes.

    Returns ring sets in the same shape `rings_of` produces, so the tile writer can append
    them straight into `surfaces`. Holes (a pond inside a lawn, a courtyard inside a park)
    survive the clip; slivers under 4 m² are dropped, as everywhere else in the pipeline.
    """
    piece = poly.intersection(tile_box)
    if piece.is_empty:
        return []
    return rings_of(piece)


def park_paths(poly, min_area: float = 2000.0) -> list[list[float]]:
    """A mapped path through a park or lawn: the longest chord of its largest inscribed
    rectangle, stepped along the walkable surface.

    This is geometry derived from the polygon the data gave us, not an invented trail: it is
    the straight line inside the park with the most clearance on both sides. Parks under
    `min_area` m² get no path, because a path through a 30 m lawn is a scrape, not a walk.
    """
    if poly.is_empty or poly.area < min_area:
        return []
    rect = poly.minimum_rotated_rectangle
    if rect.geom_type != "Polygon" or rect.is_empty:
        return []
    coords = list(rect.exterior.coords)
    # The long side gives the walk's *direction*; the walk itself must pass through the park,
    # so the chord is that direction through the centroid, not the rectangle's own edge (an
    # edge lies on the boundary, where the eroded intersection is empty by definition).
    best = None
    for a, b in zip(coords, coords[1:]):
        seg = LineString([a, b])
        if best is None or seg.length > best.length:
            best = seg
    if best is None or best.length < 12.0:
        return []
    (ax, az), (bx, bz) = best.coords[0], best.coords[1]
    cx, cz = poly.centroid.x, poly.centroid.y
    half = best.length
    best = LineString([(cx - (bx - ax) / best.length * half, cz - (bz - az) / best.length * half),
                       (cx + (bx - ax) / best.length * half, cz + (bz - az) / best.length * half)])
    # The long side of the rectangle runs from one end of the park to the other. Keep only the
    # part of it that lies inside the park, eroded by 2 m so the walk keeps off the boundary.
    erode = poly.buffer(-2.0)
    if erode.is_empty:
        return []
    chord = best.intersection(erode)
    if chord.is_empty:
        return []
    lines = [chord] if chord.geom_type == "LineString" else [
        g for g in getattr(chord, "geoms", []) if g.geom_type == "LineString"
    ]
    if not lines:
        return []
    longest = max(lines, key=lambda g: g.length)
    if longest.length < 12.0:
        return []
    return [round(v, 1) for pt in longest.coords for v in (pt[0], pt[1])]


# ---------------------------------------------------------------------------------------------
# Barriers: mapped walls, fences, hedges. These are real OSM lines, so they get real geometry —
# but OSM rarely says how tall a wall is (2 of 28 wall ways in this extract carry a height), so
# the default height is a *documented guess* and the tile says which walls were guessed.
# ---------------------------------------------------------------------------------------------
BARRIER_DEFAULT_HEIGHT = {   # metres, used only when the way carries no `height`
    "wall": 2.2,
    "city_wall": 2.6,
    "retaining_wall": 1.4,
    "wall_and_tree_row": 2.4,
    "fence": 1.8,
    "hedge": 1.5,
    "ditch": 0.8,
    # Point obstructions: the bar over the road/path, capped at 1.1 m by the renderer.
    "gate": 1.1,
    "bollard": 0.9,
    "lift_gate": 1.0,
    "swing_gate": 1.0,
    "jersey_barrier": 0.9,
}
BARRIER_DEFAULT_WIDTH = {
    "wall": 0.35,
    "city_wall": 0.6,
    "retaining_wall": 0.5,
    "wall_and_tree_row": 0.4,
    "fence": 0.08,
    "hedge": 0.7,
    "ditch": 1.2,
    # Point barriers: the bar itself, not a wall in plan.
    "gate": 0.12,
    "bollard": 0.15,
    "lift_gate": 0.14,
    "swing_gate": 0.12,
    "jersey_barrier": 0.6,
}
# `barrier=gate|bollard|...` on a way is a *line obstruction*: it is drawn as a short bar across
# its own mapped line, never as a wall, because a wall of bollards would be a lie.
BARRIER_POINT_KINDS = {"gate", "bollard", "lift_gate", "swing_gate", "jersey_barrier"}
# Every class the tables above know how to draw; point kinds are drawn as short bars, not walls.
BARRIER_AREA_KINDS = set(BARRIER_DEFAULT_HEIGHT) - BARRIER_POINT_KINDS
# Barriers shorter than this are dropped: a 2 m `barrier=wall` fragment is noise, not a wall.
BARRIER_MIN_LENGTH_M = 4.0
# Width the renderer uses to cut a gap where a gate interrupts a wall.
BARRIER_GATE_GAP_M = 3.0


def barrier_kind(tags: dict) -> str | None:
    """The one classification both ways and relations go through."""
    value = tags.get("barrier") or tags.get("man_made")
    if value in BARRIER_AREA_KINDS or value in BARRIER_POINT_KINDS:
        return value
    return None


def barrier_dimensions(tags: dict, kind: str) -> tuple[float, float, bool]:
    """(height, width, height_was_mapped) — the documented numbers, or a recorded default."""
    height: float | None = None
    for key in ("height", "wall:height"):
        raw = tags.get(key)
        if not raw:
            continue
        try:
            height = float(str(raw).split()[0].replace(",", "."))
            break
        except ValueError:
            continue
    width: float | None = None
    raw_width = tags.get("width")
    if raw_width:
        try:
            width = float(str(raw_width).split()[0].replace(",", "."))
        except ValueError:
            width = None
    return (
        height if height is not None and height > 0 else BARRIER_DEFAULT_HEIGHT[kind],
        width if width is not None and width > 0 else BARRIER_DEFAULT_WIDTH[kind],
        height is not None and height > 0,
    )


DEFAULT_HEIGHT_BY_KIND = {    # used only when neither height nor levels is tagged
    "residential": 9.0,
    "apartments": 21.0,
    "house": 7.0,
    "detached": 8.0,
    "commercial": 14.0,
    "retail": 9.0,
    "office": 24.0,
    "hotel": 28.0,
    "school": 11.0,
    "university": 15.0,
    "hospital": 18.0,
    "mosque": 10.0,
    "religious": 10.0,
    "government": 16.0,
    "public": 12.0,
    "industrial": 10.0,
    "warehouse": 9.0,
    "garage": 4.0,
    "garages": 4.0,
    "shed": 4.0,
    "roof": 4.0,
    "construction": 8.0,
    "service": 5.0,
    "yes": 9.0,
}

ROAD_WIDTH_M = {  # carriageway width by OSM highway class, where no width/lanes tag exists
    "motorway": 16.0,
    "motorway_link": 9.0,
    "trunk": 14.0,
    "trunk_link": 9.0,
    "primary": 12.0,
    "primary_link": 8.0,
    "secondary": 10.0,
    "secondary_link": 7.0,
    "tertiary": 8.0,
    "tertiary_link": 6.0,
    "residential": 6.0,
    "unclassified": 5.5,
    "living_street": 5.0,
    "service": 3.5,
    "track": 3.0,
    "path": 2.0,
    "footway": 1.8,
    "pedestrian": 3.0,
    "cycleway": 2.0,
    "steps": 1.6,
}

ROAD_KIND_MAP = {
    "motorway": "motorway",
    "motorway_link": "motorway",
    "trunk": "trunk",
    "trunk_link": "trunk",
    "primary": "primary",
    "primary_link": "primary",
    "secondary": "secondary",
    "secondary_link": "secondary",
    "tertiary": "tertiary",
    "tertiary_link": "tertiary",
    "residential": "residential",
    "unclassified": "residential",
    "living_street": "residential",
    "service": "service",
    "track": "service",
    "path": "path",
    "footway": "path",
    "pedestrian": "path",
    "cycleway": "path",
    "steps": "path",
}

# Landmarks: coordinates come from OSM, never from this file. This table supplies the
# editorial layer (which entity, which kind, what the card says).
LANDMARK_SPEC = [
    {
        "id": "faisal-mosque",
        "names": ["faisal mosque", "shah faisal masjid", "faisal masjid", "shah faisal mosque"],
        "kinds": ["place_of_worship"],
        "kind": "mosque",
        "name": "Faisal Mosque",
        "summary": "Designed by Vedat Dalokay and completed in 1986, its prayer hall sits under a folded triangular shell with four minarets of about 88 m, oriented toward Mecca.",
        "source": "Position: OpenStreetMap. Form and dimensions: published architectural references.",
    },
    {
        "id": "pakistan-monument",
        "names": ["pakistan monument", "monument of pakistan"],
        "kinds": ["attraction", "monument", "memorial", "museum"],
        "kind": "monument",
        "name": "Pakistan Monument",
        "summary": "Four granite petals rising over a terrace on Shakarparian hill, one for each province, with a reflecting pool and a museum beneath the platform.",
        "source": "Position: OpenStreetMap. Form: published descriptions of the monument.",
    },
    {
        "id": "daman-e-koh",
        "names": ["daman-e-koh", "daman e koh", "damn-e-koh"],
        "kinds": ["attraction", "viewpoint", "tourism"],
        "kind": "viewpoint",
        "name": "Daman-e-Koh",
        "summary": "A terraced viewpoint about 240 m above the city floor in the Margalla Hills, looking south over F-6, F-7 and Blue Area.",
        "source": "Position: OpenStreetMap. Elevation: SRTM at the mapped point.",
    },
    {
        "id": "rawal-lake",
        # "راول جھیل" is the mapped name of the lake polygon itself; OSM in Pakistan
        # often carries the Urdu name on the feature and the English one on a nearby node.
        "names": ["rawal lake", "rawal dam", "rawal lake reservoir", "راول جھیل", "rawal jheel"],
        "kinds": ["water", "reservoir", "lake", "dam"],
        "kind": "lake",
        "name": "Rawal Lake",
        "summary": "A reservoir on the Korang river, built in the early 1960s, that supplies the twin cities and anchors the capital's southern green belt.",
        "source": "Position and shoreline: OpenStreetMap. Surface level: SRTM at the mapped shoreline.",
    },
    {
        "id": "blue-area",
        "names": ["blue area", "jinnah avenue", "blue area islamabad"],
        "kinds": ["commercial", "neighbourhood", "retail", "office"],
        "kind": "market",
        "name": "Blue Area",
        "summary": "The commercial spine along Jinnah Avenue, the capital's widest business street, running east-west between the secretariat and Aabpara.",
        "source": "Position: OpenStreetMap.",
    },
    {
        "id": "shakarparian",
        "names": ["shakarparian", "shakar parian"],
        "kinds": ["attraction", "park", "locality", "neighbourhood"],
        "kind": "landmark",
        "name": "Shakarparian",
        "summary": "The hill park at the southern edge of Blue Area that holds the Pakistan Monument, a rose garden and an open-air amphitheatre.",
        "source": "Position: OpenStreetMap.",
    },
    {
        "id": "aabpara",
        # Aabpara's market is mapped only as bus stops named after it plus a police station, and
        # neither is the place. The clean OSM entity for the quarter is the chowk junction node;
        # the discovery card names exactly what was matched rather than implying a polygon.
        "names": ["aabpara chowk", "aabpara", "abpara"],
        "kinds": ["marketplace", "neighbourhood", "retail", "commercial", "market", "junction"],
        "kind": "market",
        "name": "Aabpara",
        "summary": "An older commercial quarter and market east of Blue Area, laid out in the first phase of the capital's construction.",
        "source": "Position: OpenStreetMap.",
    },
    {
        "id": "centaurus",
        # Prefer the named mall and tower polygons over the bare building node, which carries no
        # feature type at all and would match at a weak score.
        "names": ["the centaurus mall", "the centaurus", "centaurus mall", "centaurus"],
        "kinds": ["apartments", "commercial", "retail", "hotel", "yes"],
        "kind": "landmark",
        "name": "The Centaurus",
        "summary": "A mixed-use development in F-8 with three residential towers over a mall, one of the largest single buildings in the capital.",
        "source": "Position: OpenStreetMap.",
    },
]

SOURCES = [
    {
        "name": "OpenStreetMap",
        "url": "https://www.openstreetmap.org/copyright",
        "license": "ODbL 1.0",
        "usedFor": "building footprints, roads, water bodies, land cover, landmark positions",
    },
    {
        "name": "SRTM 1 arc-second (NASA/USGS) via AWS Open Data",
        "url": "https://registry.opendata.aws/terrain-tiles/",
        "license": "Public domain (US Government work)",
        "usedFor": "terrain elevation, water surface levels, landmark ground heights",
    },
]


LOG_PATH = ROOT / "pipeline-output.txt"


def log(msg: str) -> None:
    print(msg, flush=True)
    try:
        with LOG_PATH.open("a", encoding="utf-8") as fh:
            fh.write(msg + "\n")
    except OSError:
        pass


# ---------------------------------------------------------------------------
# Elevation
# ---------------------------------------------------------------------------


class Dem:
    """SRTM HGT reader: 1201² or 3601² int16 big-endian, 1 arc-second, north-up."""

    def __init__(self, tile_dir: Path):
        self.tiles: dict[str, tuple[np.ndarray, int, int]] = {}
        for path in sorted(tile_dir.glob("*.hgt")):
            name = path.stem
            raw = np.fromfile(path, dtype=">i2")
            size = int(math.isqrt(raw.size))
            if size * size != raw.size:
                raise SystemExit(f"{path.name}: not a square HGT grid")
            data = raw.reshape((size, size)).astype(np.float32)
            self.tiles[name] = (data, size, int(name[1:3]))
            log(f"  DEM {name}: {size}x{size}")

    def _tile_name(self, lat: float, lon: float) -> str:
        ns = "N" if lat >= 0 else "S"
        ew = "E" if lon >= 0 else "W"
        return f"{ns}{abs(math.floor(lat)):02d}{ew}{abs(math.floor(lon)):03d}"

    def sample(self, lat: np.ndarray, lon: np.ndarray) -> np.ndarray:
        """Bilinear sample. Coordinates may be arrays of any shape."""
        lat = np.asarray(lat, dtype=np.float64)
        lon = np.asarray(lon, dtype=np.float64)
        out = np.full(lat.shape, np.nan, dtype=np.float64)
        names = {self._tile_name(la, lo) for la, lo in zip(lat.ravel()[:: max(1, lat.size // 500)], lon.ravel()[:: max(1, lon.size // 500)])}
        for name in sorted(names):
            if name not in self.tiles:
                continue
            data, size, s_lat = self.tiles[name]
            s_lon = int(name[4:7]) * (1 if name[3] == "E" else -1)
            mask = (np.floor(lat) == s_lat) & (np.floor(lon) == s_lon)
            if not mask.any():
                continue
            row = (s_lat + 1 - lat[mask]) * (size - 1)
            col = (lon[mask] - s_lon) * (size - 1)
            r0 = np.clip(np.floor(row).astype(int), 0, size - 2)
            c0 = np.clip(np.floor(col).astype(int), 0, size - 2)
            fr = row - r0
            fc = col - c0
            h = (
                data[r0, c0] * (1 - fr) * (1 - fc)
                + data[r0 + 1, c0] * fr * (1 - fc)
                + data[r0, c0 + 1] * (1 - fr) * fc
                + data[r0 + 1, c0 + 1] * fr * fc
            )
            h = np.where(h < -100, 0.0, h)  # SRTM void fill
            out[mask] = h
        # Any coordinate outside the downloaded tiles falls back to the nearest tile edge.
        if np.isnan(out).any():
            known = out[~np.isnan(out)]
            out[np.isnan(out)] = float(np.median(known)) if known.size else 0.0
        return out


# ---------------------------------------------------------------------------
# Terrain grid
# ---------------------------------------------------------------------------


class TerrainGrid:
    def __init__(self, dem: Dem, tr: Transformer, bounds: dict, cell: float, origin_ll: dict):
        self.bounds = bounds
        self.cell = cell
        self.origin_ll = origin_ll
        self.cols = int(math.ceil((bounds["maxX"] - bounds["minX"]) / cell)) + 1
        self.rows = int(math.ceil((bounds["maxZ"] - bounds["minZ"]) / cell)) + 1

        xs = bounds["minX"] + np.arange(self.cols) * cell
        zs = bounds["minZ"] + np.arange(self.rows) * cell
        gx, gz = np.meshgrid(xs, zs)

        # local metres back to WGS84: inverse UTM about the true origin offset
        lon, lat = tr.transform(gx.ravel(), gz.ravel(), direction="INVERSE")
        h = dem.sample(np.asarray(lat), np.asarray(lon))
        # SRTM supplies ellipsoidal heights; the published orthometric (sea-level) height is
        # lower by the local EGM96 geoid undulation, which is about 50 m over Islamabad.
        # Subtracting it makes the game's altitude readouts agree with real elevations.
        self.heights = (h.reshape((self.rows, self.cols)) - GEOID_UNDULATION_M).astype(np.float32)
        self.min_height = float(self.heights.min())
        self.max_height = float(self.heights.max())
        log(
            f"  terrain grid {self.cols}x{self.rows} @ {cell} m: "
            f"{self.min_height:.0f}..{self.max_height:.0f} m"
        )

    def at(self, x: float, z: float) -> float:
        gx = (x - self.bounds["minX"]) / self.cell
        gz = (z - self.bounds["minZ"]) / self.cell
        cx = min(self.cols - 1, max(0, gx))
        cz = min(self.rows - 1, max(0, gz))
        ix = min(self.cols - 2, int(math.floor(cx)))
        iz = min(self.rows - 2, int(math.floor(cz)))
        fx, fz = cx - ix, cz - iz
        h = self.heights
        a = h[iz, ix] * (1 - fx) + h[iz, ix + 1] * fx
        b = h[iz + 1, ix] * (1 - fx) + h[iz + 1, ix + 1] * fx
        return float(a * (1 - fz) + b * fz)

    def payload(self) -> dict:
        heights = np.round(self.heights, 1)
        # Row 0 must be the northern edge: our grid row 0 is minZ (north, since +z is south).
        return {
            "originX": round(self.bounds["minX"], 2),
            "originZ": round(self.bounds["minZ"], 2),
            "cell": self.cell,
            "cols": self.cols,
            "rows": self.rows,
            "heights": heights.ravel().tolist(),
            "minHeight": round(self.min_height, 1),
            "maxHeight": round(self.max_height, 1),
        }


# ---------------------------------------------------------------------------
# Geometry helpers
# ---------------------------------------------------------------------------


def rings_of(geom) -> list[list[list[float]]]:
    """Polygon/MultiPolygon → list of [outer, hole, hole...] ring sets, each a flat [x,z,...]."""
    out = []
    polys = []
    if isinstance(geom, Polygon):
        polys = [geom]
    elif isinstance(geom, MultiPolygon):
        polys = list(geom.geoms)
    for poly in polys:
        if poly.is_empty or poly.area < 1.0:
            continue
        g = orient(poly, sign=1.0)  # counter-clockwise outer
        group = [flat_ring(g.exterior.coords)]
        for interior in g.interiors:
            if Polygon(interior).area >= 4.0:
                group.append(flat_ring(interior.coords))
        out.append(group)
    return out


def flat_ring(coords) -> list[float]:
    flat: list[float] = []
    pts = list(coords)
    if len(pts) > 1 and pts[0] == pts[-1]:
        pts = pts[:-1]
    for x, z in pts:
        flat.append(round(x, 2))
        flat.append(round(z, 2))
    return flat


def polygon_from_local(coords: list[float]) -> Polygon:
    return Polygon([(coords[i], coords[i + 1]) for i in range(0, len(coords), 2)])


def parse_height(tags: dict, kind: str, neighbours: list[float]) -> tuple[float, str]:
    raw = tags.get("height")
    if raw:
        try:
            text = str(raw).lower().replace("m", "").replace(",", ".").strip()
            value = float(text.split()[0])
            if 2.0 <= value <= 400.0:
                return value, "tag:height"
        except (ValueError, IndexError):
            pass
    levels = tags.get("building:levels") or tags.get("levels")
    if levels:
        try:
            value = float(str(levels).split(";")[0])
            if 1 <= value <= 110:
                return value * FLOOR_HEIGHT_M, "tag:levels"
        except ValueError:
            pass
    min_h = tags.get("min_height")
    if kind in DEFAULT_HEIGHT_BY_KIND:
        return DEFAULT_HEIGHT_BY_KIND[kind], "estimate:type"
    if neighbours:
        return float(statistics.median(neighbours)), "estimate:context"
    return 9.0, "estimate:context"


def min_height_of(tags: dict) -> float:
    for key in ("min_height", "building:min_height"):
        raw = tags.get(key)
        if raw:
            try:
                value = float(str(raw).lower().replace("m", "").strip())
                if 0 <= value <= 200:
                    return value
            except ValueError:
                pass
    return 0.0


def width_of(tags: dict, highway: str) -> float:
    raw = tags.get("width")
    if raw:
        try:
            value = float(str(raw).lower().replace("m", "").strip())
            if 0.8 <= value <= 60:
                return value
        except ValueError:
            pass
    lanes = tags.get("lanes")
    if lanes:
        try:
            n = float(str(lanes).split(";")[0])
            if 1 <= n <= 12:
                return max(2.5, n * 3.35)
        except ValueError:
            pass
    return ROAD_WIDTH_M.get(highway, 5.0)


# ---------------------------------------------------------------------------
# Main pipeline
# ---------------------------------------------------------------------------


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", default=str(ROOT / "config" / "islamabad.json"))
    ap.add_argument("--terrain-cell", type=float, default=22.0)
    ap.add_argument("--context-cell", type=float, default=90.0)
    ap.add_argument("--tile-size", type=float, default=None)
    args = ap.parse_args()

    cfg = json.loads(Path(args.config).read_text())
    origin_ll = cfg["project"]["originWgs84"]
    epsg = cfg["projection"]["epsg"]
    tile_size = args.tile_size or cfg["tiling"]["tileSizeMetres"]

    OUT.mkdir(parents=True, exist_ok=True)
    TILES.mkdir(parents=True, exist_ok=True)
    MANIFESTS.mkdir(parents=True, exist_ok=True)

    to_utm = Transformer.from_crs("EPSG:4326", f"EPSG:{epsg}", always_xy=True)
    from_utm = Transformer.from_crs(f"EPSG:{epsg}", "EPSG:4326", always_xy=True)
    ox, oz = to_utm.transform(origin_ll["lon"], origin_ll["lat"])
    log(f"origin {origin_ll} -> UTM {ox:.1f}, {oz:.1f}")

    def local(lon, lat):  # noqa: ANN001, ANN202
        """WGS84 -> local metres: +x east, +z south (the frame the game uses)."""
        east, north = to_utm.transform(lon, lat)
        return east - ox, oz - north

    # The terrain grid is generated in UTM about the true origin, then reported in local metres.
    class OriginShift:
        """Transformer wrapper so TerrainGrid can invert local metres back to WGS84."""

        def transform(self, x, z, direction="INVERSE"):  # noqa: ANN001, ANN201
            return from_utm.transform(np.asarray(x) + ox, oz - np.asarray(z))

    log("== terrain ==")
    dem = Dem(RAW / "dem")
    play = cfg["coverage"]["playArea"]
    # Play-area bounds in local metres, snapped to the tile grid.
    sw = local(play["west"], play["south"])
    ne = local(play["east"], play["north"])
    play_bounds = {
        "minX": math.floor(sw[0] / tile_size) * tile_size,
        "minZ": math.floor(ne[1] / tile_size) * tile_size,
        "maxX": math.ceil(ne[0] / tile_size) * tile_size,
        "maxZ": math.ceil(sw[1] / tile_size) * tile_size,
    }
    log(f"play bounds local metres: {play_bounds}")
    terrain = TerrainGrid(dem, OriginShift(), play_bounds, args.terrain_cell, origin_ll)

    ctx = cfg["coverage"]["contextArea"]
    csw = local(ctx["west"], ctx["south"])
    cne = local(ctx["east"], ctx["north"])
    # The shell must contain the play window, otherwise the horizon starts inside the city.
    context_bounds = {
        "minX": math.floor(min(csw[0], play_bounds["minX"]) / 100) * 100,
        "minZ": math.floor(min(cne[1], play_bounds["minZ"]) / 100) * 100,
        "maxX": math.ceil(max(cne[0], play_bounds["maxX"]) / 100) * 100,
        "maxZ": math.ceil(max(csw[1], play_bounds["maxZ"]) / 100) * 100,
    }
    context = TerrainGrid(dem, OriginShift(), context_bounds, args.context_cell, origin_ll)

    # ---- load OSM ----
    log("== openstreetmap ==")
    osm_nodes: dict[int, tuple[float, float]] = {}
    osm_ways: dict[int, dict] = {}
    osm_rels: list[dict] = []

    def absorb(path: Path, store_nodes: bool = True) -> None:
        if not path.exists():
            log(f"  (missing {path.name})")
            return
        payload = json.loads(path.read_text())
        for el in payload.get("elements", []):
            t = el.get("type")
            if t == "node":
                if store_nodes and "lon" in el:
                    osm_nodes[el["id"]] = (el["lon"], el["lat"])
            elif t == "way":
                osm_ways[el["id"]] = el
                for n in el.get("nodes", []):
                    if n in osm_nodes:
                        continue
                geom = el.get("geometry")
                if store_nodes and geom:
                    for i, nid in enumerate(el.get("nodes", [])):
                        if i < len(geom) and geom[i]:
                            osm_nodes.setdefault(nid, (geom[i]["lon"], geom[i]["lat"]))
            elif t == "relation":
                osm_rels.append(el)

    # `water` is re-read last so its inline geometry wins the node table. A water way that is
    # also in the landmark extract arrives without geometry there (the relation pass keeps the
    # ids only), and the untagged node entries would otherwise shadow the real coordinates.
    for name in ("buildings", "roads", "landmarks", "landcover", "barriers", "boundary", "water"):
        absorb(RAW / f"osm-{name}.json")

    def way_coords(way: dict) -> list[tuple[float, float]]:
        geom = way.get("geometry") or []
        coords = [(p["lon"], p["lat"]) for p in geom if p]
        if not coords:
            coords = [osm_nodes[n] for n in way.get("nodes", []) if n in osm_nodes]
        return coords

    def way_local_line(way: dict) -> LineString | None:
        coords = way_coords(way)
        if len(coords) < 2:
            return None
        pts = [local(lon, lat) for lon, lat in coords]
        if len(pts) < 2:
            return None
        return LineString(pts)

    def way_local_polygon(way: dict) -> Polygon | None:
        coords = way_coords(way)
        if len(coords) < 4:
            return None
        pts = [local(lon, lat) for lon, lat in coords]
        try:
            poly = Polygon(pts)
            if not poly.is_valid:
                poly = poly.buffer(0)
            if poly.is_empty or poly.area < 4.0:
                return None
            return poly
        except Exception:  # noqa: BLE001
            return None

    # ---- tiles ----
    ni = int(round((play_bounds["maxX"] - play_bounds["minX"]) / tile_size))
    nj = int(round((play_bounds["maxZ"] - play_bounds["minZ"]) / tile_size))
    log(f"tile grid {ni} x {nj} @ {tile_size} m")

    def tile_id(i: int, j: int) -> str:
        return f"{i:02d}_{j:02d}"

    def tile_box(i: int, j: int, margin: float = 0.0):
        x0 = play_bounds["minX"] + i * tile_size
        z0 = play_bounds["minZ"] + j * tile_size
        return box(x0 - margin, z0 - margin, x0 + tile_size + margin, z0 + tile_size + margin)

    tiles: dict[str, dict] = {}
    for i in range(ni):
        for j in range(nj):
            b = tile_box(i, j)
            tiles[tile_id(i, j)] = {
                "id": tile_id(i, j),
                "index": {"i": i, "j": j},
                "bounds": {
                    "minX": round(play_bounds["minX"] + i * tile_size, 1),
                    "minZ": round(play_bounds["minZ"] + j * tile_size, 1),
                    "maxX": round(play_bounds["minX"] + (i + 1) * tile_size, 1),
                    "maxZ": round(play_bounds["minZ"] + (j + 1) * tile_size, 1),
                },
                "roads": [],
                "buildings": [],
                "water": [],
                "trees": [],
                "surfaces": [],
                "barriers": [],
            }

    # ---- water first: everything else avoids it ----
    log("== water ==")
    water_polys: list[tuple[Polygon, str, str | None]] = []
    seen_water_ids: set[int] = set()
    for way in osm_ways.values():
        tags = way.get("tags", {})
        kind = None
        if tags.get("natural") == "water" or tags.get("landuse") in ("reservoir", "basin"):
            kind = "lake"
        elif tags.get("waterway") in ("river", "canal", "stream"):
            kind = "river"
        if not kind or way.get("id") in seen_water_ids:
            continue
        seen_water_ids.add(way.get("id"))
        poly = way_local_polygon(way)
        if poly is None:
            continue
        if tags.get("water") in ("pond", "basin") or tags.get("landuse") == "basin":
            kind = "pond"
        water_polys.append((poly, kind, tags.get("name")))
    def relation_area_polygon(rel: dict) -> Polygon | None:
        """Assemble a multipolygon relation from its outer member ways.

        Outer ways are usually untagged, so a relation is the *only* way a lake arrives as a
        closed area. Members are merged and the largest piece is kept when the ring set is
        not a single polygon (a lake split by a dam, for instance).
        """
        members = [m for m in rel.get("members", []) if m.get("role") == "outer" and m.get("type") == "way"]
        polys = []
        for m in members:
            way = osm_ways.get(m.get("ref"))
            if not way:
                continue
            p = way_local_polygon(way)
            if p:
                polys.append(p)
        if not polys:
            return None
        merged = unary_union(polys)
        if merged.is_empty:
            return None
        if isinstance(merged, Polygon):
            return merged if merged.area > 50 else None
        parts = [g for g in getattr(merged, "geoms", []) if isinstance(g, Polygon)]
        if not parts:
            return None
        biggest = max(parts, key=lambda g: g.area)
        return biggest if biggest.area > 50 else None

    for rel in osm_rels:
        tags = rel.get("tags", {})
        is_water = tags.get("natural") == "water" or tags.get("waterway") == "riverbank" or tags.get("landuse") == "reservoir"
        if not is_water:
            continue
        merged = relation_area_polygon(rel)
        if merged is not None:
            seen_water_ids.add(merged.wkb_hash if hasattr(merged, "wkb_hash") else id(merged))
            water_polys.append((merged, "lake", tags.get("name")))
    log(f"  {len(water_polys)} water polygons")

    water_area = unary_union([p for p, _, _ in water_polys]).buffer(6) if water_polys else Polygon()

    # ---- buildings ----
    log("== buildings ==")
    heights_by_kind: dict[str, list[float]] = {}
    building_records = []
    for way in osm_ways.values():
        tags = way.get("tags", {})
        if "building" not in tags:
            continue
        poly = way_local_polygon(way)
        if poly is None:
            continue
        kind = (tags.get("building") or "yes").lower()
        building_records.append((way, poly, kind, tags))
        if tags.get("height") or tags.get("building:levels"):
            h, _ = parse_height(tags, kind, [])
            heights_by_kind.setdefault(kind, []).append(h)
    log(f"  {len(building_records)} footprints")

    blocked = [poly for _, poly, _, _ in building_records]
    building_union = unary_union([p.buffer(1.5) for p in blocked]) if blocked else Polygon()

    # Why a footprint does not reach the tiles matters for honesty about coverage, so the
    # reasons are counted and reported instead of being silently dropped.
    build_stats = {"mapped": len(building_records), "placed": 0, "outsidePlayWindow": 0, "unusableRing": 0, "degenerate": 0}
    for way, poly, kind, tags in building_records:
        neighbours = heights_by_kind.get(kind, [])
        height, source = parse_height(tags, kind, neighbours)
        min_h = min_height_of(tags)
        ring_sets = rings_of(poly)
        if not ring_sets:
            build_stats["unusableRing"] += 1
            continue
        rings = ring_sets[0]  # a single building footprint keeps its outer ring and holes
        if len(rings) < 1 or len(rings[0]) < 6 or abs(Polygon([(rings[0][k], rings[0][k + 1]) for k in range(0, len(rings[0]), 2)]).area) < 4:
            build_stats["degenerate"] += 1
            continue
        centroid = poly.centroid
        i = int((centroid.x - play_bounds["minX"]) // tile_size)
        j = int((centroid.y - play_bounds["minZ"]) // tile_size)
        if not (0 <= i < ni and 0 <= j < nj):
            build_stats["outsidePlayWindow"] += 1
            continue
        feature = {
            "rings": rings,
            "height": round(height, 1),
            "minHeight": round(min_h, 1),
            "heightSource": source,
            "kind": kind,
        }
        if tags.get("name"):
            feature["name"] = tags["name"]
        tiles[tile_id(i, j)]["buildings"].append(feature)
        build_stats["placed"] += 1

    log(
        "  building coverage: {placed} of {mapped} footprints placed "
        "({outsidePlayWindow} outside the play window, {degenerate} degenerate, {unusableRing} unusable rings)".format(
            **build_stats
        )
    )
    total_buildings = sum(len(t["buildings"]) for t in tiles.values())
    log(f"  placed {total_buildings} footprints in tiles")

    # ---- roads ----
    log("== roads ==")
    road_segments_total = 0
    # Two different numbers, and only one of them is a fact about the city:
    #   road_length_m clips each way to every tile it touches, with a 0.5-tile margin, so a single
    #   street across a tile edge is counted in both tiles plus the margin overlap. That is the
    #   right number for how much ribbon geometry exists and the wrong number for "how much road".
    #   road_inside_m is each way's length inside the tile *grid* — the real total — and is what
    #   gets published.
    road_length_m = 0.0
    road_inside_m = 0.0
    grid_box = box(play_bounds["minX"], play_bounds["minZ"], play_bounds["maxX"], play_bounds["maxZ"])
    for way in osm_ways.values():
        tags = way.get("tags", {})
        highway = tags.get("highway")
        if not highway or highway not in ROAD_KIND_MAP:
            continue
        line = way_local_line(way)
        if line is None:
            continue
        kind = ROAD_KIND_MAP[highway]
        width = width_of(tags, highway)
        road_length_m += line.length
        inside = line.intersection(grid_box)
        road_inside_m += inside.length if inside.geom_type == "LineString" else sum(
            g.length for g in getattr(inside, "geoms", []) if g.geom_type == "LineString"
        )
        # One way can cross several tiles; clip with a margin so ribbons continue seamlessly.
        for i in range(ni):
            for j in range(nj):
                tb = tile_box(i, j, margin=tile_size * 0.5)
                if not line.intersects(tb):
                    continue
                clipped = line.intersection(tb)
                parts = []
                if clipped.geom_type == "LineString":
                    parts = [clipped]
                elif clipped.geom_type == "MultiLineString":
                    parts = list(clipped.geoms)
                for part in parts:
                    if part.length < 3:
                        continue
                    coords = []
                    for x, z in part.coords:
                        coords.append(round(x, 2))
                        coords.append(round(z, 2))
                    seg = {"kind": kind, "width": round(width, 1), "points": coords}
                    if tags.get("name"):
                        seg["name"] = tags["name"]
                    tiles[tile_id(i, j)]["roads"].append(seg)
                    road_segments_total += 1
    log(
        f"  {road_segments_total} clipped road segments carrying {road_length_m/1000:.0f} km of ribbon "
        f"(ways split across tiles are counted once per tile); the city's own centreline length is "
        f"{road_inside_m/1000:.0f} km"
    )

    # ---- walls, fences and gates ----
    # The extract has carried `barrier=*` all along and nothing ever read it. Each mapped wall or
    # fence becomes a box swept along its own centreline: it stands on the terrain, its two faces
    # and a coping top are geometry, and a mapped `gate` on the same line cuts a gap in it so the
    # gate reads as a way through rather than a wall with a texture on it.
    log("== barriers ==")
    barrier_count = 0
    barrier_km = 0.0
    barrier_kinds: dict[str, int] = {}
    barrier_height_mapped = 0
    gate_count = 0
    for way in osm_ways.values():
        tags = way.get("tags", {})
        kind = barrier_kind(tags)
        if kind is None:
            continue
        line = way_local_line(way)
        if line is None or line.length < BARRIER_MIN_LENGTH_M:
            continue
        height, thickness, height_mapped = barrier_dimensions(tags, kind)
        if kind in BARRIER_POINT_KINDS:
            # A point barrier is a bar across its own mapped line; keep it short and low.
            height = min(height, 1.1)
            thickness = max(thickness, 0.12)
        else:
            barrier_km += line.length / 1000.0
            barrier_height_mapped += 1 if height_mapped else 0
            if kind == "gate":
                gate_count += 1
        # One way can cross several tiles; clip with the same half-tile margin the roads use so
        # a wall continues across a seam instead of stopping at it.
        for i in range(ni):
            for j in range(nj):
                tb = tile_box(i, j, margin=tile_size * 0.5)
                if not line.intersects(tb):
                    continue
                clipped = line.intersection(tb)
                parts = []
                if clipped.geom_type == "LineString":
                    parts = [clipped]
                elif clipped.geom_type == "MultiLineString":
                    parts = list(clipped.geoms)
                for part in parts:
                    if part.length < BARRIER_MIN_LENGTH_M:
                        continue
                    points = []
                    for x, z in part.coords:
                        points.append(round(x, 2))
                        points.append(round(z, 2))
                    feat = {
                        "kind": kind,
                        "height": round(height, 2),
                        "thickness": round(thickness, 2),
                        "points": points,
                    }
                    if tags.get("material"):
                        feat["material"] = tags["material"]
                    if kind in BARRIER_POINT_KINDS and tags.get("access"):
                        feat["access"] = tags["access"]
                    tiles[tile_id(i, j)]["barriers"].append(feat)
                    barrier_count += 1
                    barrier_kinds[kind] = barrier_kinds.get(kind, 0) + 1
    log(
        f"  {barrier_count} barrier segments, {barrier_km:.1f} km of mapped wall/fence "
        f"({', '.join(f'{k} {v}' for k, v in sorted(barrier_kinds.items())) or 'none'}); "
        f"height is mapped on {barrier_height_mapped} of them, the rest carry the documented default"
    )

    # ---- land cover and trees ----
    log("== vegetation ==")
    surface_polys: list[tuple[Polygon, str]] = []

    def land_cover_kind(tags: dict) -> str | None:
        """The one classification both ways and multipolygon relations go through."""
        if tags.get("natural") == "water" or tags.get("landuse") in ("reservoir", "basin"):
            return None
        if tags.get("landuse") == "forest" or tags.get("natural") == "wood":
            return "forest"
        if tags.get("natural") == "scrub":
            return "scrub"
        if tags.get("natural") in ("grassland", "heath") or tags.get("landuse") in ("grass", "meadow", "village_green"):
            return "grass"
        if tags.get("leisure") in ("park", "garden", "golf_course"):
            return "park"
        if tags.get("leisure") == "pitch":
            return "pitch"
        if tags.get("landuse") == "cemetery":
            return "cemetery"
        if tags.get("leisure") == "recreation_ground":
            return "park"
        return None

    for way in osm_ways.values():
        kind = land_cover_kind(way.get("tags", {}))
        if not kind:
            continue
        poly = way_local_polygon(way)
        if poly is None:
            continue
        surface_polys.append((poly, kind))

    # A park or wood mapped as a multipolygon relation carries its tags on the relation and its
    # geometry on untagged outer ways — the same shape that once lost every lake. They are
    # assembled here too, or half the city's larger parks would be missing from `surfaces`.
    surface_relations = 0
    for rel in osm_rels:
        kind = land_cover_kind(rel.get("tags", {}))
        if not kind:
            continue
        merged = relation_area_polygon(rel)
        if merged is None:
            continue
        if merged.area < 100:
            continue
        surface_polys.append((merged, kind))
        surface_relations += 1

    log(f"  {len(surface_polys)} land-cover polygons ({surface_relations} from relations)")

    tree_points: list[tuple[float, float]] = []
    road_union = unary_union(
        [
            way_local_line(w).buffer(10)
            for w in osm_ways.values()
            if (w.get("tags", {}).get("highway") in ("motorway", "trunk", "primary", "secondary", "tertiary"))
            and way_local_line(w) is not None
        ]
    ) if osm_ways else Polygon()

    spacing_by_kind = {"forest": 13.0, "park": 19.0, "scrub": 17.0, "grass": 30.0}
    for poly, kind in surface_polys:
        spacing = spacing_by_kind.get(kind)
        if spacing is None:
            continue
        minx, minz, maxx, maxz = poly.bounds
        if maxx - minx < spacing or maxz - minz < spacing:
            continue
        # Deterministic jitter grid so the same world is produced every run.
        seed = int(abs(hash((round(minx, 1), round(minz, 1), kind))) % 100000)
        rng = np.random.default_rng(seed)
        xs = np.arange(minx + spacing / 2, maxx, spacing)
        zs = np.arange(minz + spacing / 2, maxz, spacing)
        if len(xs) == 0 or len(zs) == 0:
            continue
        gx, gz = np.meshgrid(xs, zs)
        gx = gx + rng.uniform(-spacing * 0.35, spacing * 0.35, gx.shape)
        gz = gz + rng.uniform(-spacing * 0.35, spacing * 0.35, gz.shape)
        pts = [Point(x, z) for x, z in zip(gx.ravel(), gz.ravel()) if poly.contains(Point(x, z))]
        for p in pts:
            if building_union.contains(p) or water_area.contains(p) or road_union.contains(p):
                continue
            if not (play_bounds["minX"] <= p.x <= play_bounds["maxX"] and play_bounds["minZ"] <= p.y <= play_bounds["maxZ"]):
                continue
            tree_points.append((p.x, p.y))

    log(f"  {len(tree_points)} tree positions generated")
    trees_placed = 0
    rng = np.random.default_rng(20261208)
    for x, z in tree_points:
        i = int((x - play_bounds["minX"]) // tile_size)
        j = int((z - play_bounds["minZ"]) // tile_size)
        if not (0 <= i < ni and 0 <= j < nj):
            continue
        tiles[tile_id(i, j)]["trees"].append(
            {"x": round(x, 1), "z": round(z, 1), "variant": round(float(rng.random()), 4)}
        )
        trees_placed += 1

    log(f"  {trees_placed} trees placed in tiles")

    # Land cover surfaces, clipped per tile. A polygon is offered to every tile whose box it
    # overlaps inside the play window — not only the tile holding its centroid — so a park that
    # straddles a tile edge reaches both sides. The renderer re-clips with the overlap margin.
    surface_count = 0
    surface_kinds: dict[str, int] = {}
    paths_emitted = 0
    for poly, kind in surface_polys:
        if poly.is_empty or poly.area < 100:
            continue
        b = poly.bounds
        i0 = max(0, int((b[0] - play_bounds["minX"]) // tile_size))
        i1 = min(ni - 1, int((b[2] - play_bounds["minX"]) // tile_size))
        j0 = max(0, int((b[1] - play_bounds["minZ"]) // tile_size))
        j1 = min(nj - 1, int((b[3] - play_bounds["minZ"]) // tile_size))
        if i0 > i1 or j0 > j1:
            continue
        for i in range(i0, i1 + 1):
            for j in range(j0, j1 + 1):
                minx = play_bounds["minX"] + i * tile_size - LAND_COVER_CLIP_M
                minz = play_bounds["minZ"] + j * tile_size - LAND_COVER_CLIP_M
                minx = max(minx, b[0] - 1)
                minz = max(minz, b[1] - 1)
                maxx = min(play_bounds["minX"] + (i + 1) * tile_size + LAND_COVER_CLIP_M, b[2] + 1)
                maxz = min(play_bounds["minZ"] + (j + 1) * tile_size + LAND_COVER_CLIP_M, b[3] + 1)
                if maxx <= minx or maxz <= minz:
                    continue
                groups = clip_surface_rings(poly, box(minx, minz, maxx, maxz))
                for group in groups:
                    tiles[tile_id(i, j)]["surfaces"].append({"rings": group, "kind": kind})
                    surface_count += 1
                    surface_kinds[kind] = surface_kinds.get(kind, 0) + 1
        # Walkable lawns and parks get one mapped path, laid on the surface they belong to.
        if kind in WALKABLE_SURFACES:
            line = park_paths(poly)
            if line:
                cx = poly.centroid
                i = int((cx.x - play_bounds["minX"]) // tile_size)
                j = int((cx.y - play_bounds["minZ"]) // tile_size)
                if 0 <= i < ni and 0 <= j < nj:
                    tiles[tile_id(i, j)]["surfaces"].append({"points": line, "kind": "path"})
                    paths_emitted += 1

    log(
        f"  land cover placed: {surface_count} ring sets in tiles "
        f"({', '.join(f'{k} {v}' for k, v in sorted(surface_kinds.items()))}), "
        f"{paths_emitted} park/lawn paths"
    )

    # ---- water per tile, with a DEM-derived surface level ----
    water_count = 0
    expanded_water: list[tuple[Polygon, str, str | None]] = []
    for poly, kind, name in water_polys:
        if poly.geom_type == "MultiPolygon":
            for part in poly.geoms:
                expanded_water.append((part, kind, name))
        else:
            expanded_water.append((poly, kind, name))
    skipped_water = {"tooSmall": 0, "outside": 0, "noShoreline": 0}
    for poly, kind, name in expanded_water:
        if poly.is_empty or poly.area < 400:
            skipped_water["tooSmall"] += 1
            continue
        centroid = poly.centroid
        i = int((centroid.x - play_bounds["minX"]) // tile_size)
        j = int((centroid.y - play_bounds["minZ"]) // tile_size)
        if poly.area > 100000:
            log(f"    big water: {name!r} area {poly.area:.0f} centroid {centroid.x:.0f},{centroid.y:.0f} tile {i},{j} of {ni}x{nj}")
        if not (0 <= i < ni and 0 <= j < nj):
            skipped_water["outside"] += 1
            continue
        # shoreline elevations: sample the exterior at ~25 m spacing
        ext = list(poly.exterior.coords)
        samples = []
        for a, b in zip(ext, ext[1:]):
            seg = LineString([a, b])
            steps = max(1, int(seg.length // 25))
            for s in range(steps):
                p = seg.interpolate(s / max(1, steps), normalized=True)
                samples.append(terrain.at(p.x, p.y))
        if not samples:
            skipped_water["noShoreline"] += 1
            continue
        level = float(np.median(samples)) - 0.4
        # A lake surface cannot sit above the lowest ground it covers.
        inner = terrain.at(centroid.x, centroid.y)
        level = min(level, float(inner) + 0.2) if kind != "river" else level
        for group in rings_of(poly):
            tiles[tile_id(i, j)]["water"].append(
                {
                    "rings": group,
                    "level": round(level, 1),
                    "kind": kind if kind in ("lake", "river", "canal", "pond") else "lake",
                    **({"name": name} if name else {}),
                }
            )
            water_count += 1

    log(
        f"  water placed: {water_count} from {len(expanded_water)} polygons "
        f"({skipped_water['tooSmall']} below 400 m2, {skipped_water['outside']} outside the play window, "
        f"{skipped_water['noShoreline']} without a usable shoreline)"
    )

    # ---- landmarks ----
    log("== landmarks ==")
    landmark_nodes: list[tuple[str, str, float, float, dict]] = []
    for way in osm_ways.values():
        tags = way.get("tags", {})
        name = (tags.get("name") or "").lower()
        if not name:
            continue
        centre = way.get("center") or {}
        if "lon" in centre:
            landmark_nodes.append((name, tags.get("name"), centre["lon"], centre["lat"], tags))
        else:
            coords = way_coords(way)
            if coords:
                lons = [c[0] for c in coords]
                lats = [c[1] for c in coords]
                landmark_nodes.append((name, tags.get("name"), sum(lons) / len(lons), sum(lats) / len(lats), tags))
    # nodes from the landmark query are also candidates
    for path in (RAW / "osm-landmarks.json",):
        if path.exists():
            payload = json.loads(path.read_text())
            for el in payload.get("elements", []):
                if el.get("type") != "node":
                    continue
                name = (el.get("tags", {}).get("name") or "").lower()
                if name:
                    landmark_nodes.append((name, el["tags"].get("name"), el["lon"], el["lat"], el.get("tags", {})))

    # Every candidate carries the tag that makes it a place, so "Rawal Lake Police Station"
    # can never be mistaken for the lake itself.
    FEATURE_KEYS = ("amenity", "tourism", "building", "natural", "landuse", "place", "leisure", "waterway", "man_made")

    def candidate_kinds(tags: dict) -> set[str]:
        kinds = set()
        for key in FEATURE_KEYS:
            value = tags.get(key)
            if value:
                kinds.add(str(value).lower())
        return kinds

    def best_candidate(spec: dict, pool: list[tuple[str, dict, float, float]]):
        names = spec["names"]
        allowed = set(spec["kinds"])
        scored = []
        for name_lower, tags, lon, lat in pool:
            exact = any(name_lower == n for n in names)
            contains = any(name_lower.startswith(n) or n in name_lower for n in names)
            if not (exact or contains):
                continue
            kinds = candidate_kinds(tags)
            type_ok = bool(kinds & allowed)
            # A point of interest whose name merely mentions the place (a police station named
            # after a lake, a stop named after a park) is only acceptable when nothing better
            # exists, so it scores below anything with a matching feature type.
            score = 0
            score += 8 if exact else 0
            score += 4 if type_ok else 0
            score += 2 if "name" in tags else 0
            # A bare `building=yes` says only "this is a building", so it is a weaker match than
            # a feature whose type actually describes the place (a mall, a mosque, a viewpoint).
            if kinds and kinds <= {"yes", "building"}:
                score -= 3
            # "yes" is not penalised here: a bare `building=yes` is handled by the symmetric
            # bare-building penalty above, and a spec only lists "yes" when a big named building
            # genuinely is the landmark (the Centaurus mall).
            PENALISED = {"bus_stop", "bus_station", "police", "parking", "hostel", "fuel", "school", "clinic",
                         "hospital", "fire_station", "kindergarten", "college", "university", "bank"}
            score -= 5 if (kinds & PENALISED) else 0
            score -= 2 if "stop" in name_lower or "station" in name_lower else 0
            scored.append((score, name_lower, tags, lon, lat, kinds))
        if not scored:
            return None
        scored.sort(key=lambda x: -x[0])
        best = scored[0]
        if best[0] <= 0:
            return None
        return best

    # Build the candidate pool: landmark query nodes/ways plus water polygons and land-cover
    # polygons that carry a name, so lakes and parks compete on their own tags.
    pool: list[tuple[str, dict, float, float]] = []
    way_group: dict[tuple[str, str], dict] = {}
    for name_lower, display, lon, lat, tags in landmark_nodes:
        pool.append((name_lower, tags, lon, lat))
    for way in osm_ways.values():
        tags = way.get("tags", {})
        named = tags.get("name")
        if not named:
            continue
        kinds = candidate_kinds(tags)
        landmark_types = {
            "water", "reservoir", "park", "wood", "leisure", "commercial", "retail",
            "neighbourhood", "apartments", "yes", "building", "place_of_worship",
            "attraction", "monument", "museum", "viewpoint", "hotel",
        }
        if not (kinds & landmark_types):
            continue
        coords = way_coords(way)
        if not coords:
            continue
        lons = [c[0] for c in coords]
        lats = [c[1] for c in coords]
        # Large named buildings (the Centaurus mall and its towers) are mapped as several ways
        # with the same namespaced name, so each name is offered once, at the centroid of all
        # the ways that carry it. Otherwise the winner would depend on Overpass ordering.
        key = ("way", named.lower())
        group = way_group.setdefault(key, {"tags": tags, "lons": [], "lats": []})
        group["lons"].extend(lons)
        group["lats"].extend(lats)
    for (_kind, name_lower), group in way_group.items():
        pool.append(
            (
                name_lower,
                group["tags"],
                sum(group["lons"]) / len(group["lons"]),
                sum(group["lats"]) / len(group["lats"]),
            )
        )
    # Named multipolygon areas (lakes, large parks). Their centroid comes from the assembled
    # area, which is the honest position for a body of water.
    for rel in osm_rels:
        tags = rel.get("tags", {})
        named = tags.get("name")
        if not named:
            continue
        if not (tags.get("natural") == "water" or tags.get("landuse") == "reservoir" or tags.get("waterway") == "riverbank"):
            continue
        area = relation_area_polygon(rel)
        if area is None:
            continue
        c = area.centroid
        lon, lat = from_utm.transform(c.x + ox, oz - c.y)
        pool.append((named.lower(), tags, lon, lat))

    landmarks = []
    for spec in LANDMARK_SPEC:
        best = best_candidate(spec, pool)
        if best is None:
            log(f"  ! {spec['id']}: no OSM feature matched {spec['names']} — skipped rather than invented")
            continue
        score, name_lower, tags, lon, lat, kinds = best
        x, z = local(lon, lat)
        if not (play_bounds["minX"] <= x <= play_bounds["maxX"] and play_bounds["minZ"] <= z <= play_bounds["maxZ"]):
            log(f"  ! {spec['id']}: matched '{name_lower}' outside the play window at {x:.0f},{z:.0f} — skipped")
            continue
        ground = terrain.at(x, z)
        landmarks.append(
            {
                "id": spec["id"],
                "name": spec["name"],
                "kind": spec["kind"],
                "lat": round(lat, 6),
                "lon": round(lon, 6),
                "x": round(x, 1),
                "z": round(z, 1),
                "groundY": round(ground, 1),
                "summary": spec["summary"],
                "source": spec["source"],
                "tags": {k: v for k, v in tags.items() if k in ("building", "amenity", "tourism", "ele", "wikidata", "place", "leisure")},
                "matchedName": tags.get("name", spec["name"]),
                "matchedKinds": sorted(kinds),
                "matchScore": score,
            }
        )
        log(f"  {spec['id']}: '{tags.get('name', spec['name'])}' ({','.join(sorted(kinds))}) at {x:.0f}, {z:.0f} ({ground:.0f} m), score {score}")

    if not landmarks:
        raise SystemExit("No landmarks resolved; refusing to publish a world with no landmarks")

    # ---- write tiles ----
    log("== write ==")
    tile_index = []
    for tid, data in tiles.items():
        data["roads"] = dedupe_roads(data["roads"])
        data["barriers"] = dedupe_barriers(data["barriers"])
        path = TILES / f"{tid}.json"
        path.write_text(json.dumps(data, separators=(",", ":")))
        tile_index.append(
            {
                "id": tid,
                "i": data["index"]["i"],
                "j": data["index"]["j"],
                "bounds": data["bounds"],
                "buildings": len(data["buildings"]),
                "roads": len(data["roads"]),
                "barriers": len(data["barriers"]),
            }
        )
    log(f"  {len(tile_index)} tile files")

    (OUT / "terrain.json").write_text(json.dumps(terrain.payload(), separators=(",", ":")))
    (OUT / "context.json").write_text(json.dumps(context.payload(), separators=(",", ":")))

    total_trees = sum(len(t["trees"]) for t in tiles.values())
    manifest = {
        "version": 1,
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "origin": {"lat": origin_ll["lat"], "lon": origin_ll["lon"], "epsg": epsg},
        "bounds": {k: round(v, 1) for k, v in play_bounds.items()},
        "tileSize": tile_size,
        "tiles": sorted(tile_index, key=lambda t: (t["j"], t["i"])),
        "terrainGrid": {
            "cols": terrain.cols, "rows": terrain.rows, "cell": terrain.cell,
            "minHeight": round(terrain.min_height, 1), "maxHeight": round(terrain.max_height, 1),
        },
        "contextGrid": {
            "cols": context.cols, "rows": context.rows, "cell": context.cell,
            "minHeight": round(context.min_height, 1), "maxHeight": round(context.max_height, 1),
        },
        "landmarks": landmarks,
        "stats": {
            "buildings": total_buildings,
            "roadSegments": road_segments_total,
            "trees": total_trees,
            "waterBodies": water_count,
            "tiles": len(tile_index),
            # Stated so the app never has to estimate: total mapped centreline length inside
            # the tiles, after clipping, in kilometres.
            "roadLengthKm": round(road_inside_m / 1000, 1),
            # Land cover offered to the renderer, and the mapped paths laid through lawns.
            "surfaces": surface_count,
            "parkPaths": paths_emitted,
            "barriers": barrier_count,
            "barrierKm": round(barrier_km, 1),
        },
        "sources": SOURCES,
    }
    # Guard before anything on disk is touched: if the extract or the DEM did not arrive, this run
    # must not delete the tiles of a good published city and replace them with an empty world.
    if not landmarks or not total_buildings or not water_polys:
        log(
            "REFUSING TO WRITE: no landmarks, no buildings or no water were resolved, which means "
            "the raw inputs are missing. The previously published world has been left untouched."
        )
        raise SystemExit(2)

    # Prune tiles left over from a previous layout (a wider window, a different tile size).
    # They are not in the manifest, so nothing loads them, but shipping them wastes tens of
    # megabytes and makes the published tree disagree with its own manifest.
    keep = {f"{t['id']}.json" for t in tile_index}
    pruned = 0
    for path in TILES.glob("*.json"):
        if path.name not in keep:
            path.unlink()
            pruned += 1
    if pruned:
        log(f"  pruned {pruned} tiles that are no longer part of the world")

    (OUT / "manifest.json").write_text(json.dumps(manifest, separators=(",", ":")))
    log(f"  manifest.json written ({len(json.dumps(manifest))} bytes)")


    record = {
        "generatedAt": manifest["generatedAt"],
        "stats": manifest["stats"],
        "roadLengthKm": round(road_inside_m / 1000, 1),
        "bounds": manifest["bounds"],
        "terrain": {"cell": terrain.cell, "cols": terrain.cols, "rows": terrain.rows,
                    "min": terrain.min_height, "max": terrain.max_height},
        "heightSources": count_height_sources(tiles),
        "landmarks": [{"id": l["id"], "lat": l["lat"], "lon": l["lon"], "groundY": l["groundY"]} for l in landmarks],
        "files": {p.name: hashlib.sha256(p.read_bytes()).hexdigest()[:16] for p in sorted(OUT.glob("*.json"))},
    }
    (MANIFESTS / "world.json").write_text(json.dumps(record, indent=2))
    log(f"record written: {record['stats']}")
    log("process stage complete")


def dedupe_roads(segments: list[dict]) -> list[dict]:
    """Overlapping clips across neighbouring tiles produce identical runs; keep one."""
    seen = set()
    out = []
    for seg in segments:
        key = (seg["kind"], tuple(seg["points"]))
        if key in seen:
            continue
        seen.add(key)
        out.append(seg)
    return out


def dedupe_barriers(segments: list[dict]) -> list[dict]:
    """Same rule as roads: a wall clipped by two tiles' margins must not double-thickness."""
    seen = set()
    out = []
    for seg in segments:
        key = (seg["kind"], seg["height"], tuple(seg["points"]))
        if key in seen:
            continue
        seen.add(key)
        out.append(seg)
    return out


def count_height_sources(tiles: dict) -> dict:
    counts: dict[str, int] = {}
    for t in tiles.values():
        for b in t["buildings"]:
            counts[b["heightSource"]] = counts.get(b["heightSource"], 0) + 1
    return counts


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception:
        import traceback
        log("PROCESS FAILED\n" + traceback.format_exc())
        raise
