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

      const ax = x1 + nx, az = z1 + nz;
      const bx = x2 + nx, bz = z2 + nz;
      const cx = x2 - nx, cz = z2 - nz;
      const dxp = x1 - nx, dzp = z1 - nz;

      const ay = sampler.heightAt(ax, az) + LIFT;
      const by = sampler.heightAt(bx, bz) + LIFT;
      const cy = sampler.heightAt(cx, cz) + LIFT;
      const dy = sampler.heightAt(dxp, dzp) + LIFT;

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
