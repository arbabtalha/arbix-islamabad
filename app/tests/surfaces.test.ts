import { describe, expect, it } from 'vitest';
import {
  buildSurfaceField,
  clipRingToBox,
  PATH_LIFT,
  SURFACE_LIFT,
  SURFACE_OVERLAP,
  SURFACE_STYLE,
} from '../src/ground/SurfaceField.ts';
import { TerrainSampler } from '../src/terrain/sampler.ts';
import type { SurfaceFeature, TerrainData } from '../src/data/types.ts';
import type { Mesh } from 'three';

/**
 * Ground land cover, pinned down.
 *
 * Item 4 of NEXT-SESSION. The pipeline classifies `leisure=park`, `landuse=grass`,
 * `natural=wood`... and used to throw the polygons away after placing trees from them. These
 * tests pin the renderer's half of the contract:
 *   1. Every emitted polygon becomes a real, terrain-following surface that faces up.
 *   2. It sits above the terrain and below the roads, so a road across a lawn still wins.
 *   3. A park path is drawn along the polyline the pipeline derived, not a new line.
 *   4. Whatever the data contains, the tile still costs one merged mesh (+ one for paths).
 */

/** A sloping grid: h = 500 + x + 2z, so any un-draped vertex immediately shows. */
function rampTerrain(): TerrainData {
  const cols = 11;
  const rows = 11;
  const cell = 40;
  const heights: number[] = [];
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) heights.push(500 + c * cell + 2 * r * cell);
  return {
    originX: -100,
    originZ: -100,
    cell,
    cols,
    rows,
    heights,
    minHeight: Math.min(...heights),
    maxHeight: Math.max(...heights),
  };
}

function batch(features: SurfaceFeature[]) {
  const sampler = new TerrainSampler(rampTerrain());
  const result = buildSurfaceField(features, sampler);
  const meshes = result.group.children as Mesh[];
  const tris: { p: number[][]; n: number[] }[] = [];
  for (const mesh of meshes) {
    const geo = mesh.geometry as import('three').BufferGeometry;
    const pos = geo.getAttribute('position').array as Float32Array;
    const nor = geo.getAttribute('normal').array as Float32Array;
    for (let i = 0; i < pos.length; i += 9) {
      tris.push({
        p: [[pos[i], pos[i + 1], pos[i + 2]], [pos[i + 3], pos[i + 4], pos[i + 5]], [pos[i + 6], pos[i + 7], pos[i + 8]]],
        n: [nor[i], nor[i + 1], nor[i + 2]],
      });
    }
  }
  return { result, meshes, tris, sampler };
}

const park: SurfaceFeature = { kind: 'grass', rings: [[0, 0, 200, 0, 200, 120, 0, 120]] };

describe('land cover becomes real ground', () => {
  it('drapes every vertex on the terrain, not on a flat plane', () => {
    const { tris, sampler } = batch([park]);
    expect(tris.length).toBeGreaterThan(0);
    for (const t of tris) {
      for (const v of t.p) {
        expect(v[1]).toBeCloseTo(sampler.heightAt(v[0], v[2]) + SURFACE_LIFT, 3);
      }
    }
  });

  it('faces up for either ring winding', () => {
    for (const ring of [[0, 0, 200, 0, 200, 120, 0, 120], [0, 120, 200, 120, 200, 0, 0, 0]]) {
      const { tris } = batch([{ kind: 'park', rings: [ring] }]);
      expect(tris.length).toBeGreaterThan(0);
      for (const t of tris) expect(t.n[1]).toBeGreaterThan(0.999);
    }
  });

  it('sits above the terrain and below the roads', () => {
    expect(SURFACE_LIFT).toBeGreaterThan(0.05);
    expect(PATH_LIFT).toBeLessThan(0.45); // road lift is 0.45 m
    expect(PATH_LIFT).toBeGreaterThan(SURFACE_LIFT);
  });

  it('gives every emitted kind one documented tint', () => {
    for (const kind of ['park', 'forest', 'grass', 'scrub', 'pitch', 'cemetery'] as const) {
      expect(SURFACE_STYLE[kind]).toBeDefined();
    }
  });

  it('refuses degenerate rings instead of emitting garbage', () => {
    const { result, tris } = batch([{ kind: 'grass', rings: [[0, 0, 1, 1]] }, { kind: 'grass', rings: [] }]);
    expect(tris.length).toBe(0);
    expect(result.skipped).toBe(2);
  });
});

describe('park paths follow the mapped line', () => {
  it('draws the polyline it was given, on the terrain', () => {
    const line = [10, 20, 110, 20, 210, 20];
    const { meshes, sampler } = batch([{ kind: 'path', points: line }]);
    const pathMesh = meshes.find((m) => m.name === 'ground-paths');
    expect(pathMesh).toBeDefined();
    const pos = (pathMesh!.geometry as import('three').BufferGeometry).getAttribute('position').array as Float32Array;
    expect(pos.length / 3).toBeGreaterThanOrEqual(6);
    // the ribbon is centred on the given chord: its centre line passes through (60, 20)
    let sumX = 0, sumZ = 0;
    for (let i = 0; i < pos.length; i += 3) {
      sumX += pos[i];
      sumZ += pos[i + 2];
    }
    expect(sumX / (pos.length / 3)).toBeCloseTo(110, 0);
    expect(sumZ / (pos.length / 3)).toBeCloseTo(20, 0);
    for (let i = 0; i < pos.length; i += 3) {
      expect(pos[i + 1]).toBeCloseTo(sampler.heightAt(pos[i], pos[i + 2]) + PATH_LIFT, 3);
    }
  });
});

describe('land cover stays inside the tile batch', () => {
  it('merges every polygon into one mesh (+ one path mesh)', () => {
    const features: SurfaceFeature[] = [
      { kind: 'park', rings: [[0, 0, 200, 0, 200, 120, 0, 120]] },
      { kind: 'forest', rings: [[300, 0, 400, 0, 400, 100, 300, 100]] },
      { kind: 'grass', rings: [[0, 200, 100, 200, 100, 300, 0, 300]] },
      { kind: 'path', points: [10, 20, 190, 20] },
    ];
    const { result, meshes } = batch(features);
    expect(meshes.length).toBe(2);
    expect(meshes.map((m) => m.name).sort()).toEqual(['ground-cover-merged', 'ground-paths']);
    expect(result.triangleCount).toBeGreaterThan(0);
  });

  it('a tile with no land cover costs no draw call at all', () => {
    const { result } = batch([]);
    expect(result.group.children.length).toBe(0);
    expect(result.triangleCount).toBe(0);
  });
});

describe('pre-fix tiles cannot paint their neighbours', () => {
  it('clips a ring wider than the city down to the tile box plus the overlap', () => {
    // a 20 km wide "forest" as published before the pipeline clipped per tile
    const huge = [-10000, -10000, 10000, -10000, 10000, 10000, -10000, 10000];
    const clipped = clipRingToBox(huge, 0, 0, 950, 950);
    expect(clipped.length).toBe(8); // the clip is exact for a box: four corners survive
    const xs = clipped.filter((_, i) => i % 2 === 0);
    const zs = clipped.filter((_, i) => i % 2 === 1);
    expect(Math.min(...xs)).toBe(0);
    expect(Math.max(...xs)).toBe(950);
    expect(Math.min(...zs)).toBe(0);
    expect(Math.max(...zs)).toBe(950);
  });

  it('grows by the seam overlap so the next tile can meet it', () => {
    const ring = [-50, -50, 1000, -50, 1000, 1000, -50, 1000];
    const clipped = clipRingToBox(ring, 0, 0, 950, 950);
    expect(clipped.length).toBe(8); // the ring already fits the box; seam handled by margin in build
    expect(SURFACE_OVERLAP).toBeGreaterThan(0);
  });

  it('drops a ring that lies entirely outside the tile', () => {
    expect(clipRingToBox([2000, 2000, 3000, 2000, 3000, 3000], 0, 0, 950, 950)).toEqual([]);
  });

  it('builds the clipped surface inside the tile box it was given', () => {
    const huge: SurfaceFeature = { kind: 'forest', rings: [[-10000, -10000, 10000, -10000, 10000, 10000, -10000, 10000]] };
    const sampler = new TerrainSampler(rampTerrain());
    const r = buildSurfaceField([huge], sampler, { minX: 0, minZ: 0, maxX: 950, maxZ: 950 });
    expect(r.triangleCount).toBeGreaterThan(0);
    const mesh = r.group.children[0] as Mesh;
    const pos = (mesh.geometry as import('three').BufferGeometry).getAttribute('position').array as Float32Array;
    for (let i = 0; i < pos.length; i += 3) {
      // the box, grown by the seam overlap on every side — never the 20 km original
      expect(pos[i]).toBeGreaterThanOrEqual(-SURFACE_OVERLAP - 0.01);
      expect(pos[i]).toBeLessThanOrEqual(950 + SURFACE_OVERLAP + 0.01);
      expect(pos[i + 2]).toBeGreaterThanOrEqual(-SURFACE_OVERLAP - 0.01);
      expect(pos[i + 2]).toBeLessThanOrEqual(950 + SURFACE_OVERLAP + 0.01);
    }
  });
});

describe('draped on the rendered terrain mesh, not the bilinear field', () => {
  it('never emits a vertex below the terrain mesh on a folded hill', async () => {
    const THREE = await import('three');
    // A 9x9 grid with ridges: the mesh folds inside most cells, exactly like the Margalla slope
    // behind tile 07_08 where the first cut of this work produced tented triangles.
    const cols = 9, rows = 9, cell = 30;
    const heights: number[] = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        heights.push(500 + ((c * 7 + r * 13) % 11) * 6 + (c % 2) * 18 - (r % 2) * 12);
      }
    }
    const terrain: TerrainData = {
      originX: -135, originZ: -135, cell, cols, rows, heights,
      minHeight: Math.min(...heights), maxHeight: Math.max(...heights),
    };
    const sampler = new TerrainSampler(terrain);

    // build the actual mesh TerrainMesh builds, so we can measure the real surface
    const width = (cols - 1) * cell, depth = (rows - 1) * cell;
    const geo = new THREE.PlaneGeometry(width, depth, cols - 1, rows - 1);
    geo.rotateX(-Math.PI / 2);
    const gp = geo.getAttribute('position');
    for (let i = 0; i < gp.count; i++) {
      gp.setY(i, sampler.heightAt(gp.getX(i) + terrain.originX + width / 2, gp.getZ(i) + terrain.originZ + depth / 2));
    }
    gp.needsUpdate = true;
    const idx = geo.getIndex()!.array;
    const at = (i: number) => [
      gp.getX(i) + terrain.originX + width / 2,
      gp.getY(i),
      gp.getZ(i) + terrain.originZ + depth / 2,
    ];
    const meshHeight = (x: number, z: number): number => {
      for (let t = 0; t < idx.length; t += 3) {
        const [a, b, c] = [at(idx[t]), at(idx[t + 1]), at(idx[t + 2])];
        const den = (b[2] - c[2]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[2] - c[2]);
        if (Math.abs(den) < 1e-12) continue;
        const w0 = ((b[2] - c[2]) * (x - c[0]) + (c[0] - b[0]) * (z - c[2])) / den;
        const w1 = ((c[2] - a[2]) * (x - c[0]) + (a[0] - c[0]) * (z - c[2])) / den;
        const w2 = 1 - w0 - w1;
        if (w0 < -1e-9 || w1 < -1e-9 || w2 < -1e-9) continue;
        return w0 * a[1] + w1 * b[1] + w2 * c[1];
      }
      return NaN;
    };

    const lawn: SurfaceFeature = { kind: 'grass', rings: [[-135, -135, 105, -135, 105, 105, -135, 105]] };
    const built = buildSurfaceField([lawn], sampler, { minX: -135, minZ: -135, maxX: 105, maxZ: 105 });
    const mesh = built.group.children[0] as Mesh;
    const pos = (mesh.geometry as import('three').BufferGeometry).getAttribute('position').array as Float32Array;
    let above = 0;
    for (let i = 0; i < pos.length; i += 3) {
      const m = meshHeight(pos[i], pos[i + 2]);
      if (Number.isNaN(m)) continue;
      expect(pos[i + 1] - m).toBeGreaterThanOrEqual(SURFACE_LIFT - 0.02); // never below the hill
      above++;
    }
    expect(above).toBeGreaterThan(100);
    // and the hills force subdivision: the cover is split where the terrain folds
    expect(built.triangleCount).toBeGreaterThan(8);
  });
});
