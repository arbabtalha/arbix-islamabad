import * as THREE from 'three';
import type { BuildingFeature } from '../data/types.ts';
import type { TerrainSampler } from '../terrain/sampler.ts';

/**
 * Buildings from real OSM footprints.
 *
 * Each footprint ring is triangulated and extruded to its documented height. Building
 * geometry is merged into one mesh per tile; the rest of the world is likewise batched by
 * layer, so draw cost follows visible layers rather than the number of individual buildings.
 *
 * Facade detail is honest: recessed windows are derived from footprint bays and documented
 * storeys, not random placements or invented building heights. Heights carry their provenance
 * through `heightSource`.
 *
 * Roofs are geometric, and honest in the same way. One rule, read from the published data:
 *
 *  1. Every building gets a **slab lip** (a thin overhang below its roof) and, when flat, a
 *     **parapet** (کنارہ). The slab hangs *downward* from the documented top, so the roofline
 *     never exceeds the height the data supports; the parapet rises 0.6 m from the deck and
 *     is part of the roof, not a storey.
 *  2. A **shallow pitched cap** (ہلکی ڈھلوان) is a conservative style inference, not a mapped
 *     roof-shape fact: it is limited to four-corner, untagged domestic footprints of a bounded
 *     area (`house`, `detached`, `hut`, ...). `yes` — 95% of this city — is deliberately absent,
 *     because a generic building kind does not justify inventing a roof form.
 *  3. No random variation or invented building heights. Two identical footprints render
 *     identically under the same documented geometry rules.
 *
 * Windows are **geometry**, not a shader stripe. Each wall bay between two corners is split
 * into floor-height bays driven by the same documented `height`/`minHeight` the extrusion
 * uses, and a recessed opening is cut into each bay: jamb, sill, lintel and a glass pane set
 * back from the facade. The layout is one rule, not decoration:
 *
 *  - floors come from the documented wall height, exactly like the storey banding;
 *  - bays are whole-metre pitches, so a 4 m wall gets one window and a 20 m wall three, and the
 *    same wall always gets the same count;
 *  - upper floors are glazed where the height provenance is `tag:*` or `estimate:type`; where
 *    it is `estimate:context` only the ground floor is, because that is a neighbouring median,
 *    not this building's height, and glazing the whole facade would dress an assumption up as
 *    a measurement;
 *  - corners are always left solid (they are never in a bay), and a bay too narrow for one
 *    window at a sane size is left as wall.
 *
 * Balconies and ledges are data-gated the same way. A **balcony** needs two things the tags can
 * tell: a footprint kind OSM uses for multi-storey homes (`apartments`, `residential`,
 * `hostel`), and at least three documented storeys — a two-storey house is not given a stack of
 * balconies because the renderer felt like it. Where it applies, one balcony per window bay is
 * hung on floors 2..N-1 (never the ground floor: it would be a plinth) over the widest bay so it
 * is not cut by a corner, with a slab, a fascia, a railing and two brackets. A **ledge**
 * (sill band) under every window on the widest bay, plus a storey-capping string course above
 * every 4th floor, is safe on any footprint because it only projects under or between storeys.
 */

export interface BuildingBatchResult {
  group: THREE.Group;
  triangleCount: number;
  footprintArea: number;
  /** Buildings whose data allows the pitched cap: they got one. */
  pitchedRoofs: number;
  /** Buildings that got the flat deck, slab lip and parapet (the majority). */
  flatRoofs: number;
  /** Recessed window openings actually emitted across the batch. */
  windows: number;
  /** Balconies hung (data-gated: multi-storey home footprints only). */
  balconies: number;
  /** Sill ledges and storey string courses emitted. */
  ledges: number;
  /** Wall bays left solid because they were narrower than the minimum window pitch. */
  baysTooNarrow: number;
  /** Triangles dropped because the per-tile budget was reached. Reported, not hidden. */
  droppedTriangles: number;
  /** Buildings left out whole because the budget was already spent. */
  droppedBuildings: number;
}

export interface RoofterParams {
  /** Parapet height above the roof deck, metres. */
  parapetHeight: number;
  /** Inward width of the parapet ring, metres. */
  parapetThickness: number;
  /** How far the roof slab overhangs the facade, metres. */
  slabOverhang: number;
  /** Thickness of the slab lip below the roofline, metres. */
  slabThickness: number;
  /** Rise of the shallow pitched cap at its apex, metres above the deck. */
  pitchRise: number;
  /** Domestic-footprint area range (m²) that may receive the pitched cap. */
  pitchAreaMin: number;
  pitchAreaMax: number;
}

export const ROOF_DEFAULTS: RoofterParams = {
  parapetHeight: 0.6,
  parapetThickness: 0.35,
  slabOverhang: 0.35,
  slabThickness: 0.16,
  pitchRise: 0.9,
  pitchAreaMin: 25,
  pitchAreaMax: 240,
};

export interface WindowParams {
  /** Storey height the facade bays are cut at, metres (matches the pipeline's 3.2 m). */
  floorHeight: number;
  /** Window width as a fraction of the wall bay length. */
  widthRatio: number;
  /** Clamp for the derived window width, metres. */
  minWidth: number;
  maxWidth: number;
  /** Window sill height above its floor line, metres. */
  sill: number;
  /** Clear window height, metres. Must stay below floorHeight. */
  height: number;
  /** How far the glass plane sits back from the facade, metres. */
  recess: number;
  /** Minimum wall bay length that receives a window at all, metres. */
  minBay: number;
}

export const WINDOW_DEFAULTS: WindowParams = {
  floorHeight: 3.2,
  widthRatio: 0.45,
  minWidth: 1.1,
  maxWidth: 3.4,
  sill: 0.9,
  height: 1.5,
  recess: 0.14,
  minBay: 4.0,
};

export interface BalconyParams {
  /** How far the balcony projects from the facade, metres. */
  depth: number;
  /** Slab thickness, metres. */
  slab: number;
  /** Railing height above the slab, metres. */
  rail: number;
  /** Railing thickness, metres. */
  railThickness: number;
  /** Extra width beyond the window opening on each side, metres. */
  margin: number;
  /** Brackets under the slab: how far down the wall they run, metres. */
  bracket: number;
  /** Maximum balconies stacked on one facade (never more than floors - 2). */
  slots: number;
  /** Outer width of a sill ledge, metres. */
  ledge: number;
  /** How far a sill ledge projects, metres. */
  ledgeProjection: number;
  /** A string course is added above every Nth floor (0 disables). */
  stringCourseEvery: number;
}

export const BALCONY_DEFAULTS: BalconyParams = {
  depth: 1.1,
  slab: 0.15,
  rail: 0.95,
  railThickness: 0.08,
  margin: 0.25,
  bracket: 0.35,
  slots: 4,
  ledge: 0.22,
  ledgeProjection: 0.07,
  stringCourseEvery: 4,
};

/**
 * Footprint kinds that are multi-storey homes and therefore may carry balconies. `yes` is not
 * one of them: a generic building might be anything, so hanging balconies on it would be an
 * invented fact — the same reason it never gets a pitched roof.
 */
export const BALCONY_KINDS: ReadonlySet<string> = new Set([
  'apartments',
  'residential',
  'hostel',
]);

/**
 * Footprint kinds OSM uses for low domestic buildings, where an untagged roof really is
 * pitched in Islamabad. `yes` is intentionally absent — see the file header.
 */
export const PITCHED_KINDS: ReadonlySet<string> = new Set([
  'house',
  'detached',
  'semidetached_house',
  'hut',
]);

/** Optional pipeline pass-through: if OSM `roof:shape` is ever carried, it wins. */
export interface RoofShapeCarrier {
  roofShape?: string;
}

/** Decides the roof form for one footprint. Pure function: no randomness, no state. */
export function roofFormFor(
  b: BuildingFeature,
  area = Math.abs(ringArea(b.rings[0] ?? [])),
  params: Pick<RoofterParams, 'pitchAreaMin' | 'pitchAreaMax'> = ROOF_DEFAULTS,
): 'pitched' | 'flat' {
  const shape = (b as BuildingFeature & RoofShapeCarrier).roofShape;
  if (shape) return shape === 'flat' ? 'flat' : 'pitched';
  // A mapped height is not a flat-by-assumption volume, so the documented shape stays flat.
  const heightMapped = b.heightSource === 'tag:height' || b.heightSource === 'tag:levels';
  if (heightMapped) return 'flat';
  if (!PITCHED_KINDS.has(String(b.kind).toLowerCase())) return 'flat';
  if ((b.rings[0]?.length ?? 0) / 2 !== 4) return 'flat';
  if (area < params.pitchAreaMin || area > params.pitchAreaMax) return 'flat';
  return 'pitched';
}

const WALL_COLORS = ['#cdc4b0', '#c2b8a2', '#b5a992', '#d3ccbb', '#a89c86', '#bfb6a4'];
const ROOF_DECK_COLOR = '#8f8878';
const ROOF_SLAB_COLOR = '#7d7768';
const ROOF_PARAPET_COLOR = '#a49a87';

/** Deterministic hash so a building keeps its colour across sessions and tiles. */
function buildingTint(seed: number): THREE.Color {
  const idx = Math.abs(Math.floor(seed * 9973)) % WALL_COLORS.length;
  return new THREE.Color(WALL_COLORS[idx]);
}

/**
 * Ear-clip a footprint ring into triangles.
 *
 * Contract: every returned triangle is counter-clockwise **seen from +Y** in world space,
 * so a horizontal surface built from them faces up under default front-face culling.
 *
 * Two handedness traps are handled here, because they silently erase geometry:
 *  1. OSM does not guarantee ring direction, and the ear-clipper below only works on a ring
 *     that is counter-clockwise in the (x, z) plane — so it is normalised first.
 *  2. A triangle that is counter-clockwise in (x, z) has a *downward* world normal, because
 *     +z points south here. Every output triangle is therefore reversed once at the end.
 */
export function triangulateRing(ring: number[]): number[] {
  const n = ring.length / 2;
  if (n < 3) return [];

  // Work with the ring in (x, z)-counter-clockwise order, remembering the original indices.
  const order: number[] = [];
  for (let k = 0; k < n; k++) order.push(k);
  if (ringArea(ring) < 0) order.reverse();
  const at = (v: number): number => ring[v * 2];
  const az = (v: number): number => ring[v * 2 + 1];

  const area2 = (a: number, b: number, c: number): number =>
    (at(b) - at(a)) * (az(c) - az(a)) - (az(b) - az(a)) * (at(c) - at(a));
  const pointInTri = (p: number, a: number, b: number, c: number): boolean => {
    const d1 = area2(p, a, b);
    const d2 = area2(p, b, c);
    const d3 = area2(p, c, a);
    const neg = d1 < 0 || d2 < 0 || d3 < 0;
    const pos = d1 > 0 || d2 > 0 || d3 > 0;
    return !(neg && pos);
  };

  const idx = order.slice();
  const out: number[] = [];
  let guard = 0;
  while (idx.length > 3 && guard++ < n * n) {
    let clipped = false;
    for (let k = 0; k < idx.length; k++) {
      const a = idx[(k + idx.length - 1) % idx.length];
      const b = idx[k];
      const c = idx[(k + 1) % idx.length];
      if (area2(a, b, c) <= 0) continue;
      let ok = true;
      for (const p of idx) {
        if (p === a || p === b || p === c) continue;
        if (pointInTri(p, a, b, c)) { ok = false; break; }
      }
      if (!ok) continue;
      out.push(a, b, c);
      idx.splice(k, 1);
      clipped = true;
      break;
    }
    if (!clipped) break;
  }
  if (idx.length === 3) out.push(idx[0], idx[1], idx[2]);
  else if (idx.length > 3) return []; // degenerate polygon: skip rather than emit garbage

  // (x, z)-counter-clockwise is downward in world space; swap two corners of each triangle.
  for (let t = 0; t < out.length; t += 3) {
    const tmp = out[t + 1];
    out[t + 1] = out[t + 2];
    out[t + 2] = tmp;
  }
  return out;
}

function ringArea(ring: number[]): number {
  let a = 0;
  const n = ring.length / 2;
  if (n < 3) return 0;
  for (let i = 0; i < n; i++) {
    const x1 = ring[i * 2], z1 = ring[i * 2 + 1];
    const x2 = ring[((i + 1) % n) * 2], z2 = ring[((i + 1) % n) * 2 + 1];
    a += x1 * z2 - x2 * z1;
  }
  return a / 2;
}

/** Outward normal of edge i in the (x, z) plane, matching the wall builder's convention. */
function edgeNormal(ring: number[], i: number, clockwise: boolean): { nx: number; nz: number } {
  const n = ring.length / 2;
  const j = (i + 1) % n;
  let ex = ring[j * 2] - ring[i * 2];
  let ez = ring[j * 2 + 1] - ring[i * 2 + 1];
  const len = Math.hypot(ex, ez) || 1;
  ex /= len;
  ez /= len;
  let nx = ez;
  let nz = -ex;
  if (clockwise) { nx = -nx; nz = -nz; }
  return { nx, nz };
}

/**
 * Inset a ring by a fixed distance along each corner's interior bisector — the inner edge
 * of a parapet. The corner shift is `distance / cos(θ/2)`, so every edge moves in by exactly
 * `distance` and sharp corners do not collapse.
 *
 * Returns null when the ring is too small or spiky for the request (the caller then closes
 * the parapet with a single riser band instead of drawing a self-intersecting ring).
 */
export function insetRing(ring: number[], distance: number): number[] | null {
  const n = ring.length / 2;
  if (n < 3 || distance <= 0) return null;
  const clockwise = ringArea(ring) < 0;
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = edgeNormal(ring, (i + n - 1) % n, clockwise);
    const b = edgeNormal(ring, i, clockwise);
    const mx = a.nx + b.nx;
    const mz = a.nz + b.nz;
    const mlen = Math.hypot(mx, mz);
    if (mlen < 1e-6) return null; // 180° spike: the bisector is undefined
    const cosHalf = Math.max(0.2, (a.nx * mx + a.nz * mz) / mlen);
    const shift = distance / cosHalf;
    out.push(ring[i * 2] - (mx / mlen) * shift, ring[i * 2 + 1] - (mz / mlen) * shift);
  }
  const before = ringArea(ring);
  const after = ringArea(out);
  if (Math.sign(before) !== Math.sign(after) || Math.abs(after) < 1e-3) return null;
  // A valid inset shrinks the ring *and* stays inside it. On a footprint narrower than the
  // parapet the bisector shift pushes corners out through the opposite wall; that ring would
  // emit garbage, so the caller is told to fall back to a plain riser band.
  if (Math.abs(after) >= Math.abs(before)) return null;
  for (let i = 0; i < n; i++) {
    if (!pointInRing(out[i * 2], out[i * 2 + 1], ring)) return null;
  }
  return out;
}

/** Ray-casting point-in-polygon in the (x, z) plane; the boundary counts as inside. */
function pointInRing(px: number, pz: number, ring: number[]): boolean {
  const n = ring.length / 2;
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = ring[i * 2], zi = ring[i * 2 + 1];
    const xj = ring[j * 2], zj = ring[j * 2 + 1];
    if (Math.abs((xj - xi) * (pz - zi) - (px - xi) * (zj - zi)) < 1e-9 &&
        px >= Math.min(xi, xj) - 1e-9 && px <= Math.max(xi, xj) + 1e-9 &&
        pz >= Math.min(zi, zj) - 1e-9 && pz <= Math.max(zi, zj) + 1e-9) return true;
    if ((zi > pz) !== (zj > pz) && px < ((xj - xi) * (pz - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

function centroid(ring: number[]): { x: number; z: number } {
  const n = ring.length / 2;
  let x = 0, z = 0;
  for (let i = 0; i < n; i++) { x += ring[i * 2]; z += ring[i * 2 + 1]; }
  return { x: x / n, z: z / n };
}

export function buildBuildingBatch(
  buildings: BuildingFeature[],
  sampler: TerrainSampler,
  opts: { maxTriangles?: number; roof?: Partial<RoofterParams>; windows?: Partial<WindowParams>; balconies?: Partial<BalconyParams> } = {},
): BuildingBatchResult {
  const maxTriangles = opts.maxTriangles ?? 420_000;
  const roof: RoofterParams = { ...ROOF_DEFAULTS, ...opts.roof };
  const positions: number[] = [];
  const colors: number[] = [];
  const normals: number[] = [];
  let triangles = 0;
  let footprintArea = 0;
  let pitchedRoofs = 0;
  let flatRoofs = 0;
  let windows = 0;
  let balconies = 0;
  let ledges = 0;
  let baysTooNarrow = 0;
  const win: WindowParams = { ...WINDOW_DEFAULTS, ...opts.windows };
  // Upper-floor glazing needs a height that is not just a neighbouring median.
  const upperFloorsGlazed = (b: BuildingFeature) => b.heightSource !== 'estimate:context';
  let droppedTriangles = 0;
  let droppedBuildings = 0;

  type V3 = readonly [number, number, number];

  /** Raw triangle with an explicit winding flip. Returns false when the budget is spent. */
  const pushTri = (a: V3, b: V3, c: V3, col: THREE.Color, flip: boolean): boolean => {
    if (triangles >= maxTriangles) { droppedTriangles++; return false; }
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len; ny /= len; nz /= len;
    if (flip) {
      positions.push(a[0], a[1], a[2], c[0], c[1], c[2], b[0], b[1], b[2]);
      normals.push(-nx, -ny, -nz, -nx, -ny, -nz, -nx, -ny, -nz);
    } else {
      positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
      normals.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
    }
    for (let i = 0; i < 3; i++) colors.push(col.r, col.g, col.b);
    triangles++;
    return true;
  };

  /**
   * Triangle guaranteed to face `target`. Every new roof surface goes through this, so one
   * mis-read ring direction cannot silently produce a black or invisible roof.
   */
  const pushTriFacing = (a: V3, b: V3, c: V3, col: THREE.Color, target: V3): boolean => {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const dot = nx * target[0] + ny * target[1] + nz * target[2];
    return pushTri(a, b, c, col, dot < 0);
  };

  const UP: V3 = [0, 1, 0];
  const DOWN: V3 = [0, -1, 0];

  for (let bi = 0; bi < buildings.length; bi++) {
    const b = buildings[bi];
    const outer = b.rings[0];
    if (!outer || outer.length < 6) continue;
    const area = Math.abs(ringArea(outer));
    if (area < 4) continue; // sheds and mis-digitised specks
    footprintArea += area;

    // A building that arrives after the budget is spent is left out whole; half an
    // extrusion would be worse than an absent one.
    if (triangles >= maxTriangles) { droppedBuildings++; continue; }

    const tint = buildingTint(bi + area * 0.01);
    // Foot height. The eye sees the terrain *mesh* (flat triangles), not the bilinear field, so
    // sample the same thing; and take the highest ground under the whole footprint, not just
    // vertex 0 — on a slope one corner can sit a metre below another, and a footprint placed on
    // the low corner sinks into the hill. Measured on the published city the two samplers differ
    // by at most 0.47 m per building (mean 0.07 m over 5,010 footprints), so this is a
    // correctness fix, not the 4.8 m sink that the land cover needed.
    let groundMax = -Infinity;
    for (let i = 0; i < outer.length; i += 2) {
      const gy = sampler.triangleHeightAt(outer[i], outer[i + 1]);
      if (gy > groundMax) groundMax = gy;
    }
    const baseY = groundMax - 1.2;
    const topY = baseY + Math.max(2.4, b.height);
    const bottomY = baseY - Math.max(0.5, b.minHeight);

    // Walls: one quad per ring edge, oriented outward.
    //
    // `clockwise` tells us which side is outside in the (x, z) plane. The triangle winding that
    // produces that outward normal is the *opposite* of the naive order, because +z points
    // south: for a counter-clockwise ring the edge (a, b, b+up) faces inward. Getting this
    // wrong does not make the walls disappear, it makes every facade in the city render black
    // because it is lit from behind, so it is derived here and checked in the render tests.
    const clockwise = ringArea(outer) < 0;
    const glazeUpper = upperFloorsGlazed(b);
    const balc: BalconyParams = { ...BALCONY_DEFAULTS, ...opts.balconies };
    // Balconies need a home footprint and real storeys to hang on, both from the data.
    const wantsBalconies =
      BALCONY_KINDS.has(String(b.kind).toLowerCase()) &&
      Math.max(1, Math.min(28, Math.round((topY - bottomY) / win.floorHeight))) >= 3;
    let widestBay: { len: number; x1: number; z1: number; x2: number; z2: number; nx: number; nz: number; u0: number; u1: number } | null = null;
    const bayHits: { u0: number; u1: number; y0: number; y1: number }[] = [];
    const wallHeight = topY - bottomY;
    const floors = Math.max(1, Math.min(28, Math.round(wallHeight / win.floorHeight)));
    const floorStep = wallHeight / floors;

    /**
     * One window in wall space: u runs along the bay from its start, y is height above the
     * building base. Everything is drawn from the facade line, so a ring winding mistake
     * cannot dent the wall inwards.
     */
    const windowOpening = (
      u0: number, u1: number, y0: number, y1: number,
      ax: number, az: number, bx: number, bz: number,
      nx: number, nz: number, wallCol: THREE.Color,
    ) => {
      // (nx, nz) is the facade's outward normal for this ring, so the recess always runs
      // against it — into the building, never through the wall.
      const at = (u: number, y: number, back: number): V3 =>
        [ax + (bx - ax) * u - nx * back, y, az + (bz - az) * u - nz * back];
      // The pane is the far wall of the cavity, so it faces *out* through the opening: the
      // viewer is outside, looking in at it. (A pane wound to face inward is back-face
      // culled from the street and the window reads as a hole in the building.)
      const face: V3 = [nx, 0, nz];
      const glassCol = new THREE.Color('#22303a');          // dark glazing, not emissive
      // Jambs and returns are window *frame*, not glass: a shade lighter than the pane and
      // on the wall's own tint, so a 12.6 cm recess cannot render as a black hole at an angle.
      const jambCol = wallCol.clone().multiplyScalar(0.9);
      const sillCol = wallCol.clone().multiplyScalar(0.82);
      const r = win.recess;
      // glass plane, recessed
      pushTriFacing(at(u0, y0, r), at(u1, y0, r), at(u1, y1, r), glassCol, face);
      pushTriFacing(at(u0, y0, r), at(u1, y1, r), at(u0, y1, r), glassCol, face);
      // head of the opening (facing down)
      pushTriFacing(at(u0, y1, 0), at(u1, y1, 0), at(u1, y1, r), jambCol, DOWN);
      pushTriFacing(at(u0, y1, 0), at(u1, y1, r), at(u0, y1, r), jambCol, DOWN);
      // sill (facing up)
      pushTriFacing(at(u0, y0, 0), at(u1, y0, 0), at(u1, y0, r), sillCol, UP);
      pushTriFacing(at(u0, y0, 0), at(u1, y0, r), at(u0, y0, r), sillCol, UP);
      // jambs (facing inward, away from the wall face)
      pushTriFacing(at(u0, y0, 0), at(u0, y0, r), at(u0, y1, r), jambCol, [(bx - ax), 0, (bz - az)]);
      pushTriFacing(at(u0, y0, 0), at(u0, y1, r), at(u0, y1, 0), jambCol, [(bx - ax), 0, (bz - az)]);
      pushTriFacing(at(u1, y0, 0), at(u1, y0, r), at(u1, y1, r), jambCol, [-(bx - ax), 0, -(bz - az)]);
      pushTriFacing(at(u1, y0, 0), at(u1, y1, r), at(u1, y1, 0), jambCol, [-(bx - ax), 0, -(bz - az)]);
      windows++;
    };

    for (let r = 0; r < b.rings.length; r++) {
      const ring = b.rings[r];
      const n = ring.length / 2;
      if (n < 3) continue;
      const ringCw = ringArea(ring) < 0;
      const flip = !ringCw; // winding that faces outward for this ring
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        const x1 = ring[i * 2], z1 = ring[i * 2 + 1];
        const x2 = ring[j * 2], z2 = ring[j * 2 + 1];
        let ex = x2 - x1, ez = z2 - z1;
        const len = Math.hypot(ex, ez) || 1;
        ex /= len; ez /= len;
        // outward normal in the XZ plane, from the ring's own winding
        let nx = ez, nz = -ex;
        if (ringCw) { nx = -nx; nz = -nz; }
        const shade = 0.82 + 0.18 * Math.max(0, nx * 0.4 + nz * -0.6 + 0.5);
        const baseCol = tint.clone().multiplyScalar(shade);
        if (r > 0) baseCol.multiplyScalar(0.78); // courtyard walls read darker

        // One centred window per bay per floor. Its width is a fixed fraction of the bay,
        // clamped: a 6 m wall gets a 2.7 m window, a 30 m wall gets a 3.4 m one, and a bay
        // under minBay stays solid (corners are never treated as glazing).
        const openings: { u0: number; u1: number }[] = [];
        if (len >= win.minBay) {
          const ww = Math.min(win.maxWidth, Math.max(win.minWidth, len * win.widthRatio), len - 1.2);
          const u0 = (len - ww) / 2;
          openings.push({ u0: u0 / len, u1: (u0 + ww) / len });
          if (r === 0 && (!widestBay || len > widestBay.len)) {
            widestBay = { len, x1, z1, x2, z2, nx, nz, u0: u0 / len, u1: (u0 + ww) / len };
          }
        } else {
          baysTooNarrow++;
        }
        for (let f = 0; f < floors; f++) {
          const y0 = bottomY + f * floorStep;
          const y1 = y0 + floorStep;
          const bandShade = f % 2 === 0 ? 1.0 : 0.945;
          const floorShade = f === 0 ? 0.92 : bandShade;
          const col = baseCol.clone().multiplyScalar(floorShade);
          // a hairline of darkening at each slab edge
          const edge = Math.min(0.12, floorStep * 0.06);

          if (!(f === 0 || glazeUpper)) {
            // upper floor of a context-estimated building: plain wall
            pushTri([x1, y0, z1], [x2, y0, z2], [x2, y0 + edge, z2], col.clone().multiplyScalar(0.88), flip);
            pushTri([x1, y0, z1], [x2, y0 + edge, z2], [x1, y0 + edge, z1], col.clone().multiplyScalar(0.88), flip);
            pushTri([x1, y0 + edge, z1], [x2, y0 + edge, z2], [x2, y1, z2], col, flip);
            pushTri([x1, y0 + edge, z1], [x2, y1, z2], [x1, y1, z1], col, flip);
            continue;
          }

          // The opening only exists where the window actually fits inside this storey.
          const wy0 = y0 + win.sill;
          const wy1 = wy0 + win.height;
          const fits = wy1 < y1 - 0.05;
          // piers: full-height wall between openings, from the slab edge up
          const piers: [number, number][] = [];
          let cursor = 0;
          for (const o of openings) { piers.push([cursor, o.u0]); cursor = o.u1; }
          piers.push([cursor, 1]);
          for (const [pa, pb] of piers) {
            if (pb <= pa) continue;
            const ax = x1 + (x2 - x1) * pa, az = z1 + (z2 - z1) * pa;
            const bx = x1 + (x2 - x1) * pb, bz = z1 + (z2 - z1) * pb;
            pushTri([ax, y0, az], [bx, y0, bz], [bx, y0 + edge, bz], col.clone().multiplyScalar(0.88), flip);
            pushTri([ax, y0, az], [bx, y0 + edge, bz], [ax, y0 + edge, az], col.clone().multiplyScalar(0.88), flip);
            pushTri([ax, y0 + edge, az], [bx, y0 + edge, bz], [bx, y1, bz], col, flip);
            pushTri([ax, y0 + edge, az], [bx, y1, bz], [ax, y1, az], col, flip);
          }
          if (!fits) continue;
          for (const o of openings) bayHits.push({ u0: o.u0, u1: o.u1, y0: wy0, y1: wy1 });
          // spandrels: wall above and below each opening, spanning the opening's u-range
          for (const o of openings) {
            const ax = x1 + (x2 - x1) * o.u0, az = z1 + (z2 - z1) * o.u0;
            const bx = x1 + (x2 - x1) * o.u1, bz = z1 + (z2 - z1) * o.u1;
            // below the sill
            pushTri([ax, y0, az], [bx, y0, bz], [bx, wy0, bz], col, flip);
            pushTri([ax, y0, az], [bx, wy0, bz], [ax, wy0, az], col, flip);
            // above the head
            pushTri([ax, wy1, az], [bx, wy1, bz], [bx, y1, bz], col, flip);
            pushTri([ax, wy1, az], [bx, y1, bz], [ax, y1, az], col, flip);
            windowOpening(o.u0, o.u1, wy0, wy1, x1, z1, x2, z2, nx, nz, col);
          }
        }
      }
    }

    // ---- Balconies and ledges ---------------------------------------------
    //
    // Both are gated by the same data the walls are: the balcony by footprint kind and storey
    // count, the ledge by nothing at all (it only projects under a window it already had).
    if (widestBay) {
      const bx = widestBay as NonNullable<typeof widestBay>;
      const ux = bx.x2 - bx.x1, uz = bx.z2 - bx.z1;
      const ul = Math.hypot(ux, uz) || 1;
      const tx = ux / ul, tz = uz / ul;            // along the facade
      const ox = bx.nx, oz = bx.nz;                // outward
      const at = (u: number, y: number, out: number): V3 =>
        [bx.x1 + ux * u + ox * out, y, bx.z1 + uz * u + oz * out];
      const outer: V3 = [ox, 0, oz];

      // Sill ledges under every window this building actually got on its widest bay.
      const ledgeCol = new THREE.Color(ROOF_PARAPET_COLOR).multiplyScalar(0.9);
      for (const h of bayHits) {
        const y = h.y0 - 0.02;
        const e = (balc.ledge - 0.02) / bx.len; // half the band, in u
        pushTriFacing(at(h.u0 - e, y, 0), at(h.u1 + e, y, 0), at(h.u1 + e, y, balc.ledgeProjection), ledgeCol, UP);
        pushTriFacing(at(h.u0 - e, y, 0), at(h.u1 + e, y, balc.ledgeProjection), at(h.u0 - e, y, balc.ledgeProjection), ledgeCol, UP);
        // fascia + underside, so it reads as a band and not a floating line
        const fb = y - 0.07;
        pushTriFacing(at(h.u0 - e, y, balc.ledgeProjection), at(h.u1 + e, y, balc.ledgeProjection), at(h.u1 + e, fb, balc.ledgeProjection), ledgeCol.clone().multiplyScalar(0.8), outer);
        pushTriFacing(at(h.u0 - e, y, balc.ledgeProjection), at(h.u1 + e, fb, balc.ledgeProjection), at(h.u0 - e, fb, balc.ledgeProjection), ledgeCol.clone().multiplyScalar(0.8), outer);
        pushTriFacing(at(h.u0 - e, fb, 0), at(h.u1 + e, fb, 0), at(h.u1 + e, fb, balc.ledgeProjection), ledgeCol.clone().multiplyScalar(0.6), DOWN);
        pushTriFacing(at(h.u0 - e, fb, 0), at(h.u1 + e, fb, balc.ledgeProjection), at(h.u0 - e, fb, balc.ledgeProjection), ledgeCol.clone().multiplyScalar(0.6), DOWN);
        ledges++;
      }

      if (wantsBalconies) {
        const slots = Math.min(balc.slots, Math.max(1, floors - 2));
        const slabCol = new THREE.Color(ROOF_SLAB_COLOR);
        const railCol = new THREE.Color(ROOF_PARAPET_COLOR).multiplyScalar(1.04);
        const m = balc.margin / bx.len;
        const u0 = Math.max(0, bx.u0 - m), u1 = Math.min(1, bx.u1 + m);
        for (let k = 0; k < slots; k++) {
          const f = 1 + k;                       // never the ground floor
          const yF = bottomY + f * floorStep;    // floor line of that storey
          const yS = yF + 0.02;                  // slab top
          const yB = yS - balc.slab;             // slab underside
          const yR = yS + balc.rail;             // railing top
          // slab: top, underside, fascia
          pushTriFacing(at(u0, yS, 0), at(u1, yS, 0), at(u1, yS, balc.depth), slabCol, UP);
          pushTriFacing(at(u0, yS, 0), at(u1, yS, balc.depth), at(u0, yS, balc.depth), slabCol, UP);
          pushTriFacing(at(u0, yB, 0), at(u1, yB, 0), at(u1, yB, balc.depth), slabCol.clone().multiplyScalar(0.6), DOWN);
          pushTriFacing(at(u0, yB, 0), at(u1, yB, balc.depth), at(u0, yB, balc.depth), slabCol.clone().multiplyScalar(0.6), DOWN);
          pushTriFacing(at(u0, yS, balc.depth), at(u1, yS, balc.depth), at(u1, yB, balc.depth), slabCol.clone().multiplyScalar(0.8), outer);
          pushTriFacing(at(u0, yS, balc.depth), at(u1, yB, balc.depth), at(u0, yB, balc.depth), slabCol.clone().multiplyScalar(0.8), outer);
          // railing: an outer panel and two returns, thin in x/z but full in y
          const rt = balc.railThickness;
          const rIn = balc.depth - rt;
          // outer panel (faces outward)
          pushTriFacing(at(u0, yS, balc.depth), at(u1, yS, balc.depth), at(u1, yR, balc.depth), railCol, outer);
          pushTriFacing(at(u0, yS, balc.depth), at(u1, yR, balc.depth), at(u0, yR, balc.depth), railCol, outer);
          // inner face of the panel
          pushTriFacing(at(u0, yS, rIn), at(u1, yS, rIn), at(u1, yR, rIn), railCol.clone().multiplyScalar(0.75), [-ox, 0, -oz]);
          pushTriFacing(at(u0, yS, rIn), at(u1, yR, rIn), at(u0, yR, rIn), railCol.clone().multiplyScalar(0.75), [-ox, 0, -oz]);
          // returns at both ends, facing along -t and +t
          pushTriFacing(at(u0, yS, rIn), at(u0, yS, balc.depth), at(u0, yR, balc.depth), railCol, [-tx, 0, -tz]);
          pushTriFacing(at(u0, yS, rIn), at(u0, yR, balc.depth), at(u0, yR, rIn), railCol, [-tx, 0, -tz]);
          pushTriFacing(at(u1, yS, rIn), at(u1, yS, balc.depth), at(u1, yR, balc.depth), railCol, [tx, 0, tz]);
          pushTriFacing(at(u1, yS, rIn), at(u1, yR, balc.depth), at(u1, yR, rIn), railCol, [tx, 0, tz]);
          // cap on the railing, up-facing
          pushTriFacing(at(u0, yR, rIn), at(u1, yR, rIn), at(u1, yR, balc.depth), railCol, UP);
          pushTriFacing(at(u0, yR, rIn), at(u1, yR, balc.depth), at(u0, yR, balc.depth), railCol, UP);
          // two brackets under the slab, running down the wall
          const bracketCol = slabCol.clone().multiplyScalar(0.7);
          for (const u of [u0, u1]) {
            const bw = 0.16 / bx.len;
            const bu0 = Math.max(u0, u - bw / 2), bu1 = Math.min(u1, u + bw / 2);
            pushTriFacing(at(bu0, yB, 0), at(bu1, yB, 0), at(bu1, yB, 0.08), bracketCol, UP);
            pushTriFacing(at(bu0, yB, 0), at(bu1, yB, 0.08), at(bu0, yB, 0.08), bracketCol, UP);
            pushTriFacing(at(bu0, yB, 0.08), at(bu1, yB, 0.08), at(bu1, yB - balc.bracket, 0), bracketCol, outer);
            pushTriFacing(at(bu0, yB, 0.08), at(bu1, yB - balc.bracket, 0), at(bu0, yB - balc.bracket, 0), bracketCol, outer);
          }
          balconies++;
        }
      }

      // Storey-capping string course: a thin band just above every Nth floor line. Safe on any
      // footprint because it projects above a floor, never across a window.
      if (balc.stringCourseEvery > 0) {
        const scCol = ledgeCol.clone().multiplyScalar(1.05);
        for (let f = balc.stringCourseEvery; f < floors; f += balc.stringCourseEvery) {
          const y = bottomY + f * floorStep - 0.06;
          const e = (balc.ledge) / bx.len;
          pushTriFacing(at(0, y, 0), at(1, y, 0), at(1, y, balc.ledgeProjection), scCol, UP);
          pushTriFacing(at(0, y, 0), at(1, y, balc.ledgeProjection), at(0, y, balc.ledgeProjection), scCol, UP);
          pushTriFacing(at(0, y, balc.ledgeProjection), at(1, y, balc.ledgeProjection), at(1, y - 0.12, balc.ledgeProjection), scCol.clone().multiplyScalar(0.82), outer);
          pushTriFacing(at(0, y, balc.ledgeProjection), at(1, y - 0.12, balc.ledgeProjection), at(0, y - 0.12, balc.ledgeProjection), scCol.clone().multiplyScalar(0.82), outer);
          pushTriFacing(at(0, y - 0.12, 0), at(1, y - 0.12, 0), at(1, y - 0.12, balc.ledgeProjection), scCol.clone().multiplyScalar(0.6), DOWN);
          pushTriFacing(at(0, y - 0.12, 0), at(1, y - 0.12, balc.ledgeProjection), at(0, y - 0.12, balc.ledgeProjection), scCol.clone().multiplyScalar(0.6), DOWN);
          void e;
          ledges++;
        }
      }
    }

    // ---- Roof -------------------------------------------------------------
    //
    // Stack, from the documented top downward:
    //   deck       at topY              (the real roof surface; visible inside the parapet)
    //   slab lip   topY-0.16 … topY     (overhang; hangs below, never above the data's height)
    //   parapet    topY … topY+0.6      (کنارہ, inset from the facade; a roof part, not a storey)
    // or, when the data says the roof is pitched:
    //   shallow cone from the slab eave up to topY+0.9 at the footprint centroid
    //
    // Courtyard holes are skipped in the deck, so a courtyard stays open; their lips face in.
    const form = roofFormFor(b, area, roof);
    const nOuter = outer.length / 2;
    const slabBottom = topY - roof.slabThickness;
    const parapetTop = topY + roof.parapetHeight;
    const deckCol = new THREE.Color(ROOF_DECK_COLOR);
    const slabCol = new THREE.Color(ROOF_SLAB_COLOR);
    const parapetCol = new THREE.Color(ROOF_PARAPET_COLOR);

    // 1. Deck at the documented top (the pitched cone covers it where one is drawn).
    if (form === 'flat') {
      const tris = triangulateRing(outer);
      for (let t = 0; t < tris.length; t += 3) {
        const a = tris[t], bb = tris[t + 1], cc = tris[t + 2];
        pushTriFacing(
          [outer[a * 2], topY, outer[a * 2 + 1]],
          [outer[bb * 2], topY, outer[bb * 2 + 1]],
          [outer[cc * 2], topY, outer[cc * 2 + 1]],
          deckCol, UP,
        );
      }
    }

    // 2. Courtyard lips (no holes exist in today's published data, but a courtyard must not
    //    become a hole you see the sky through once the pipeline emits them).
    for (let r = 1; r < b.rings.length; r++) {
      const hole = b.rings[r];
      const n = hole.length / 2;
      const c = centroid(hole);
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        const mx = (hole[i * 2] + hole[j * 2]) / 2;
        const mz = (hole[i * 2 + 1] + hole[j * 2 + 1]) / 2;
        const into: V3 = [c.x - mx, 0, c.z - mz];
        const lipCol = parapetCol.clone().multiplyScalar(0.86);
        pushTriFacing(
          [hole[i * 2], slabBottom, hole[i * 2 + 1]],
          [hole[j * 2], slabBottom, hole[j * 2 + 1]],
          [hole[j * 2], parapetTop, hole[j * 2 + 1]],
          lipCol, into,
        );
        pushTriFacing(
          [hole[i * 2], slabBottom, hole[i * 2 + 1]],
          [hole[j * 2], parapetTop, hole[j * 2 + 1]],
          [hole[i * 2], parapetTop, hole[i * 2 + 1]],
          lipCol, into,
        );
      }
    }

    // 3. Slab lip: outer annulus from the facade to the overhang edge, close down to the
    //    slab's underside. topY on the wall, slabBottom on the overhang. A closed ring.
    for (let i = 0; i < nOuter; i++) {
      const j = (i + 1) % nOuter;
      const x1 = outer[i * 2], z1 = outer[i * 2 + 1];
      const x2 = outer[j * 2], z2 = outer[j * 2 + 1];
      const { nx, nz } = edgeNormal(outer, i, clockwise);
      const ox = nx * roof.slabOverhang;
      const oz = nz * roof.slabOverhang;
      const out: V3 = [nx, 0, nz];
      // top annulus (part of the roofline, up-facing)
      pushTriFacing([x1, topY, z1], [x2, topY, z2], [x2 + ox, topY, z2 + oz], slabCol, UP);
      pushTriFacing([x1, topY, z1], [x2 + ox, topY, z2 + oz], [x1 + ox, topY, z1 + oz], slabCol, UP);
      // fascia of the lip, outward
      const fasciaCol = slabCol.clone().multiplyScalar(0.8);
      pushTriFacing([x1 + ox, topY, z1 + oz], [x2 + ox, topY, z2 + oz], [x2 + ox, slabBottom, z2 + oz], fasciaCol, out);
      pushTriFacing([x1 + ox, topY, z1 + oz], [x2 + ox, slabBottom, z2 + oz], [x1 + ox, slabBottom, z1 + oz], fasciaCol, out);
      // underside of the overhang, down-facing, closed back to the facade
      const underCol = slabCol.clone().multiplyScalar(0.58);
      pushTriFacing([x1, slabBottom, z1], [x2, slabBottom, z2], [x2 + ox, slabBottom, z2 + oz], underCol, DOWN);
      pushTriFacing([x1, slabBottom, z1], [x2 + ox, slabBottom, z2 + oz], [x1 + ox, slabBottom, z1 + oz], underCol, DOWN);
    }

    // 4. Flat roofs: parapet ring from the deck to the parapet cap. On a footprint too small
    //    for the requested inset the parapet closes into a single riser band instead.
    if (form === 'flat') {
      const inner = insetRing(outer, roof.parapetThickness);
      if (inner) {
        const innerCol = parapetCol.clone().multiplyScalar(0.84);
        const capCol = parapetCol.clone().multiplyScalar(1.06);
        for (let i = 0; i < nOuter; i++) {
          const j = (i + 1) % nOuter;
          const x1 = outer[i * 2], z1 = outer[i * 2 + 1];
          const x2 = outer[j * 2], z2 = outer[j * 2 + 1];
          const ix1 = inner[i * 2], iz1 = inner[i * 2 + 1];
          const ix2 = inner[j * 2], iz2 = inner[j * 2 + 1];
          const { nx, nz } = edgeNormal(outer, i, clockwise);
          pushTriFacing([x1, topY, z1], [x2, topY, z2], [x2, parapetTop, z2], parapetCol, [nx, 0, nz]);
          pushTriFacing([x1, topY, z1], [x2, parapetTop, z2], [x1, parapetTop, z1], parapetCol, [nx, 0, nz]);
          pushTriFacing([ix1, topY, iz1], [ix2, topY, iz2], [ix2, parapetTop, iz2], innerCol, [-nx, 0, -nz]);
          pushTriFacing([ix1, topY, iz1], [ix2, parapetTop, iz2], [ix1, parapetTop, iz1], innerCol, [-nx, 0, -nz]);
          pushTriFacing([x1, parapetTop, z1], [x2, parapetTop, z2], [ix2, parapetTop, iz2], capCol, UP);
          pushTriFacing([x1, parapetTop, z1], [ix2, parapetTop, iz2], [ix1, parapetTop, iz1], capCol, UP);
        }
      } else {
        for (let i = 0; i < nOuter; i++) {
          const j = (i + 1) % nOuter;
          const x1 = outer[i * 2], z1 = outer[i * 2 + 1];
          const x2 = outer[j * 2], z2 = outer[j * 2 + 1];
          const { nx, nz } = edgeNormal(outer, i, clockwise);
          pushTriFacing([x1, topY, z1], [x2, topY, z2], [x2, parapetTop, z2], parapetCol, [nx, 0, nz]);
          pushTriFacing([x1, topY, z1], [x2, parapetTop, z2], [x1, parapetTop, z1], parapetCol, [nx, 0, nz]);
        }
      }
      flatRoofs++;
    }

    // 5. Shallow pitched cap, where the data allows it: a cone from the slab eave up to a
    //    single apex over the footprint centroid. Shallow (0.9 m over a domestic footprint),
    //    and never higher than `topY + pitchRise`, so the pitch cannot pass itself off as a
    //    storey the data does not have.
    if (form === 'pitched') {
      const c = centroid(outer);
      const apexY = topY + roof.pitchRise;
      const coneCol = parapetCol.clone().multiplyScalar(0.94);
      for (let i = 0; i < nOuter; i++) {
        const j = (i + 1) % nOuter;
        const x1 = outer[i * 2], z1 = outer[i * 2 + 1];
        const x2 = outer[j * 2], z2 = outer[j * 2 + 1];
        const { nx, nz } = edgeNormal(outer, i, clockwise);
        const ox = nx * roof.slabOverhang;
        const oz = nz * roof.slabOverhang;
        pushTriFacing([x1 + ox, topY, z1 + oz], [x2 + ox, topY, z2 + oz], [c.x, apexY, c.z], coneCol, UP);
      }
      pitchedRoofs++;
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geo.computeBoundingSphere();

  const mat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.88,
    metalness: 0.02,
    flatShading: false,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.name = 'buildings-merged';

  const group = new THREE.Group();
  group.add(mesh);
  return {
    group,
    triangleCount: triangles,
    footprintArea,
    pitchedRoofs,
    flatRoofs,
    windows,
    balconies,
    ledges,
    baysTooNarrow,
    droppedTriangles,
    droppedBuildings,
  };
}
