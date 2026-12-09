import * as THREE from 'three';
import type { SurfaceFeature } from '../data/types.ts';
import type { TerrainSampler } from '../terrain/sampler.ts';

/**
 * Ground land cover: parks, lawns, grass, scrub, pitches and cemeteries.
 *
 * The pipeline has always classified `leisure=park`, `landuse=grass`, `natural=wood` and the
 * rest — and the trees were placed from those polygons — but the polygons themselves were
 * dropped. They are emitted now, and this builds them.
 *
 * Every polygon is draped on the *rendered* terrain: the ring is triangulated with three's
 * earcut (holes included), each triangle is cut where the terrain mesh folds, and every vertex
 * takes `sampler.triangleHeightAt` plus a small lift — the plane of the mesh triangle the eye
 * actually sees, not the bilinear field, which runs metres below it on the Margalla slopes.
 * The result is one merged mesh for the whole tile, so land cover costs one draw call no
 * matter how many parks there are; walkable paths ride in it as a second small mesh. Both sit
 * below the roads' lift, so a road crossing a lawn still wins the depth test.
 *
 * Colours are classification, not invention: OSM says `park`/`grass`/`forest`/..., and each
 * kind gets one documented tint. Nothing here is random.
 *
 * Two data facts shape the build:
 *  - Tiles published before the per-tile clip carry whole polygons in one tile, so a single
 *    forest can span several tiles' worth of ground. Every ring is therefore clipped to this
 *    tile plus `SURFACE_OVERLAP` before it is triangulated, and the two neighbours draw their
 *    own halves up to the same overlap — the same seam contract the roads use.
 *  - Holes are real data (a pond in a lawn, a court in a park) and are drawn as holes.
 */

export interface SurfaceStyle {
  color: string;
  roughness: number;
}

/** One tint per OSM land-cover classification the pipeline emits. */
export const SURFACE_STYLE: Record<string, SurfaceStyle> = {
  park: { color: '#5d7c43', roughness: 0.96 },
  grass: { color: '#6d8748', roughness: 0.97 },
  forest: { color: '#3f5734', roughness: 0.98 },
  scrub: { color: '#7a7445', roughness: 0.98 },
  pitch: { color: '#4f7140', roughness: 0.95 },
  cemetery: { color: '#6a6f5b', roughness: 0.98 },
};

export const PATH_COLOR = '#8f8672';

/** Above the terrain, below the roads (roads lift by 0.45 m). */
export const SURFACE_LIFT = 0.16;
export const PATH_LIFT = 0.22;

/** How far past the tile edge land cover may reach so the next tile can meet it. */
export const SURFACE_OVERLAP = 12;

/** Clip a ring (flat x,z) against one half-plane; Sutherland–Hodgman, inside = keep. */
function clipHalfPlane(ring: number[], axis: 0 | 1, bound: number, keepAbove: boolean): number[] {
  const inside = (v: number): boolean => (keepAbove ? v >= bound : v <= bound);
  const out: number[] = [];
  const n = ring.length / 2;
  for (let i = 0; i < n; i++) {
    const ax = ring[i * 2], az = ring[i * 2 + 1];
    const bx = ring[((i + 1) % n) * 2], bz = ring[((i + 1) % n) * 2 + 1];
    const av = axis === 0 ? ax : az;
    const bv = axis === 0 ? bx : bz;
    const aIn = inside(av);
    const bIn = inside(bv);
    if (aIn) out.push(ax, az);
    if (aIn !== bIn) {
      const t = (bound - av) / (bv - av);
      if (axis === 0) out.push(bound, az + (bz - az) * t);
      else out.push(ax + (bx - ax) * t, bound);
    }
  }
  return out;
}

/** Clip a ring to a rectangle; returns [] when nothing survives. */
export function clipRingToBox(
  ring: number[], minX: number, minZ: number, maxX: number, maxZ: number,
): number[] {
  let r = clipHalfPlane(ring, 0, minX, true);
  if (r.length < 6) return [];
  r = clipHalfPlane(r, 0, maxX, false);
  if (r.length < 6) return [];
  r = clipHalfPlane(r, 1, minZ, true);
  if (r.length < 6) return [];
  r = clipHalfPlane(r, 1, maxZ, false);
  return r.length >= 6 ? r : [];
}

/**
 * Triangulate one ring set with holes, returning index triples into the flat coordinate list.
 *
 * Uses three's own earcut port (`ShapeUtils.triangulateShape`), which is the clipper the rest of
 * this renderer trusts for the building footprints. It handles the collinear boundary points that
 * OSM forest polygons are full of — a hand-rolled ear clipper silently drops those polygons.
 */
function triangulateRings(outer: number[], holes: number[][]): number[] {
  const toPts = (ring: number[]): THREE.Vector2[] => {
    const pts: THREE.Vector2[] = [];
    for (let i = 0; i + 1 < ring.length; i += 2) pts.push(new THREE.Vector2(ring[i], ring[i + 1]));
    return pts;
  };
  const holePts = holes.map(toPts).filter((h) => h.length >= 3);
  const faces = THREE.ShapeUtils.triangulateShape(toPts(outer), holePts);
  const out: number[] = [];
  for (const f of faces) out.push(f[0], f[1], f[2]);
  return out;
}

/** Signed area of an (x, z) ring: positive counter-clockwise in the map frame. */
function ringArea(ring: number[]): number {
  const n = ring.length / 2;
  if (n < 3) return 0;
  let a = 0;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    a += ring[i * 2] * ring[j * 2 + 1] - ring[j * 2] * ring[i * 2 + 1];
  }
  return a / 2;
}

/**
 * Push a horizontal triangle whose vertices sit on the terrain, facing +Y.
 *
 * The height comes from `triangleHeightAt`, not `heightAt`: the visible terrain is a triangle
 * mesh, and on a slope the bilinear field runs up to a few metres under its own mesh. Sampling
 * the mesh's triangles is what keeps a lawn from being swallowed by the hillside it covers.
 */
function pushDraped(
  positions: number[], normals: number[], colors: number[],
  a: [number, number], b: [number, number], c: [number, number],
  sampler: TerrainSampler, lift: number, col: THREE.Color,
): void {
  const ay = sampler.triangleHeightAt(a[0], a[1]) + lift;
  const by = sampler.triangleHeightAt(b[0], b[1]) + lift;
  const cy = sampler.triangleHeightAt(c[0], c[1]) + lift;
  // The clipper and the diagonal cut both emit lists in arbitrary winding, so the triangle is
  // oriented here rather than assumed: +z points south, so a triangle that is counter-clockwise
  // in (x, z) faces *down* and would be culled. Emit whichever order faces up.
  const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  const up = cross < 0;
  const q: [number, number, number][] = up
    ? [[a[0], ay, a[1]], [b[0], by, b[1]], [c[0], cy, c[1]]]
    : [[a[0], ay, a[1]], [c[0], cy, c[1]], [b[0], by, b[1]]];
  for (const v of q) {
    positions.push(v[0], v[1], v[2]);
    normals.push(0, 1, 0);
    colors.push(col.r, col.g, col.b);
  }
}

/**
 * Drape one flat (x, z) triangle onto the terrain mesh.
 *
 * The terrain mesh is piecewise-planar per grid cell, so a triangle that stays inside one cell
 * needs no subdivision at all — its three corners already agree with the mesh everywhere. Only
 * where the triangle crosses a cell whose four corner heights are not coplanar (the hill
 * folds) does the piece have to be cut, or it would tent over the fold and the fold would punch
 * through it. Cutting only at those folds is what keeps a flat-city lawn at 2 triangles and a
 * Margalla wood at many.
 */
function pushDrapedTri(
  positions: number[], normals: number[], colors: number[],
  a: [number, number], b: [number, number], c: [number, number],
  sampler: TerrainSampler, lift: number, col: THREE.Color,
  tris: number,
): number {
  const x0 = sampler.data.originX;
  const z0 = sampler.data.originZ;
  const cell = sampler.data.cell;
  const grid = sampler.data;
  const h = grid.heights;
  const cols = grid.cols;

  /**
   * True when the cell (ci, cz) folds enough to matter.
   *
   * The fold itself is real data (a ridge line crossing one 22 m cell), so it cannot be
   * smoothed away. It only shows through the cover when the cell is tilted: on flat ground a
   * 0.5 m fold is hidden inside the cover's own 0.16 m lift plus its slope, but on a 1:2
   * hillside the same fold pokes through. Subdivide where the tilt makes the fold visible;
   * threshold 1.2 m keeps the Margalla woods subdivided and the flat-city lawns at 2 triangles.
   */
  const cellFolds = (ci: number, cz: number): boolean => {
    if (ci < 0 || cz < 0 || ci >= cols - 1 || cz >= grid.rows - 1) return false;
    const i = cz * cols + ci;
    const h00 = h[i], h10 = h[i + 1], h01 = h[i + cols], h11 = h[i + cols + 1];
    const fold = Math.abs(h00 + h11 - h10 - h01);
    if (fold < 0.08) return false;
    const tilt = Math.abs(h10 - h00) + Math.abs(h11 - h01) + Math.abs(h01 - h00) + Math.abs(h11 - h10);
    return fold * (1 + tilt / 4) > 1.0;
  };

  let pieces: [number, number][][] = [[a, b, c]];
  const cutAxis = (axis: 0 | 1, bound: number): void => {
    const next: [number, number][][] = [];
    for (const tri of pieces as [[number, number], [number, number], [number, number]][]) {
      const [p0, p1, p2] = tri;
      const pts = [p0, p1, p2];
      const vals = pts.map((v) => v[axis]);
      const lo = Math.min(...vals);
      const hi = Math.max(...vals);
      if (hi <= bound || lo >= bound) { next.push(tri); continue; }
      const belowPts: [number, number][] = [];
      const abovePts: [number, number][] = [];
      for (let i = 0; i < 3; i++) {
        const p = pts[i];
        const q = pts[(i + 1) % 3];
        const pv = p[axis];
        const qv = q[axis];
        if (pv <= bound) belowPts.push(p);
        if (pv >= bound) abovePts.push(p);
        if ((pv - bound) * (qv - bound) < 0) {
          const t = (bound - pv) / (qv - pv);
          const mid: [number, number] = [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];
          belowPts.push(mid);
          abovePts.push(mid);
        }
      }
      const fan = (list: [number, number][]): void => {
        for (let i = 1; i + 1 < list.length; i++) next.push([list[0], list[i], list[i + 1]]);
      };
      if (belowPts.length >= 3) fan(belowPts);
      if (abovePts.length >= 3) fan(abovePts);
    }
    pieces = next;
  };
  const minX = Math.min(a[0], b[0], c[0]);
  const maxX = Math.max(a[0], b[0], c[0]);
  const minZ = Math.min(a[1], b[1], c[1]);
  const maxZ = Math.max(a[1], b[1], c[1]);
  for (let gx = (Math.floor((minX - x0) / cell) + 1) * cell + x0; gx < maxX; gx += cell) {
    const ci = Math.round((gx - x0) / cell);
    let need = false;
    const zFrom = Math.max(0, Math.floor((minZ - z0) / cell));
    const zTo = Math.min(grid.rows - 2, Math.floor((maxZ - z0) / cell));
    for (let cz = zFrom; cz <= zTo && !need; cz++) if (cellFolds(ci - 1, cz) || cellFolds(ci, cz)) need = true;
    if (need) cutAxis(0, gx);
  }
  for (let gz = (Math.floor((minZ - z0) / cell) + 1) * cell + z0; gz < maxZ; gz += cell) {
    const cz = Math.round((gz - z0) / cell);
    let need = false;
    const xFrom = Math.max(0, Math.floor((minX - x0) / cell));
    const xTo = Math.min(cols - 2, Math.floor((maxX - x0) / cell));
    for (let ci = xFrom; ci <= xTo && !need; ci++) if (cellFolds(ci, cz - 1) || cellFolds(ci, cz)) need = true;
    if (need) cutAxis(1, gz);
  }
  // Each piece now lies inside one cell, but a cell is two mesh triangles — and those two are
  // only coplanar when the cell does not fold. Cut a folding cell's pieces along its diagonal
  // (h10–h01, the edge PlaneGeometry splits on) so every piece is exactly one flat mesh face.
  const splitByDiagonal = (p0: [number, number], p1: [number, number], p2: [number, number]): [number, number][][] => {
    const cx = (Math.floor((p0[0] - x0) / cell)) * cell + x0;
    const cz = (Math.floor((p0[1] - z0) / cell)) * cell + z0;
    const ci = Math.round((cx - x0) / cell);
    const cz2 = Math.round((cz - z0) / cell);
    if (!cellFolds(ci, cz2)) return [[p0, p1, p2]];
    // s = 0 is the diagonal; s < 0 stays on the h00 side, s > 0 on the h11 side.
    const sOf = (v: [number, number]): number => (v[0] - cx) + (v[1] - cz) - cell;
    const verts: [number, number][] = [p0, p1, p2];
    const s = verts.map(sOf);
    if ((s[0] <= 0 && s[1] <= 0 && s[2] <= 0) || (s[0] >= 0 && s[1] >= 0 && s[2] >= 0)) {
      return [[p0, p1, p2]];
    }
    const lowSide: [number, number][] = [];
    const highSide: [number, number][] = [];
    for (let i = 0; i < 3; i++) {
      const a = verts[i];
      const b = verts[(i + 1) % 3];
      const sa = s[i];
      const sb = s[(i + 1) % 3];
      if (sa <= 0) lowSide.push(a);
      if (sa >= 0) highSide.push(a);
      if (sa * sb < 0) {
        const t = sa / (sa - sb);
        const mid: [number, number] = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
        lowSide.push(mid);
        highSide.push(mid);
      }
    }
    const out: [number, number][][] = [];
    const fan = (list: [number, number][]): void => {
      for (let i = 1; i + 1 < list.length; i++) out.push([list[0], list[i], list[i + 1]]);
    };
    if (lowSide.length >= 3) fan(lowSide);
    if (highSide.length >= 3) fan(highSide);
    return out;
  };

  let count = tris;
  for (const piece of pieces as [[number, number], [number, number], [number, number]][]) {
    for (const [p0, p1, p2] of splitByDiagonal(piece[0], piece[1], piece[2])) {
      pushDraped(positions, normals, colors, p0, p1, p2, sampler, lift, col);
      count++;
    }
  }
  return count;
}

export interface SurfaceBuildResult {
  group: THREE.Group;
  triangleCount: number;
  /** Ring sets that were too small or degenerate to draw. */
  skipped: number;
}

/**
 * `tileBounds` is the tile's own box. Rings from pre-fix tiles can be wider than the whole
 * city; clipping to this box (plus `SURFACE_OVERLAP`) is what stops one tile painting over its
 * neighbours. Omitted in tests, where the fixtures are already local.
 */
export function buildSurfaceField(
  surfaces: SurfaceFeature[],
  sampler: TerrainSampler,
  tileBounds?: { minX: number; minZ: number; maxX: number; maxZ: number },
): SurfaceBuildResult {
  const group = new THREE.Group();
  group.name = 'ground-cover';
  const positions: number[] = [];
  const normals: number[] = [];
  const colors: number[] = [];
  const pathPositions: number[] = [];
  const pathNormals: number[] = [];
  const pathColors: number[] = [];
  const pathCol = new THREE.Color(PATH_COLOR);
  let triangles = 0;
  let skipped = 0;

  const palette = new Map<string, THREE.Color>();
  for (const [k, v] of Object.entries(SURFACE_STYLE)) palette.set(k, new THREE.Color(v.color));

  for (const f of surfaces) {
    if (f.kind === 'path') {
      const pts = f.points ?? [];
      if (pts.length < 4) { skipped++; continue; }
      const half = 1.4; // a walking path, 2.8 m: paving inside a lawn, not a road
      const n = pts.length / 2;
      for (let i = 0; i < n - 1; i++) {
        const x1 = pts[i * 2], z1 = pts[i * 2 + 1];
        const x2 = pts[i * 2 + 2], z2 = pts[i * 2 + 3];
        let dx = x2 - x1, dz = z2 - z1;
        const len = Math.hypot(dx, dz);
        if (len < 0.05) continue;
        dx /= len; dz /= len;
        const nx = -dz * half, nz = dx * half;
        const q: [number, number][] = [
          [x1 + nx, z1 + nz], [x2 + nx, z2 + nz], [x2 - nx, z2 - nz],
          [x1 + nx, z1 + nz], [x2 - nx, z2 - nz], [x1 - nx, z1 - nz],
        ];
        for (const [px, pz] of q) {
          pathPositions.push(px, sampler.triangleHeightAt(px, pz) + PATH_LIFT, pz);
          pathNormals.push(0, 1, 0);
          pathColors.push(pathCol.r, pathCol.g, pathCol.b);
        }
        triangles += 2;
      }
      continue;
    }

    const rings = (f.rings ?? []).map((r) =>
      tileBounds
        ? clipRingToBox(
            r,
            tileBounds.minX - SURFACE_OVERLAP,
            tileBounds.minZ - SURFACE_OVERLAP,
            tileBounds.maxX + SURFACE_OVERLAP,
            tileBounds.maxZ + SURFACE_OVERLAP,
          )
        : r,
    );
    const outer = rings[0];
    if (!outer || outer.length < 6) { skipped++; continue; }
    if (Math.abs(ringArea(outer)) < 4) { skipped++; continue; }
    const col = palette.get(f.kind) ?? palette.get('grass')!;
    const tris = triangulateRings(outer, rings.slice(1));
    if (!tris.length) { skipped++; continue; }
    for (let t = 0; t < tris.length; t += 3) {
      const a = tris[t], b = tris[t + 1], c = tris[t + 2];
      triangles = pushDrapedTri(
        positions, normals, colors,
        [outer[a * 2], outer[a * 2 + 1]],
        [outer[b * 2], outer[b * 2 + 1]],
        [outer[c * 2], outer[c * 2 + 1]],
        sampler, SURFACE_LIFT, col, triangles,
      );
    }
  }

  const makeMesh = (
    pos: number[], nor: number[], col: number[], name: string, roughness: number,
  ): THREE.Mesh | null => {
    if (!pos.length) return null;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    geo.computeBoundingSphere();
    const mat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness,
      metalness: 0,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.receiveShadow = true;
    mesh.name = name;
    return mesh;
  };

  const cover = makeMesh(positions, normals, colors, 'ground-cover-merged', 0.97);
  if (cover) group.add(cover);
  const path = makeMesh(pathPositions, pathNormals, pathColors, 'ground-paths', 0.95);
  if (path) group.add(path);

  return { group, triangleCount: triangles, skipped };
}
