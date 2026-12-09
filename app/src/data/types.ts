/**
 * The contract between the offline geographic pipeline and the browser game.
 *
 * All horizontal coordinates are metres in a local right-handed frame:
 *   +x = east, +z = south, y = up (metres above sea level, no vertical exaggeration).
 * The pipeline writes these files; the game never invents geometry.
 */

export interface Origin {
  lat: number;
  lon: number;
  epsg: number;
}

export interface Bounds {
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
}

export interface TerrainData {
  /** Grid origin in local metres (west/north corner of the grid). */
  originX: number;
  originZ: number;
  /** Cell size in metres. */
  cell: number;
  /** Vertices per row and per column. */
  cols: number;
  rows: number;
  /** Row-major heights, row 0 is the northern edge. Metres above sea level. */
  heights: number[];
  minHeight: number;
  maxHeight: number;
}

export type RoadKind =
  | 'motorway'
  | 'trunk'
  | 'primary'
  | 'secondary'
  | 'tertiary'
  | 'residential'
  | 'service'
  | 'path';

export interface RoadSegment {
  kind: RoadKind;
  /** Width in metres, from OSM width/lanes or a documented class default. */
  width: number;
  name?: string;
  /** Flat [x, z, x, z, ...] polyline, already clipped to the tile with overlap. */
  points: number[];
}

export interface BuildingFeature {
  /**
   * One footprint: `rings[0]` is the outer ring, any later entries are holes (courtyards).
   * Each ring is a flat [x, z, x, z, ...] array in local metres.
   */
  rings: number[][];
  height: number;
  minHeight: number;
  /** How the height was obtained — surfaced in the UI so estimates are never presented as measured. */
  heightSource: 'tag:height' | 'tag:levels' | 'estimate:type' | 'estimate:context';
  kind: string;
  name?: string;
}

export interface WaterFeature {
  rings: number[][];
  /** Water surface height in metres above sea level. */
  level: number;
  kind: 'lake' | 'river' | 'canal' | 'pond';
  name?: string;
}

export interface TreeFeature {
  x: number;
  z: number;
  /** 0..1 deterministic variation handle for the renderer. */
  variant: number;
}

/**
 * Ground land cover, emitted by the pipeline from the same OSM tags the trees are placed from.
 *
 * A polygon feature carries `rings`; a walkable path through a lawn or park carries `points`
 * (a flat [x, z, ...] polyline laid along the park's own longest clear chord). The two never
 * appear together, which is why both are optional.
 */
export interface SurfaceFeature {
  rings?: number[][];
  points?: number[];
  kind: 'park' | 'forest' | 'grass' | 'scrub' | 'pitch' | 'cemetery' | 'path';
  name?: string;
}

/**
 * A mapped wall, fence, hedge or gate, swept along its own OSM centreline.
 *
 * `height` and `thickness` are the pipeline's documented numbers: read from the way's own
 * `height`/`width` tags where the map has them, otherwise the kind's default. Nothing is
 * randomised, and the tile-level stats record how many walls were guessed (`heightSource` in
 * spirit: a wall's height is either mapped or a stated default).
 */
export interface BarrierFeature {
  kind: 'wall' | 'city_wall' | 'retaining_wall' | 'wall_and_tree_row' | 'fence' | 'hedge'
    | 'ditch' | 'gate' | 'bollard' | 'lift_gate' | 'swing_gate' | 'jersey_barrier';
  /** Metres above the ground. */
  height: number;
  /** Wall thickness in metres (the box's width). */
  thickness: number;
  /** Flat [x, z, x, z, ...] centreline, already clipped to the tile with overlap. */
  points: number[];
  material?: string;
  access?: string;
}

export interface TileData {
  id: string;
  index: { i: number; j: number };
  bounds: Bounds;
  roads: RoadSegment[];
  buildings: BuildingFeature[];
  water: WaterFeature[];
  trees: TreeFeature[];
  surfaces: SurfaceFeature[];
  barriers?: BarrierFeature[];
}

export interface LandmarkData {
  id: string;
  name: string;
  kind: 'mosque' | 'monument' | 'viewpoint' | 'lake' | 'market' | 'government' | 'landmark';
  lat: number;
  lon: number;
  x: number;
  z: number;
  /** Ground elevation at the landmark, metres above sea level. */
  groundY: number;
  /** Concise, source-grounded description. */
  summary: string;
  /** Citation label shown in the game's credits panel. */
  source: string;
  /** Optional real-world attributes used by the model builder. */
  tags?: Record<string, string | number>;
}

export interface WorldManifest {
  version: number;
  generatedAt: string;
  origin: Origin;
  bounds: Bounds;
  tileSize: number;
  tiles: { id: string; i: number; j: number; bounds: Bounds; buildings: number; roads: number }[];
  /** Pixel spans of the terrain grids, which are fetched separately (they are megabytes). */
  terrainGrid: { cols: number; rows: number; cell: number; minHeight: number; maxHeight: number };
  contextGrid: { cols: number; rows: number; cell: number; minHeight: number; maxHeight: number };
  landmarks: LandmarkData[];
  stats: {
    buildings: number;
    roadSegments: number;
    trees: number;
    waterBodies: number;
    tiles: number;
    /** Total mapped centreline length inside the tiles, in kilometres. */
    roadLengthKm: number;
  };
  sources: { name: string; url: string; license: string; usedFor: string }[];
}

export interface Vec2 {
  x: number;
  z: number;
}
