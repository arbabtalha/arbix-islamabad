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
