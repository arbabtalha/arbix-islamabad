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

describe('surface winding', () => {
  /**
   * A horizontal surface must face +Y. In this frame +z points south, so a triangle that is
   * counter-clockwise in the (x, z) plane has a *downward* world normal — this exact inversion
   * once made every road, water surface and roof invisible.
   */
  const normalY = (ring: number[], tris: number[], t: number): number => {
    const [a, b, c] = [tris[t], tris[t + 1], tris[t + 2]];
    const ax = ring[a * 2], az = ring[a * 2 + 1];
    const ux = ring[b * 2] - ax, uz = ring[b * 2 + 1] - az;
    const vx = ring[c * 2] - ax, vz = ring[c * 2 + 1] - az;
    // cross product of (ux, 0, uz) and (vx, 0, vz); only y survives
    return uz * vx - ux * vz;
  };

  it('faces up for a clockwise ring', () => {
    const ring = [0, 0, 0, 10, 10, 10, 10, 0]; // clockwise in (x, z)
    const tris = triangulateRing(ring);
    expect(tris.length).toBeGreaterThan(0);
    for (let t = 0; t < tris.length; t += 3) expect(normalY(ring, tris, t)).toBeGreaterThan(0);
  });

  it('faces up for a counter-clockwise ring too', () => {
    const ring = [0, 0, 10, 0, 10, 10, 0, 10]; // counter-clockwise in (x, z)
    const tris = triangulateRing(ring);
    for (let t = 0; t < tris.length; t += 3) expect(normalY(ring, tris, t)).toBeGreaterThan(0);
  });

  it('faces up for a concave ring of either winding', () => {
    const ccw = [0, 0, 20, 0, 20, 8, 8, 8, 8, 20, 0, 20];
    const cw = [0, 20, 8, 20, 8, 8, 20, 8, 20, 0, 0, 0];
    for (const ring of [ccw, cw]) {
      const tris = triangulateRing(ring);
      for (let t = 0; t < tris.length; t += 3) expect(normalY(ring, tris, t)).toBeGreaterThan(0);
    }
  });
});
