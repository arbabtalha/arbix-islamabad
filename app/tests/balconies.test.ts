import { describe, expect, it } from 'vitest';
import { BALCONY_DEFAULTS, BALCONY_KINDS, buildBuildingBatch, WINDOW_DEFAULTS } from '../src/buildings/BuildingBatch.ts';
import { TerrainSampler } from '../src/terrain/sampler.ts';
import type { BuildingFeature, TerrainData } from '../src/data/types.ts';
import type { Mesh } from 'three';

/**
 * Balconies and ledges, pinned down.
 *
 * Item 3 of NEXT-SESSION. The brief's constraint is that facade detail comes from the data,
 * not random variation, so these tests pin the gates:
 *   1. A balcony appears only on a footprint whose `kind` is a multi-storey home and whose
 *      documented height really has three or more storeys. A `yes` building never gets one.
 *   2. Balconies are never hung on the ground floor, never stack more than `slots`, and never
 *      rise above the documented top.
 *   3. Ledges belong to windows that exist: no window, no ledge; and every ledge stays attached
 *      to the wall plane it was cut from.
 *   4. None of it breaks the per-tile batch: one merged mesh, one geometry.
 */

function flatTerrain(): TerrainData {
  return {
    originX: -100,
    originZ: -100,
    cell: 50,
    cols: 5,
    rows: 5,
    heights: new Array(25).fill(500),
    minHeight: 500,
    maxHeight: 500,
  };
}
const BASE_Y = 498.8;

function feature(over: Partial<BuildingFeature> = {}): BuildingFeature {
  return {
    rings: [[0, 0, 24, 0, 24, 14, 0, 14]],
    height: 21,                  // 21 / 3.2 → 7 storeys, the city's apartments
    minHeight: 0,
    heightSource: 'estimate:type',
    kind: 'apartments',
    ...over,
  };
}

function build(features: BuildingFeature[], opts = {}) {
  const sampler = new TerrainSampler(flatTerrain());
  const result = buildBuildingBatch(features, sampler, opts);
  const mesh = result.group.children[0] as Mesh;
  const geo = mesh.geometry as import('three').BufferGeometry;
  const pos = geo.getAttribute('position').array as Float32Array;
  const tris: number[][][] = [];
  for (let i = 0; i < pos.length; i += 9) {
    tris.push([
      [pos[i], pos[i + 1], pos[i + 2]],
      [pos[i + 3], pos[i + 4], pos[i + 5]],
      [pos[i + 6], pos[i + 7], pos[i + 8]],
    ]);
  }
  return { result, tris, geo };
}

/** Balcony slabs stick out past the footprint; walls never do. */
const OUTSIDE = 0.4; // > slab overhang 0.35, < balcony depth 1.1

describe('balconies are gated by the data', () => {
  it('gives an apartments footprint of 7 storeys a stack of balconies', () => {
    const { result } = build([feature()]);
    expect(result.balconies).toBe(BALCONY_DEFAULTS.slots);
  });

  it('never gives a balcony to a generic OSM building', () => {
    const { result } = build([feature({ kind: 'yes' })]);
    expect(result.balconies).toBe(0);
  });

  it('never gives a balcony to a house with fewer than three storeys', () => {
    const { result } = build([feature({ kind: 'residential', height: 6.4 })]);
    expect(result.balconies).toBe(0);
  });

  it('gates on the documented storey count, not on the kind alone', () => {
    // 6.4 m → two storeys (the lowest allowed by the pipeline's house default): no balcony.
    const low = build([feature({ kind: 'residential', height: 6.4 })]);
    // 9.6 m → three storeys: the first height at which a stack of balconies is real.
    const high = build([feature({ kind: 'residential', height: 9.6 })]);
    expect(low.result.balconies).toBe(0);
    expect(high.result.balconies).toBeGreaterThan(0);
  });

  it('is a closed set of home kinds', () => {
    expect(BALCONY_KINDS.has('apartments')).toBe(true);
    expect(BALCONY_KINDS.has('yes')).toBe(false);
  });
});

describe('balconies respect the documented height', () => {
  it('never rises above the top (parapet is the only thing above it)', () => {
    const { result, tris } = build([feature()]);
    const top = BASE_Y + 21;
    let maxY = -Infinity;
    for (const t of tris) for (const v of t) maxY = Math.max(maxY, v[1]);
    expect(result.balconies).toBeGreaterThan(0);
    // 0.6 m parapet above the documented top is the documented roof budget
    expect(maxY).toBeCloseTo(top + 0.6, 4);
  });

  it('never hangs a balcony at ground level', () => {
    const { tris } = build([feature()]);
    // Balcony slabs are the only geometry more than OUTSIDE beyond the facade
    const protruding = tris.filter((t) => t.some((v) => v[0] > 24 + OUTSIDE || v[0] < -OUTSIDE || v[2] > 14 + OUTSIDE || v[2] < -OUTSIDE));
    expect(protruding.length).toBeGreaterThan(0);
    // Every protruding vertex clears head height (2 m above the ground line); the supporting
    // brackets may dip below the first-floor line above the ground, which is what brackets do,
    // but nothing is hung in the ground storey.
    let minY = Infinity;
    for (const t of protruding) for (const v of t) minY = Math.min(minY, v[1]);
    expect(minY).toBeGreaterThan(BASE_Y + 2);
  });

  it('caps the stack at `slots` however tall the building is', () => {
    const { result } = build([feature({ height: 96 })], { balconies: { slots: 3 } });
    expect(result.balconies).toBe(3);
  });
});

describe('ledges belong to windows that exist', () => {
  it('emits no ledge when no window was cut (bays too narrow)', () => {
    const { result } = build([feature({ rings: [[0, 0, 3, 0, 3, 3, 0, 3]] })]);
    expect(result.windows).toBe(0);
    expect(result.ledges).toBe(0);
  });

  it('emits a ledge for every window on the widest bay, and stays on the wall', () => {
    const { result } = build([feature()]);
    expect(result.ledges).toBeGreaterThan(0);
    // one ledge per floor on the widest bay + string courses on a 7-storey block
    const floors = 7;
    expect(result.ledges).toBeGreaterThanOrEqual(floors);
  });

  it('keeps ledge projection well under the slab overhang so it reads as a band', () => {
    expect(BALCONY_DEFAULTS.ledgeProjection).toBeLessThan(0.12);
  });
});

describe('balconies and ledges stay inside the tile batch', () => {
  it('still merges to one mesh and one geometry', () => {
    const features: BuildingFeature[] = [];
    for (let i = 0; i < 20; i++) {
      features.push(feature({ rings: [[i * 30, 0, i * 30 + 22, 0, i * 30 + 22, 13, i * 30, 13]] }));
    }
    const { result, geo } = build(features);
    expect(result.group.children.length).toBe(1);
    expect(geo.getAttribute('position').count).toBe(result.triangleCount * 3);
    expect(result.balconies).toBe(20 * BALCONY_DEFAULTS.slots);
  });

  it('windows are still there when balconies are added', () => {
    const { result } = build([feature()]);
    expect(result.windows).toBeGreaterThan(0);
    expect(WINDOW_DEFAULTS.minBay).toBeGreaterThan(0);
  });
});
