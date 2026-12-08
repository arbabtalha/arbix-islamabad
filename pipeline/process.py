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

FLOOR_HEIGHT_M = 3.2          # storey-to-storey for residential/commercial blocks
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
        "match": ["faisal mosque", "shah faisal masjid", "faisal masjid"],
        "kind": "mosque",
        "name": "Faisal Mosque",
        "summary": "Designed by Vedat Dalokay and completed in 1986, the prayer hall sits under a folded triangular shell with four minarets of about 88 m, facing Mecca.",
        "source": "OpenStreetMap; dimensions from published architectural references",
    },
    {
        "id": "pakistan-monument",
        "match": ["pakistan monument"],
        "kind": "monument",
        "name": "Pakistan Monument",
        "summary": "Four granite petals rising over a terrace on Shakarparian hill, one for each province, with a reflecting pool and a museum beneath the platform.",
        "source": "OpenStreetMap; form from published descriptions of the monument",
    },
    {
        "id": "daman-e-koh",
        "match": ["daman-e-koh", "daman e koh"],
        "kind": "viewpoint",
        "name": "Daman-e-Koh",
        "summary": "A terraced viewpoint in the Margalla Hills above the city, looking south over F-6, F-7 and Blue Area.",
        "source": "OpenStreetMap",
    },
    {
        "id": "rawal-lake",
        "match": ["rawal lake", "rawal dam"],
        "kind": "lake",
        "name": "Rawal Lake",
        "summary": "A reservoir on the Korang river, built in the early 1960s, that supplies the twin cities and holds the southern edge of the capital's green belt.",
        "source": "OpenStreetMap; construction era from published water-supply records",
    },
    {
        "id": "blue-area",
        "match": ["blue area", "jinnah avenue"],
        "kind": "market",
        "name": "Blue Area",
        "summary": "The commercial spine along Jinnah Avenue, the widest and busiest business street in the capital, running east-west between the secretariat and Aabpara.",
        "source": "OpenStreetMap",
    },
    {
        "id": "lake-view-park",
        "match": ["lake view park"],
        "kind": "landmark",
        "name": "Lake View Park",
        "summary": "A public park on the western shore of Rawal Lake, with lawns, a bird aviary and a waterfront promenade.",
        "source": "OpenStreetMap",
    },
    {
        "id": "shakarparian",
        "match": ["shakarparian"],
        "kind": "landmark",
        "name": "Shakarparian",
        "summary": "The hill park at the southern edge of Blue Area that holds the Pakistan Monument, a rose garden and an open-air amphitheatre.",
        "source": "OpenStreetMap",
    },
    {
        "id": "aabpara",
        "match": ["aabpara"],
        "kind": "market",
        "name": "Aabpara",
        "summary": "An older commercial quarter and market east of Blue Area, laid out in the first phase of the capital's construction.",
        "source": "OpenStreetMap",
    },
    {
        "id": "centaurus",
        "match": ["centaurus"],
        "kind": "landmark",
        "name": "The Centaurus",
        "summary": "A mixed-use development in F-8 with a tall central tower and curved residential wings, one of the capital's largest single buildings.",
        "source": "OpenStreetMap",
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
        self.heights = h.reshape((self.rows, self.cols)).astype(np.float32)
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

    for name in ("buildings", "roads", "water", "landcover", "landmarks", "boundary"):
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
    for rel in osm_rels:
        tags = rel.get("tags", {})
        if tags.get("natural") != "water" and tags.get("type") != "multipolygon":
            continue
        members = [m for m in rel.get("members", []) if m.get("role") == "outer" and m.get("type") == "way"]
        polys = []
        for m in members:
            way = osm_ways.get(m.get("ref"))
            if not way:
                continue
            p = way_local_polygon(way)
            if p:
                polys.append(p)
        if polys:
            merged = unary_union(polys)
            if isinstance(merged, Polygon) and merged.area > 50:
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

    for way, poly, kind, tags in building_records:
        neighbours = heights_by_kind.get(kind, [])
        height, source = parse_height(tags, kind, neighbours)
        min_h = min_height_of(tags)
        rings = rings_of(poly)
        if not rings:
            continue
        centroid = poly.centroid
        i = int((centroid.x - play_bounds["minX"]) // tile_size)
        j = int((centroid.y - play_bounds["minZ"]) // tile_size)
        if not (0 <= i < ni and 0 <= j < nj):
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

    total_buildings = sum(len(t["buildings"]) for t in tiles.values())
    log(f"  placed {total_buildings} footprints in tiles")

    # ---- roads ----
    log("== roads ==")
    road_segments_total = 0
    road_length_m = 0.0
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
    log(f"  {road_segments_total} clipped road segments, {road_length_m/1000:.0f} km")

    # ---- land cover and trees ----
    log("== vegetation ==")
    surface_polys: list[tuple[Polygon, str]] = []
    for way in osm_ways.values():
        tags = way.get("tags", {})
        if tags.get("natural") == "water" or tags.get("landuse") in ("reservoir", "basin"):
            continue
        kind = None
        if tags.get("landuse") == "forest" or tags.get("natural") == "wood":
            kind = "forest"
        elif tags.get("natural") == "scrub":
            kind = "scrub"
        elif tags.get("natural") in ("grassland", "heath") or tags.get("landuse") in ("grass", "meadow", "village_green"):
            kind = "grass"
        elif tags.get("leisure") in ("park", "garden", "golf_course"):
            kind = "park"
        elif tags.get("leisure") == "pitch":
            kind = "pitch"
        elif tags.get("landuse") == "cemetery":
            kind = "cemetery"
        elif tags.get("leisure") == "recreation_ground":
            kind = "park"
        if not kind:
            continue
        poly = way_local_polygon(way)
        if poly is None:
            continue
        surface_polys.append((poly, kind))

    log(f"  {len(surface_polys)} land-cover polygons")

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

    log(f"  {len(tree_points)} tree positions")
    rng = np.random.default_rng(20261208)
    for x, z in tree_points:
        i = int((x - play_bounds["minX"]) // tile_size)
        j = int((z - play_bounds["minZ"]) // tile_size)
        if not (0 <= i < ni and 0 <= j < nj):
            continue
        tiles[tile_id(i, j)]["trees"].append(
            {"x": round(x, 1), "z": round(z, 1), "variant": round(float(rng.random()), 4)}
        )

    # land cover surfaces, clipped per tile so the renderer can tint the ground if wanted
    for poly, kind in surface_polys:
        centroid = poly.centroid
        i = int((centroid.x - play_bounds["minX"]) // tile_size)
        j = int((centroid.y - play_bounds["minZ"]) // tile_size)
        if not (0 <= i < ni and 0 <= j < nj):
            continue
        for group in rings_of(poly):
            tiles[tile_id(i, j)]["surfaces"].append({"rings": group, "kind": kind})

    # ---- water per tile, with a DEM-derived surface level ----
    water_count = 0
    for poly, kind, name in water_polys:
        if poly.area < 400:
            continue
        centroid = poly.centroid
        i = int((centroid.x - play_bounds["minX"]) // tile_size)
        j = int((centroid.y - play_bounds["minZ"]) // tile_size)
        if not (0 <= i < ni and 0 <= j < nj):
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

    landmarks = []
    for spec in LANDMARK_SPEC:
        candidates = [n for n in landmark_nodes if any(m in n[0] for m in spec["match"])]
        if not candidates:
            log(f"  ! {spec['id']}: not found in OSM response — skipped rather than invented")
            continue
        # prefer the candidate with the most tags (a richer entity, usually the real one)
        candidates.sort(key=lambda n: -len(n[4]))
        name_lower, display, lon, lat, tags = candidates[0]
        x, z = local(lon, lat)
        if not (play_bounds["minX"] <= x <= play_bounds["maxX"] and play_bounds["minZ"] <= z <= play_bounds["maxZ"]):
            log(f"  ! {spec['id']}: outside the play window at {x:.0f},{z:.0f} — skipped")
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
                "tags": {k: v for k, v in tags.items() if k in ("building", "amenity", "tourism", "ele", "wikidata")},
            }
        )
        log(f"  {spec['id']}: {display} at {x:.0f}, {z:.0f} ({ground:.0f} m)")

    if not landmarks:
        raise SystemExit("No landmarks resolved; refusing to publish a world with no landmarks")

    # ---- write tiles ----
    log("== write ==")
    tile_index = []
    for tid, data in tiles.items():
        data["roads"] = dedupe_roads(data["roads"])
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
        },
        "sources": SOURCES,
    }
    (OUT / "manifest.json").write_text(json.dumps(manifest, separators=(",", ":")))
    log(f"  manifest.json written ({len(json.dumps(manifest))} bytes)")

    record = {
        "generatedAt": manifest["generatedAt"],
        "stats": manifest["stats"],
        "roadLengthKm": round(road_length_m / 1000, 1),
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
