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
  const maxTriangles = opts.maxTriangles ?? 420_000;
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
    //
    // `clockwise` tells us which side is outside in the (x, z) plane. The triangle winding that
    // produces that outward normal is the *opposite* of the naive order, because +z points
    // south: for a counter-clockwise ring the edge (a, b, b+up) faces inward. Getting this
    // wrong does not make the walls disappear, it makes every facade in the city render black
    // because it is lit from behind, so it is derived here and checked in the render tests.
    const clockwise = ringArea(outer) < 0;
    const wallFlip = !clockwise;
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
        // Storey bands: the wall is split into floor-height strips, each alternating a few
        // percent of shade, which reads as floor slabs at walking distance without any
        // invented window geometry or texture.
        const wallHeight = topY - bottomY;
        const floors = Math.max(1, Math.min(28, Math.round(wallHeight / 3.2)));
        const step = wallHeight / floors;
        for (let f = 0; f < floors; f++) {
          const y0 = bottomY + f * step;
          const y1 = y0 + step;
          const band = f % 2 === 0 ? 1.0 : 0.945;
          const slab = f === 0 ? 0.92 : band;
          const c2 = col.clone().multiplyScalar(slab);
          // a hairline of darkening at each slab edge
          const edge = Math.min(0.12, step * 0.06);
          pushTri(x1, y0, z1, x2, y0, z2, x2, y0 + edge, z2, c2.clone().multiplyScalar(0.88), wallFlip);
          pushTri(x1, y0, z1, x2, y0 + edge, z2, x1, y0 + edge, z1, c2.clone().multiplyScalar(0.88), wallFlip);
          pushTri(x1, y0 + edge, z1, x2, y0 + edge, z2, x2, y1, z2, c2, wallFlip);
          pushTri(x1, y0 + edge, z1, x2, y1, z2, x1, y1, z1, c2, wallFlip);
        }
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
        roofColor,
        false, // triangulateRing already returns +Y-facing triangles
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

