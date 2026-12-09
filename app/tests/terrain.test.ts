import { describe, expect, it } from 'vitest';
import { TerrainSampler } from '../src/terrain/sampler.ts';
import type { TerrainData } from '../src/data/types.ts';

/** A 3x3 grid, 30 m cells, rising to the south and the east: h = 100 + x + 2z. */
function rampTerrain(): TerrainData {
  const cols = 3;
  const rows = 3;
  const cell = 30;
  const heights: number[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      heights.push(100 + c * cell + 2 * r * cell);
    }
  }
  return {
    originX: 0,
    originZ: 0,
    cell,
    cols,
    rows,
    heights,
    minHeight: Math.min(...heights),
    maxHeight: Math.max(...heights),
  };
}

describe('TerrainSampler', () => {
  it('returns the corner values exactly at the grid nodes', () => {
    const s = new TerrainSampler(rampTerrain());
    expect(s.heightAt(0, 0)).toBeCloseTo(100, 5);
    expect(s.heightAt(60, 60)).toBeCloseTo(100 + 60 + 120, 5);
  });

  it('interpolates linearly between nodes', () => {
    const s = new TerrainSampler(rampTerrain());
    expect(s.heightAt(30, 0)).toBeCloseTo(130, 5);
    expect(s.heightAt(0, 30)).toBeCloseTo(160, 5);
    expect(s.heightAt(15, 15)).toBeCloseTo(100 + 15 + 30, 5);
  });

  it('clamps outside the grid rather than throwing', () => {
    const s = new TerrainSampler(rampTerrain());
    expect(s.heightAt(-500, -500)).toBeCloseTo(100, 5);
    expect(s.heightAt(9999, 9999)).toBeCloseTo(280, 5);
    expect(s.contains(-1, 0)).toBe(false);
    expect(s.contains(30, 30)).toBe(true);
  });

  it('reports a flat surface as zero slope and a ramp as sloping', () => {
    const flat: TerrainData = {
      originX: 0, originZ: 0, cell: 10, cols: 3, rows: 3,
      heights: new Array(9).fill(500), minHeight: 500, maxHeight: 500,
    };
    expect(new TerrainSampler(flat).slopeDegrees(10, 10)).toBeCloseTo(0, 4);
    const ramp = new TerrainSampler(rampTerrain());
    expect(ramp.slopeDegrees(30, 30)).toBeGreaterThan(1);
  });
});

/**
 * The rendered terrain is a triangle mesh, and a triangle is the only surface the eye and the
 * depth buffer ever see. `heightAt` is bilinear and therefore disagrees with that mesh on any
 * cell whose four corners are not coplanar — on the Margalla slopes, by up to several metres.
 * Anything laid flat on the ground (land cover, the walk inside a park) must sample the mesh.
 */
describe('triangleHeightAt — elevation on the rendered mesh', () => {
  /** 3x3 grid whose middle cell folds: h00 + h11 - h10 - h01 = 112 + 100 - 100 - 100 = 12 m. */
  function foldedTerrain(): TerrainData {
    const heights = [100, 100, 100, 100, 100, 100, 100, 112, 100];
    return {
      originX: 0, originZ: 0, cell: 30, cols: 3, rows: 3, heights,
      minHeight: Math.min(...heights), maxHeight: Math.max(...heights),
    };
  }

  it('is exact at the grid nodes, where any interpolation must agree', () => {
    const s = new TerrainSampler(foldedTerrain());
    expect(s.triangleHeightAt(0, 0)).toBeCloseTo(100, 6);
    expect(s.triangleHeightAt(30, 60)).toBeCloseTo(112, 6);
    expect(s.triangleHeightAt(60, 60)).toBeCloseTo(100, 6);
  });

  it('follows the mesh\'s own triangles through a folded cell (not the bilinear blend)', () => {
    const s = new TerrainSampler(foldedTerrain());
    // Point (33, 45) lies in the cell whose far corner reaches 112 m and is cut by the
    // h10–h01 diagonal: the mesh's own plane gives 101.2 m where the bilinear field returns a
    // value close enough to it that a naive erp never notices — the error appears at the
    // fold point (45, 45), where the mesh is 3 m above the bilinear interpolation.
    expect(s.triangleHeightAt(45, 45)).toBeCloseTo(106, 4);
    expect(s.heightAt(45, 45)).toBeCloseTo(103, 4);
    expect(s.triangleHeightAt(45, 45) - s.heightAt(45, 45)).toBeGreaterThan(2);
    // the mesh is continuous across the diagonal, so the two triangles meet exactly
    expect(s.triangleHeightAt(30, 30)).toBeCloseTo(s.heightAt(30, 30), 1);
  });

  it('matches a real PlaneGeometry mesh built the way TerrainMesh builds it', async () => {
    const THREE = await import('three');
    const data = foldedTerrain();
    const s = new TerrainSampler(data);
    const width = (data.cols - 1) * data.cell;
    const depth = (data.rows - 1) * data.cell;
    const geo = new THREE.PlaneGeometry(width, depth, data.cols - 1, data.rows - 1);
    geo.rotateX(-Math.PI / 2);
    const pos = geo.getAttribute('position');
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i) + width / 2;
      const z = pos.getZ(i) + depth / 2;
      pos.setY(i, s.heightAt(x, z));
    }
    pos.needsUpdate = true;
    const idx = geo.getIndex()!.array;
    const at = (i: number): number[] => [pos.getX(i) + width / 2, pos.getY(i), pos.getZ(i) + depth / 2];
    // exact point-in-triangle height, independent of the sampler's formula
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
    for (let k = 0; k < 200; k++) {
      const x = Math.random() * width;
      const z = Math.random() * depth;
      const want = meshHeight(x, z);
      if (Number.isNaN(want)) continue;
      expect(s.triangleHeightAt(x, z)).toBeCloseTo(want, 4);
    }
  });
});
