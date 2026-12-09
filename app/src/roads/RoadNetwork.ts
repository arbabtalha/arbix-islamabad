import * as THREE from 'three';
import type { RoadSegment } from '../data/types.ts';
import type { TerrainSampler } from '../terrain/sampler.ts';

/**
 * Roads from mapped OSM centrelines.
 *
 * A road centreline is expanded to a ribbon of the class's real width and laid on the
 * terrain, snapped slightly above it so there is no z-fighting with the ground and no
 * floating. Junctions are left as overlapping ribbons — a flat overlap at the same height
 * reads as a junction, whereas a stitched mesh on a slope would not.
 */

export const ROAD_STYLE: Record<string, { color: string; roughness: number }> = {
  motorway: { color: '#4b4a49', roughness: 0.82 },
  trunk: { color: '#4e4d4b', roughness: 0.84 },
  primary: { color: '#565553', roughness: 0.86 },
  secondary: { color: '#5d5c59', roughness: 0.88 },
  tertiary: { color: '#66645f', roughness: 0.9 },
  residential: { color: '#75736c', roughness: 0.92 },
  service: { color: '#84806f', roughness: 0.95 },
  path: { color: '#9c9280', roughness: 0.98 },
};

const LIFT = 0.45;

/**
 * Longest ribbon quad before it is *considered* for subdivision, metres.
 *
 * A mapped way can be a single 1,018 m segment (measured in the published tiles). Laid as one
 * flat quad it cannot follow ground that bends in between, so long segments are cut only when
 * the emitted triangle planes depart from the terrain mesh by more than `ROAD_DRAPE_TOL_M`.
 * The smallest tested split is chosen, up to the 12 m spacing cap; smooth ground stays cheap,
 * while a switchback on the Margalla slope gets extra geometry. Cutting *every* long segment to
 * 12 m regardless cost 191 % more road triangles (432,460 → 1,260,010) for less useful detail.
 */
export const ROAD_STEP_M = 12;

/**
 * How far a ribbon may sit off the terrain mesh's own surface before it is subdivided, metres.
 *
 * It is slightly below `LIFT` (0.45 m): a residual smaller than that leaves clearance between
 * the terrain and ribbon. Tighter limits spend more triangles; the adaptive pass also has a
 * 12 m maximum-spacing cap and cannot guarantee this tolerance for every extreme fold.
 */
export const ROAD_DRAPE_TOL_M = 0.4;


/**
 * Candidate split count for a long segment. For each candidate `n`, `drapeGap` probes the two
 * emitted triangle planes at their centroids and edge midpoints. Segments at or below 12 m are
 * currently left whole; longer segments choose the first tested split that meets the tolerance,
 * or fall back to the 12 m spacing cap if none does.
 */
function adaptiveSteps(
  x1: number, z1: number, dx: number, dz: number, len: number,
  nx: number, nz: number, sampler: TerrainSampler,
): number {
  const maxSteps = Math.max(1, Math.ceil(len / ROAD_STEP_M));
  // Keep sub-12 m segments whole to bound CPU and geometry cost; only longer ways enter the
  // adaptive probe. This is a practical cap, not a guarantee that every steep short segment is
  // within the tolerance.
  if (len <= ROAD_STEP_M) return 1;
  // Smallest split that satisfies the tolerance, 1 first (an unsplit quad is the cheapest
  // answer). Every integer is tried: powers of two skipped the splits that mattered.
  for (let n = 1; n <= maxSteps; n++) {
    if (drapeGap(x1, z1, dx, dz, len, n, nx, nz, sampler) <= ROAD_DRAPE_TOL_M) return n;
  }
  return maxSteps;
}

/** Worst deviation of the terrain under the middle of a ribbon split into `steps` quads. */
function drapeGap(
  x1: number, z1: number, dx: number, dz: number, len: number, steps: number,
  nx: number, nz: number, sampler: TerrainSampler,
): number {
  let worst = 0;
  for (let s = 0; s < steps; s++) {
    const t0 = s / steps;
    const t1 = (s + 1) / steps;
    const ax = x1 + dx * len * t0 + nx, az = z1 + dz * len * t0 + nz;
    const bx = x1 + dx * len * t1 + nx, bz = z1 + dz * len * t1 + nz;
    const cx = x1 + dx * len * t1 - nx, cz = z1 + dz * len * t1 - nz;
    const dqx = x1 + dx * len * t0 - nx, dqz = z1 + dz * len * t0 - nz;
    const ay = sampler.triangleHeightAt(ax, az);
    const by = sampler.triangleHeightAt(bx, bz);
    const cy = sampler.triangleHeightAt(cx, cz);
    const dy = sampler.triangleHeightAt(dqx, dqz);
    // The ribbon is emitted as *two triangles* per quad — (A,B,C) and (A,C,D) — not as one
    // bilinear surface. A long segment makes A→B, C→D and the A→C diagonal span a long distance,
    // so probing only the quad centre can miss a large departure from the ground. Probe each
    // emitted triangle at its centroid and three edge midpoints instead.
    const probes: [number, number, number][] = [];
    const addTri = (
      x0: number, y0: number, z0: number,
      x1: number, y1: number, z1: number,
      x2: number, y2: number, z2: number,
    ) => {
      probes.push([(x0 + x1 + x2) / 3, (z0 + z1 + z2) / 3, (y0 + y1 + y2) / 3]);
      probes.push([(x0 + x1) / 2, (z0 + z1) / 2, (y0 + y1) / 2]);
      probes.push([(x1 + x2) / 2, (z1 + z2) / 2, (y1 + y2) / 2]);
      probes.push([(x2 + x0) / 2, (z2 + z0) / 2, (y2 + y0) / 2]);
    };
    addTri(ax, ay, az, bx, by, bz, cx, cy, cz);
    addTri(ax, ay, az, cx, cy, cz, dqx, dy, dqz);
    for (const [px, pz, plan] of probes) {
      worst = Math.max(worst, Math.abs(sampler.triangleHeightAt(px, pz) - plan));
    }
  }
  return worst;
}

export function buildRoadNetwork(
  segments: RoadSegment[],
  sampler: TerrainSampler,
): { group: THREE.Group; triangleCount: number } {
  const group = new THREE.Group();
  group.name = 'roads';
  const byKind = new Map<string, { positions: number[]; normals: number[]; colors: number[] }>();
  let triangles = 0;

  const palette = new Map<string, THREE.Color>();
  for (const [k, v] of Object.entries(ROAD_STYLE)) palette.set(k, new THREE.Color(v.color));

  for (const seg of segments) {
    const pts = seg.points;
    if (pts.length < 4) continue;
    const kind = seg.kind in ROAD_STYLE ? seg.kind : 'residential';
    const color = palette.get(kind)!;
    const bucket = byKind.get(kind) ?? { positions: [], normals: [], colors: [] };
    byKind.set(kind, bucket);

    const half = Math.max(1.2, seg.width / 2);
    const n = pts.length / 2;
    for (let i = 0; i < n - 1; i++) {
      const x1 = pts[i * 2], z1 = pts[i * 2 + 1];
      const x2 = pts[(i + 1) * 2], z2 = pts[(i + 1) * 2 + 1];
      let dx = x2 - x1, dz = z2 - z1;
      const len = Math.hypot(dx, dz);
      if (len < 0.05) continue;
      dx /= len; dz /= len;
      const nx = -dz * half, nz = dx * half;

      // Subdivide only as far as the ground demands (see ROAD_STEP_M / ROAD_DRAPE_TOL_M).
      const steps = adaptiveSteps(x1, z1, dx, dz, len, nx, nz, sampler);
      for (let s = 0; s < steps; s++) {
        const t0 = s / steps;
        const t1 = (s + 1) / steps;
        const ax = x1 + dx * len * t0 + nx, az = z1 + dz * len * t0 + nz;
        const bx = x1 + dx * len * t1 + nx, bz = z1 + dz * len * t1 + nz;
        const cx = x1 + dx * len * t1 - nx, cz = z1 + dz * len * t1 - nz;
        const dxp = x1 + dx * len * t0 - nx, dzp = z1 + dz * len * t0 - nz;

        // `triangleHeightAt`, not `heightAt`: the eye sees the terrain mesh's flat triangles, and
        // on the Margalla slopes the bilinear field is up to a few metres away from them.
        const ay = sampler.triangleHeightAt(ax, az) + LIFT;
        const by = sampler.triangleHeightAt(bx, bz) + LIFT;
        const cy = sampler.triangleHeightAt(cx, cz) + LIFT;
        const dy = sampler.triangleHeightAt(dxp, dzp) + LIFT;

        // Counter-clockwise seen from above; the normals below are +Y, so the winding must
        // agree with them or front-face culling removes every ribbon.
        const quad: number[][] = [
          [ax, ay, az], [bx, by, bz], [cx, cy, cz],
          [ax, ay, az], [cx, cy, cz], [dxp, dy, dzp],
        ];
        for (const v of quad) {
          bucket.positions.push(v[0], v[1], v[2]);
          bucket.normals.push(0, 1, 0);
          bucket.colors.push(color.r, color.g, color.b);
        }
        triangles += 2;
      }
    }
  }

  for (const [kind, bucket] of byKind) {
    if (!bucket.positions.length) continue;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(bucket.positions, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(bucket.normals, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(bucket.colors, 3));
    geo.computeBoundingSphere();
    const mat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: ROAD_STYLE[kind]?.roughness ?? 0.9,
      metalness: 0,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.receiveShadow = true;
    mesh.name = `roads-${kind}`;
    group.add(mesh);
  }

  return { group, triangleCount: triangles };
}
