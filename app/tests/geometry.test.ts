import { describe, expect, it } from 'vitest';
import { triangulateRing } from '../src/buildings/BuildingBatch.ts';
import { CollisionField } from '../src/physics/Collision.ts';
import type { BuildingFeature } from '../src/data/types.ts';

describe('footprint triangulation', () => {
  it('triangulates a square into two triangles with the right area', () => {
    const ring = [0, 0, 10, 0, 10, 10, 0, 10];
    const tris = triangulateRing(ring);
    expect(tris.length).toBe(6);
    let area = 0;
    for (let t = 0; t < tris.length; t += 3) {
      const [a, b, c] = [tris[t], tris[t + 1], tris[t + 2]];
      area += Math.abs(
        (ring[b * 2] - ring[a * 2]) * (ring[c * 2 + 1] - ring[a * 2 + 1]) -
        (ring[b * 2 + 1] - ring[a * 2 + 1]) * (ring[c * 2] - ring[a * 2]),
      ) / 2;
    }
    expect(area).toBeCloseTo(100, 5);
  });

  it('handles a concave L-shaped footprint without losing area', () => {
    const ring = [0, 0, 20, 0, 20, 8, 8, 8, 8, 20, 0, 20];
    const tris = triangulateRing(ring);
    let area = 0;
    for (let t = 0; t < tris.length; t += 3) {
      const [a, b, c] = [tris[t], tris[t + 1], tris[t + 2]];
      area += Math.abs(
        (ring[b * 2] - ring[a * 2]) * (ring[c * 2 + 1] - ring[a * 2 + 1]) -
        (ring[b * 2 + 1] - ring[a * 2 + 1]) * (ring[c * 2] - ring[a * 2]),
      ) / 2;
    }
    // 20x8 plus 8x12
    expect(area).toBeCloseTo(160 + 96, 4);
  });

  it('refuses degenerate rings', () => {
    expect(triangulateRing([0, 0, 1, 1]).length).toBe(0);
  });
});

describe('collision field', () => {
  const buildings: BuildingFeature[] = [
    {
      rings: [[0, 0, 20, 0, 20, 20, 0, 20]],
      height: 12,
      minHeight: 0,
      heightSource: 'tag:height',
      kind: 'residential',
    },
  ];

  it('pushes a walker out of a footprint', () => {
    const f = new CollisionField();
    f.addBuildings(buildings);
    const res = f.resolve(10, 10, 0.4, 0);
    expect(res.hit).toBe(true);
    const outside = res.x <= -0.4 || res.x >= 20.4 || res.z <= -0.4 || res.z >= 20.4;
    expect(outside).toBe(true);
  });

  it('leaves a walker outside the footprint alone', () => {
    const f = new CollisionField();
    f.addBuildings(buildings);
    const res = f.resolve(40, 40, 0.4, 0);
    expect(res.hit).toBe(false);
    expect(res.x).toBeCloseTo(40, 6);
    expect(res.z).toBeCloseTo(40, 6);
  });

  it('does not block a camera flying above the roof', () => {
    const f = new CollisionField();
    f.addBuildings(buildings);
    const res = f.resolve(10, 10, 0.4, 200);
    expect(res.hit).toBe(false);
  });

  it('keeps a walker touching a wall exactly one radius away', () => {
    const f = new CollisionField();
    f.addBuildings(buildings);
    const res = f.resolve(10, 20.1, 0.5, 0);
    expect(res.hit).toBe(true);
    expect(res.z).toBeGreaterThanOrEqual(20 + 0.5 - 1e-6);
  });
});
