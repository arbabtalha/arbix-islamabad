/**
 * Nothing static may float above or sink into the terrain the eye sees.
 *
 * The visible ground is the terrain *mesh*: `PlaneGeometry` splits every 22 m cell along one
 * diagonal into two flat triangles. The bilinear `heightAt` field is a different surface, and on
 * the Margalla slopes the two disagree by several metres. Land cover was moved to
 * `triangleHeightAt` first (its report found up to 4.8 m); this pins the same rule for roads and
 * buildings.
 */
import { describe, expect, it } from 'vitest';
import { Mesh } from 'three';
import type { TerrainData } from '../src/data/types.ts';
import type { RoadSegment, BuildingFeature } from '../src/data/types.ts';
import { TerrainSampler } from '../src/terrain/sampler.ts';
import { buildRoadNetwork, ROAD_STEP_M } from '../src/roads/RoadNetwork.ts';
import { buildBuildingBatch } from '../src/buildings/BuildingBatch.ts';

/**
 * A smooth Margalla-like slope: ~16 m of relief per 22 m cell at the steepest, which is the
 * order the real terrain has. (A checkerboard of alternating heights would be even harsher, but
 * no flat surface — mesh included — can follow it, so it is not a fair test of drape code.)
 */
function ridgeTerrain(): TerrainData {
  const cols = 40;
  const rows = 40;
  const cell = 22;
  const heights: number[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x = c * cell;
      const z = r * cell;
      heights.push(500 + 40 * Math.sin(x / 180) + 26 * Math.cos(z / 240) + 0.18 * x);
    }
  }
  let min = Infinity;
  let max = -Infinity;
  for (const h of heights) { min = Math.min(min, h); max = Math.max(max, h); }
  return { originX: 0, originZ: 0, cell, cols, rows, heights, minHeight: min, maxHeight: max };
}

describe('roads follow the rendered terrain mesh', () => {
  it('samples the triangle plane, not the bilinear field', () => {
    const sampler = new TerrainSampler(ridgeTerrain());
    const road: RoadSegment = { kind: 'residential', width: 8, points: [40, 40, 90, 90] };
    const { group } = buildRoadNetwork([road], sampler);
    const mesh = group.children[0] as Mesh;
    const pos = (mesh.geometry as import('three').BufferGeometry).getAttribute('position').array as Float32Array;
    let maxGap = 0;
    for (let i = 0; i < pos.length; i += 9) {
      const cx = (pos[i] + pos[i + 3] + pos[i + 6]) / 3;
      const cz = (pos[i + 2] + pos[i + 5] + pos[i + 8]) / 3;
      const cy = (pos[i + 1] + pos[i + 4] + pos[i + 7]) / 3;
      maxGap = Math.max(maxGap, Math.abs(cy - 0.45 - sampler.triangleHeightAt(cx, cz)));
    }
    // the ribbon sits 0.45 m above the terrain mesh — the lift — and nowhere else
    expect(maxGap).toBeLessThan(1.0);
  });

  it('does not subdivide a long segment over flat ground', () => {
    // a 600 m straight on a flat grid needs exactly one quad: splitting it would be wasted geometry
    const flat: TerrainData = {
      originX: 0, originZ: 0, cell: 22, cols: 40, rows: 40,
      heights: new Array(1600).fill(500), minHeight: 500, maxHeight: 500,
    };
    const sampler = new TerrainSampler(flat);
    const road: RoadSegment = { kind: 'primary', width: 6, points: [10, 10, 610, 10] };
    expect(buildRoadNetwork([road], sampler).triangleCount).toBe(2);
  });

  it('subdivides a long segment that climbs a slope', () => {
    const sampler = new TerrainSampler(ridgeTerrain());
    const road: RoadSegment = { kind: 'primary', width: 6, points: [10, 10, 610, 10] };
    const tris = buildRoadNetwork([road], sampler).triangleCount;
    expect(tris).toBeGreaterThan(8);
    // but it is still bounded by the fixed step, so it cannot explode
    expect(tris).toBeLessThanOrEqual(2 * Math.ceil(600 / ROAD_STEP_M));
  });

  it('cutting the ribbon where the slope demands keeps it on the surface', () => {
    const sampler = new TerrainSampler(ridgeTerrain());
    const road: RoadSegment = { kind: 'primary', width: 8, points: [10, 10, 610, 10] };
    const { group } = buildRoadNetwork([road], sampler);
    const mesh = group.children[0] as Mesh;
    const pos = (mesh.geometry as import('three').BufferGeometry).getAttribute('position').array as Float32Array;
    // sample inside every triangle: the terrain must not poke through the road by more than the
    // lift, or the asphalt is buried at that spot
    let worst = 0;
    for (let i = 0; i < pos.length; i += 9) {
      const A = [pos[i], pos[i + 1], pos[i + 2]];
      const B = [pos[i + 3], pos[i + 4], pos[i + 5]];
      const C = [pos[i + 6], pos[i + 7], pos[i + 8]];
      for (let u = 0; u <= 3; u++) {
        for (let v = 0; v <= 3 - u; v++) {
          const w0 = u / 3, w1 = v / 3, w2 = 1 - w0 - w1;
          const x = A[0] * w0 + B[0] * w1 + C[0] * w2;
          const y = A[1] * w0 + B[1] * w1 + C[1] * w2;
          const z = A[2] * w0 + B[2] * w1 + C[2] * w2;
          worst = Math.max(worst, sampler.triangleHeightAt(x, z) - y);
        }
      }
    }
    expect(worst).toBeLessThan(0.5);
  });
});

describe('buildings stand on the highest ground under their footprint', () => {
  it('does not sink the far corner on a slope', () => {
    const sampler = new TerrainSampler(ridgeTerrain());
    // a 20 x 20 m footprint straddling a steep part of the crest
    const building: BuildingFeature = {
      rings: [[30, 30, 50, 30, 50, 50, 30, 50]],
      height: 9,
      minHeight: 0,
      heightSource: 'estimate:type',
      kind: 'yes',
    };
    const { group } = buildBuildingBatch([building], sampler);
    const mesh = group.children[0] as Mesh;
    const pos = (mesh.geometry as import('three').BufferGeometry).getAttribute('position').array as Float32Array;
    let minY = Infinity;
    for (let i = 1; i < pos.length; i += 3) minY = Math.min(minY, pos[i]);
    // the foot must be at or below the *highest* corner of the footprint minus the 1.2 m embed,
    // i.e. the building cannot hang in the air over its steepest corner
    const corners = [[30, 30], [50, 30], [50, 50], [30, 50]];
    const highest = Math.max(...corners.map(([x, z]) => sampler.triangleHeightAt(x, z)));
    expect(minY).toBeLessThanOrEqual(highest - 1.2 + 1e-3);
    // and it must not be buried either: the walls start within a few metres of the ground
    expect(highest - 1.2 - minY).toBeLessThan(3);
  });
});
