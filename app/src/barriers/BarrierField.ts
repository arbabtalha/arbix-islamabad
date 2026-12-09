import * as THREE from 'three';
import type { BarrierFeature } from '../data/types.ts';
import type { TerrainSampler } from '../terrain/sampler.ts';

/**
 * Mapped walls, fences, hedges and gates.
 *
 * The OSM extract has always carried `barrier=*` and nothing ever drew it — which is why the
 * city reads as buildings floating on a lawn rather than a city with plots, compounds and
 * boundaries. Every barrier way here becomes a swept box standing on the terrain, and a mapped
 * `gate` cuts a gap in the wall it sits on so the gate reads as a way through.
 *
 * Three rules keep it honest:
 *  1. **Height comes from the map or a documented default, never a random number.** OSM rarely
 *     tags wall heights (2 of 28 wall ways in this extract do); the rest carry the kind's
 *     default and the tile stats say how many that was.
 *  2. **A gate is never a wall.** `barrier=gate|bollard|...` on a line is a *line obstruction*:
 *     it is drawn as a short bar across the line it blocks, at most 1.1 m high, so it cannot be
 *     mistaken for a fence.
 *  3. **Everything is batched per material bucket**, so a tile with forty walls still costs a
 *     handful of draw calls: one signed mesh per (kind → tint) and one for the gates.
 */

/** One documented tint per mapped barrier class. */
export const BARRIER_STYLE: Record<string, { color: string; roughness: number }> = {
  wall: { color: '#9a8f7c', roughness: 0.95 },
  city_wall: { color: '#8f8471', roughness: 0.95 },
  retaining_wall: { color: '#87806f', roughness: 0.96 },
  wall_and_tree_row: { color: '#8b8471', roughness: 0.96 },
  fence: { color: '#6f6a60', roughness: 0.9 },
  hedge: { color: '#4a6234', roughness: 0.99 },
  ditch: { color: '#6b6650', roughness: 0.99 },
  gate: { color: '#5a5750', roughness: 0.72 },
  bollard: { color: '#4e4c47', roughness: 0.7 },
  lift_gate: { color: '#5d5a52', roughness: 0.7 },
  swing_gate: { color: '#5a5750', roughness: 0.7 },
  jersey_barrier: { color: '#8c887e', roughness: 0.95 },
};

/** Above the terrain, below nothing: a wall stands on the ground, not on a ribbon. */
/** Longest panel swept in one piece, metres. Shorter = the wall hugs the hill. */
export const SEGMENT_STEP_M = 32;

export const BARRIER_EMBED = 0.25;
/** A gate leaves this much wall open on each side of the gap. */
export const GATE_GAP = 3.0;

const AREA_KINDS = new Set([
  'wall', 'city_wall', 'retaining_wall', 'wall_and_tree_row', 'fence', 'hedge', 'ditch',
]);

/** Orient a triangle so its normal points away from the wall (outward / up / down). */
function pushTri(
  positions: number[], normals: number[], colors: number[],
  a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3,
  want: THREE.Vector3, col: THREE.Color,
): void {
  const n = new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a));
  const ok = n.dot(want) > 0;
  const tri = ok ? [a, b, c] : [a, c, b];
  const nn = n.clone().normalize().multiplyScalar(ok ? 1 : -1);
  for (const v of tri) {
    positions.push(v.x, v.y, v.z);
    normals.push(nn.x, nn.y, nn.z);
    colors.push(col.r, col.g, col.b);
  }
}

/** Height of the ground at a point, on the rendered mesh (not the bilinear field). */
function groundAt(sampler: TerrainSampler, x: number, z: number): number {
  return sampler.triangleHeightAt(x, z);
}

/** Polyline length in metres. */
function lineLength(points: number[]): number {
  let total = 0;
  for (let i = 0; i + 3 < points.length; i += 2) {
    total += Math.hypot(points[i + 2] - points[i], points[i + 3] - points[i + 1]);
  }
  return total;
}

/** Split a polyline into the runs that lie outside `[gaps]` (in metres along the line). */
export function cutGaps(points: number[], gaps: [number, number][]): number[][] {
  if (!gaps.length) return [points];
  const total = lineLength(points);
  const pieces: number[][] = [];
  let cursor = 0;
  const sorted = [...gaps].sort((a, b) => a[0] - b[0]);
  for (const [from, to] of sorted) {
    if (from > cursor) {
      const piece = subLine(points, cursor, Math.min(from, total));
      if (piece.length >= 4) pieces.push(piece);
    }
    cursor = Math.max(cursor, to);
  }
  if (cursor < total) {
    const piece = subLine(points, cursor, total);
    if (piece.length >= 4) pieces.push(piece);
  }
  return pieces;
}

/** The part of a polyline between two distances along it, as flat [x, z, ...]. */
function subLine(points: number[], fromM: number, toM: number): number[] {
  const out: number[] = [];
  let travelled = 0;
  for (let i = 0; i + 3 < points.length; i += 2) {
    const x1 = points[i], z1 = points[i + 1];
    const x2 = points[i + 2], z2 = points[i + 3];
    const len = Math.hypot(x2 - x1, z2 - z1);
    if (len < 0.02) continue;
    const segStart = travelled;
    const segEnd = travelled + len;
    if (segEnd <= fromM) { travelled = segEnd; continue; }
    if (segStart >= toM) break;
    const t0 = Math.max(0, (fromM - segStart) / len);
    const t1 = Math.min(1, (toM - segStart) / len);
    const p0: [number, number] = [x1 + (x2 - x1) * t0, z1 + (z2 - z1) * t0];
    const p1: [number, number] = [x1 + (x2 - x1) * t1, z1 + (z2 - z1) * t1];
    if (!out.length) out.push(p0[0], p0[1]);
    out.push(p1[0], p1[1]);
    travelled = segEnd;
    if (travelled >= toM) break;
  }
  return out;
}


/** Split a run into pieces no longer than `step` metres (mapped ways can be hundreds of metres
 *  long; sweeping one level-topped panel across a 600 m slope made a 16 m wall out of a 5 m one). */
function subdivideRun(points: number[], step: number): number[][] {
  const total = lineLength(points);
  if (total <= step) return [points];
  const pieces: number[][] = [];
  const count = Math.ceil(total / step);
  const each = total / count;
  for (let i = 0; i < count; i++) {
    const piece = subLine(points, i * each, (i + 1) * each);
    if (piece.length >= 4) pieces.push(piece);
  }
  return pieces;
}

export interface BarrierBuildResult {
  group: THREE.Group;
  triangleCount: number;
  wallCount: number;
  gateCount: number;
  /** Features skipped as degenerate (too short, no points). */
  skipped: number;
}

export function buildBarrierField(
  barriers: BarrierFeature[],
  sampler: TerrainSampler,
): BarrierBuildResult {
  const group = new THREE.Group();
  group.name = 'barriers';
  let triangleCount = 0;
  let wallCount = 0;
  let gateCount = 0;
  let skipped = 0;

  // Bucket by tint so a tile is one mesh per kind family, exactly like the buildings.
  const buckets = new Map<string, { positions: number[]; normals: number[]; colors: number[] }>();
  const palette = new Map<string, THREE.Color>();
  for (const [k, v] of Object.entries(BARRIER_STYLE)) palette.set(k, new THREE.Color(v.color));


  const gates = barriers.filter((b) => !AREA_KINDS.has(b.kind) && b.points.length >= 4);

  for (const b of barriers) {
    if (b.points.length < 4) { skipped++; continue; }
    const isArea = AREA_KINDS.has(b.kind);
    const kind = b.kind in BARRIER_STYLE ? b.kind : 'wall';
    const col = palette.get(kind)!;
    const bucketKey = kind === 'hedge' ? 'hedge' : isArea ? 'wall' : 'gate';
    const bucket = buckets.get(bucketKey) ?? { positions: [], normals: [], colors: [] };
    buckets.set(bucketKey, bucket);

    // A gate is a short bar across the line it blocks; it must not become a fence.
    const height = isArea ? Math.max(0.3, b.height) : Math.min(1.1, Math.max(0.3, b.height));
    const half = Math.max(0.04, b.thickness / 2);
    // A mapped gate cuts its own gap in the wall it sits on, so the gate reads as a way
    // through. Gates are matched to walls by proximity in the same tile.
    const gaps = isArea ? gateGapSpans(b, gates) : [];
    const runs = cutGaps(b.points, gaps);
    for (const run of runs) {
      // Long mapped runs must be subdivided before sweeping. A single OSM way can be 600 m of
      // gentle slope; with one level top per segment (below) that made a 5 m wall stand 16 m
      // tall at the downhill end — the "black pyramid" that this stage shipped with. Cutting at
      // SEGMENT_STEP_M keeps each panel's top within a few centimetres of its own foot.
      for (const piece of subdivideRun(run, SEGMENT_STEP_M)) {
        const n = piece.length / 2;
        for (let i = 0; i + 1 < n; i++) {
        const ax = piece[i * 2], az = piece[i * 2 + 1];
        const bx = piece[i * 2 + 2], bz = piece[i * 2 + 3];
        let dx = bx - ax, dz = bz - az;
        const len = Math.hypot(dx, dz);
        if (len < 0.03) continue;
        dx /= len; dz /= len;
        const nx = -dz * half, nz = dx * half;

        // The wall's foot follows the terrain. The top is level per (short) segment, so the
        // coping does not zig-zag with every terrain sample, but never with a top more than
        // `height` above the *highest* foot of that short segment.
        const ayL = groundAt(sampler, ax + nx, az + nz) - BARRIER_EMBED;
        const ayR = groundAt(sampler, ax - nx, az - nz) - BARRIER_EMBED;
        const byL = groundAt(sampler, bx + nx, bz + nz) - BARRIER_EMBED;
        const byR = groundAt(sampler, bx - nx, bz - nz) - BARRIER_EMBED;
        const base = Math.max(ayL, ayR, byL, byR);
        const top = base + height;

        const aL = new THREE.Vector3(ax + nx, ayL, az + nz);
        const aR = new THREE.Vector3(ax - nx, ayR, az - nz);
        const bL = new THREE.Vector3(bx + nx, byL, bz + nz);
        const bR = new THREE.Vector3(bx - nx, byR, bz - nz);
        const aT = new THREE.Vector3(ax + nx, top, az + nz);
        const aU = new THREE.Vector3(ax - nx, top, az - nz);
        const bT = new THREE.Vector3(bx + nx, top, bz + nz);
        const bU = new THREE.Vector3(bx - nx, top, bz - nz);

        // +n side
        pushTri(bucket.positions, bucket.normals, bucket.colors, aL, bL, bT,
          new THREE.Vector3(nx, 0, nz), col);
        pushTri(bucket.positions, bucket.normals, bucket.colors, aL, bT, aT,
          new THREE.Vector3(nx, 0, nz), col);
        // -n side
        pushTri(bucket.positions, bucket.normals, bucket.colors, aR, bU, bR,
          new THREE.Vector3(-nx, 0, -nz), col);
        pushTri(bucket.positions, bucket.normals, bucket.colors, aR, aU, bU,
          new THREE.Vector3(-nx, 0, -nz), col);
        // coping (top)
        pushTri(bucket.positions, bucket.normals, bucket.colors, aT, bT, bU,
          new THREE.Vector3(0, 1, 0), col);
        pushTri(bucket.positions, bucket.normals, bucket.colors, aT, bU, aU,
          new THREE.Vector3(0, 1, 0), col);
        triangleCount += 6;
        }
      }
    }
    if (isArea) wallCount++; else gateCount++;
  }

  for (const [name, bucket] of buckets) {
    if (!bucket.positions.length) continue;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(bucket.positions, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(bucket.normals, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(bucket.colors, 3));
    geo.computeBoundingSphere();
    const mat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: name === 'gate' ? 0.72 : 0.95,
      metalness: 0,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = `barriers-${name}`;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
  }

  return { group, triangleCount, wallCount, gateCount, skipped };
}

/**
 * Exposed for tests: the positions a gate's gap must open, in metres along the wall line.
 *
 * Two layouts occur on the ground and both must work:
 *  - a gate *node inside* a wall way, i.e. its midpoint projects onto the wall's interior, and
 *  - a gate drawn as its *own short way that butts onto* the wall's end. The published data is
 *    full of the second kind: `wall [4813.36,0 → 4750,0]` with `gate [4816.61,0 → 4817.5,0]`
 *    continuing the same line. Projecting that gate's midpoint lands exactly on the wall's last
 *    vertex, i.e. `bestAt == total` (or 0 at the other end), so a strict interior test throws
 *    every real gate away and the wall is drawn shut. A gate at an end therefore cuts from that
 *    end inwards — which is where the opening physically is.
 */
export function gateGapSpans(wall: BarrierFeature, gates: BarrierFeature[]): [number, number][] {
  const spans: [number, number][] = [];
  const total = lineLength(wall.points);
  if (total < 0.5) return spans;
  for (const g of gates) {
    if (g.points.length < 2) continue;
    // the gate's midpoint, projected onto the wall's nearest point
    const gx = (g.points[0] + g.points[2]) / 2;
    const gz = (g.points[1] + g.points[3]) / 2;
    let travelled = 0;
    let best = Infinity;
    let bestAt = 0;
    for (let i = 0; i + 3 < wall.points.length; i += 2) {
      const x1 = wall.points[i], z1 = wall.points[i + 1];
      const x2 = wall.points[i + 2], z2 = wall.points[i + 3];
      const segLen = Math.hypot(x2 - x1, z2 - z1);
      if (segLen < 0.02) continue;
      const t = Math.max(0, Math.min(1,
        ((gx - x1) * (x2 - x1) + (gz - z1) * (z2 - z1)) / (segLen * segLen)));
      const px = x1 + (x2 - x1) * t;
      const pz = z1 + (z2 - z1) * t;
      const d = Math.hypot(gx - px, gz - pz);
      if (d < best) { best = d; bestAt = travelled + segLen * t; }
      travelled += segLen;
    }
    if (best > 12) continue;
    // a gate anywhere on the wall, ends included; clamp the span into [0, total]
    const start = Math.max(0, bestAt - GATE_GAP / 2);
    const end = Math.min(total, bestAt + GATE_GAP / 2);
    if (end - start >= 1.0) spans.push([start, end]);
  }
  return spans;
}
