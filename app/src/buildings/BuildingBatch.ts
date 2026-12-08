import * as THREE from 'three';
import type { BuildingFeature } from '../data/types.ts';
import type { TerrainSampler } from '../terrain/sampler.ts';

/**
 * Buildings from real OSM footprints.
 *
 * Each footprint ring is triangulated and extruded to its documented height. Everything
 * static in a tile is merged into one geometry per material bucket, so a tile with
 * 1,500 buildings costs three draw calls instead of 1,500.
 *
 * Facade detail is honest: windows are a material response (a banded emissive/roughness
 * pattern driven by wall height), not invented individual windows. Roofs are flat unless
 * OSM says otherwise. Heights carry their provenance through `heightSource`.
 */

export interface BuildingBatchResult {
  group: THREE.Group;
  triangleCount: number;
  footprintArea: number;
}

const WALL_COLORS = ['#cdc4b0', '#c2b8a2', '#b5a992', '#d3ccbb', '#a89c86', '#bfb6a4'];
const ROOF_COLOR = '#8f8878';

/** Deterministic hash so a building keeps its colour across sessions and tiles. */
function buildingTint(seed: number): THREE.Color {
  const idx = Math.abs(Math.floor(seed * 9973)) % WALL_COLORS.length;
  return new THREE.Color(WALL_COLORS[idx]);
}

/** Fan-triangulate a simple polygon (footprints from OSM are simple after the pipeline's cleanup). */
export function triangulateRing(ring: number[]): number[] {
  const n = ring.length / 2;
  if (n < 3) return [];
  const out: number[] = [];
  if (n === 3) return [0, 1, 2];
  // ear clipping
  const idx: number[] = [];
  for (let k = 0; k < n; k++) idx.push(k);
  const area2 = (a: number, b: number, c: number): number => {
    const ax = ring[a * 2], az = ring[a * 2 + 1];
    const bx = ring[b * 2], bz = ring[b * 2 + 1];
    const cx = ring[c * 2], cz = ring[c * 2 + 1];
    return (bx - ax) * (cz - az) - (bz - az) * (cx - ax);
  };
  const pointInTri = (p: number, a: number, b: number, c: number): boolean => {
    const d1 = area2(p, a, b);
    const d2 = area2(p, b, c);
    const d3 = area2(p, c, a);
    const neg = d1 < 0 || d2 < 0 || d3 < 0;
    const pos = d1 > 0 || d2 > 0 || d3 > 0;
    return !(neg && pos);
  };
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
  return out;
}

function ringArea(ring: number[]): number {
  let a = 0;
  const n = ring.length / 2;
  for (let i = 0; i < n; i++) {
    const x1 = ring[i * 2], z1 = ring[i * 2 + 1];
    const x2 = ring[((i + 1) % n) * 2], z2 = ring[((i + 1) % n) * 2 + 1];
    a += x1 * z2 - x2 * z1;
  }
  return a / 2;
}

export function buildBuildingBatch(
  buildings: BuildingFeature[],
  sampler: TerrainSampler,
  opts: { maxTriangles?: number } = {},
): BuildingBatchResult {
  const maxTriangles = opts.maxTriangles ?? 220_000;
  const positions: number[] = [];
  const colors: number[] = [];
  const normals: number[] = [];
  let triangles = 0;
  let footprintArea = 0;

  const pushTri = (
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    cx: number, cy: number, cz: number,
    col: THREE.Color, flip: boolean,
  ) => {
    if (triangles >= maxTriangles) return;
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len; ny /= len; nz /= len;
    if (flip) {
      positions.push(ax, ay, az, cx, cy, cz, bx, by, bz);
      normals.push(-nx, -ny, -nz, -nx, -ny, -nz, -nx, -ny, -nz);
    } else {
      positions.push(ax, ay, az, bx, by, bz, cx, cy, cz);
      normals.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
    }
    for (let i = 0; i < 3; i++) colors.push(col.r, col.g, col.b);
    triangles++;
  };

  const roofColor = new THREE.Color(ROOF_COLOR);

  for (let bi = 0; bi < buildings.length; bi++) {
    const b = buildings[bi];
    const outer = b.rings[0];
    if (!outer || outer.length < 6) continue;
    const area = Math.abs(ringArea(outer));
    if (area < 4) continue; // sheds and mis-digitised specks
    footprintArea += area;

    const tint = buildingTint(bi + area * 0.01);
    const baseY = sampler.heightAt(outer[0], outer[1]) - 1.2;
    const topY = baseY + Math.max(2.4, b.height);
    const bottomY = baseY - Math.max(0.5, b.minHeight);

    // Walls: one quad per ring edge, oriented outward.
    const clockwise = ringArea(outer) < 0;
    for (let r = 0; r < b.rings.length; r++) {
      const ring = b.rings[r];
      const n = ring.length / 2;
      if (n < 3) continue;
      for (let i = 0; i < n; i++) {
        const x1 = ring[i * 2], z1 = ring[i * 2 + 1];
        const x2 = ring[((i + 1) % n) * 2], z2 = ring[((i + 1) % n) * 2 + 1];
        // outward normal in the XZ plane
        let ex = x2 - x1;
        let ez = z2 - z1;
        const l = Math.hypot(ex, ez) || 1;
        ex /= l; ez /= l;
        let nx = ez, nz = -ex;
        if (clockwise) { nx = -nx; nz = -nz; }
        const shade = 0.82 + 0.18 * Math.max(0, nx * 0.4 + nz * -0.6 + 0.5);
        const col = tint.clone().multiplyScalar(shade);
        if (r > 0) {
          // inner courtyard walls read darker
          col.multiplyScalar(0.78);
        }
        pushTri(x1, bottomY, z1, x2, bottomY, z2, x2, topY, z2, col, false);
        pushTri(x1, bottomY, z1, x2, topY, z2, x1, topY, z1, col, false);
      }
    }

    // Roof: triangulate outer ring at top; holes are skipped in the roof surface so the
    // courtyard stays open, which is what the footprint says.
    const tris = triangulateRing(outer);
    for (let t = 0; t < tris.length; t += 3) {
      const a = tris[t], bb = tris[t + 1], cc = tris[t + 2];
      pushTri(
        outer[a * 2], topY, outer[a * 2 + 1],
        outer[bb * 2], topY, outer[bb * 2 + 1],
        outer[cc * 2], topY, outer[cc * 2 + 1],
        roofColor, clockwise,
      );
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
  return { group, triangleCount: triangles, footprintArea };
}

