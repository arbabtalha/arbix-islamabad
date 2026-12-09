import { describe, expect, it } from 'vitest';
import { buildBuildingBatch, insetRing, roofFormFor, ROOF_DEFAULTS } from '../src/buildings/BuildingBatch.ts';
import { TerrainSampler } from '../src/terrain/sampler.ts';
import type { BuildingFeature, TerrainData } from '../src/data/types.ts';

/**
 * Roofs, pinned down.
 *
 * Item 1 of NEXT-SESSION: parapet, slab lip and shallow pitch, built from the footprint
 * alone. These tests hold three promises:
 *   1. The roofline never rises above the documented height plus the documented roof budget
 *      (parapet 0.6 m or pitch 0.9 m) — the renderer must not invent storeys.
 *   2. The pitched cap appears only where the data permits it, and says so in `heightSource`.
 *   3. Every roof triangle faces the way it is meant to, on either ring winding, because a
 *      mis-wound roof is invisible or black and that failure shipped once already.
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

function squareBuilding(over: Partial<BuildingFeature> = {}): BuildingFeature {
  // 16 m × 14 m = 224 m², four corners, untagged height → the one profile that may pitch.
  return {
    rings: [[0, 0, 16, 0, 16, 14, 0, 14]],
    height: 9,
    minHeight: 0,
    heightSource: 'estimate:type',
    kind: 'house',
    ...over,
  };
}

interface Tri {
  a: [number, number, number];
  b: [number, number, number];
  c: [number, number, number];
  n: [number, number, number];
  cy: number;
}

function trianglesOf(features: BuildingFeature[]): { tris: Tri[]; result: ReturnType<typeof buildBuildingBatch> } {
  const sampler = new TerrainSampler(flatTerrain());
  const result = buildBuildingBatch(features, sampler);
  const geo = (result.group.children[0] as import('three').Mesh).geometry as import('three').BufferGeometry;
  const pos = geo.getAttribute('position').array as Float32Array;
  const nor = geo.getAttribute('normal').array as Float32Array;
  const tris: Tri[] = [];
  for (let v = 0; v < pos.length; v += 9) {
    tris.push({
      a: [pos[v], pos[v + 1], pos[v + 2]],
      b: [pos[v + 3], pos[v + 4], pos[v + 5]],
      c: [pos[v + 6], pos[v + 7], pos[v + 8]],
      n: [nor[v], nor[v + 1], nor[v + 2]],
      cy: (pos[v + 1] + pos[v + 4] + pos[v + 7]) / 3,
    });
  }
  return { tris, result };
}

/** baseY in the builder is sampler - 1.2; on this flat grid that is 498.8. */
const BASE_Y = 498.8;

describe('roof form choice is data-driven', () => {
  it('gives the pitched cap only to an untagged four-corner domestic footprint of ordinary size', () => {
    expect(roofFormFor(squareBuilding())).toBe('pitched');
    // mapped height: the extrusion is no longer a flat-by-assumption guess
    expect(roofFormFor(squareBuilding({ heightSource: 'tag:levels' }))).toBe('flat');
    // generic OSM building: the tag does not claim a pitched roof, so neither do we
    expect(roofFormFor(squareBuilding({ kind: 'yes' }))).toBe('flat');
    // a mansion-sized footprint is not the housing stock the shallow pitch is for
    expect(roofFormFor(squareBuilding({ rings: [[0, 0, 40, 0, 40, 30, 0, 30]] }))).toBe('flat');
    // six corners and up: the cone apex would be an invention, so flat
    expect(roofFormFor(squareBuilding({ rings: [[0, 0, 14, 0, 16, 6, 14, 12, 2, 14, 0, 10]] }))).toBe('flat');
  });

  it('honours a roof:shape supplied by the pipeline', () => {
    const carrier = squareBuilding() as BuildingFeature & { roofShape?: string };
    carrier.roofShape = 'flat';
    expect(roofFormFor(carrier)).toBe('flat');
  });
});

describe('insetRing', () => {
  it('moves every edge in by exactly the asked distance', () => {
    const ring = [0, 0, 20, 0, 20, 10, 0, 10]; // 20 × 10
    const inner = insetRing(ring, 0.5);
    expect(inner).not.toBeNull();
    const xs = inner!.filter((_, k) => k % 2 === 0);
    const zs = inner!.filter((_, k) => k % 2 === 1);
    expect(Math.min(...xs)).toBeCloseTo(0.5, 6);
    expect(Math.max(...xs)).toBeCloseTo(19.5, 6);
    expect(Math.min(...zs)).toBeCloseTo(0.5, 6);
    expect(Math.max(...zs)).toBeCloseTo(9.5, 6);
  });

  it('refuses rings that are too small for the inset instead of inverting them', () => {
    expect(insetRing([0, 0, 0.4, 0, 0.4, 0.4, 0, 0.4], 0.5)).toBeNull();
  });
});

describe('roofs never invent height', () => {
  it('keeps every vertex of a flat roof between the documented top and top + parapet', () => {
    const { tris } = trianglesOf([squareBuilding({ kind: 'yes', rings: [[0, 0, 20, 0, 20, 8, 8, 8, 8, 18, 0, 18]] })]);
    const top = BASE_Y + 9;
    let maxY = -Infinity;
    let minY = Infinity;
    for (const t of tris) {
      for (const v of [t.a, t.b, t.c]) { maxY = Math.max(maxY, v[1]); minY = Math.min(minY, v[1]); }
    }
    expect(minY).toBeCloseTo(498.8 - 0.5, 4); // bottomY = baseY - minHeight floor
    // parapet is the only thing above the documented top, and it is 0.6 m
    // Float32 position buffer: compare at 1e-4 m, a tenth of a millimetre
    expect(maxY).toBeCloseTo(top + ROOF_DEFAULTS.parapetHeight, 4);
  });

  it('caps the pitched apex at the documented height plus the documented pitch rise', () => {
    const roof = { ...ROOF_DEFAULTS, pitchRise: 0.9 };
    const { tris } = trianglesOf([squareBuilding()]);
    const top = BASE_Y + 9;
    const apexY = Math.max(...tris.map((t) => Math.max(t.a[1], t.b[1], t.c[1])));
    expect(apexY).toBeCloseTo(top + roof.pitchRise, 4);
    expect(apexY).toBeLessThan(top + 1.0); // a shallow pitch, not a manufactured storey
  });

  it('gives the same footprint the same roof every time (no randomness)', () => {
    const a = trianglesOf([squareBuilding()]).tris;
    const b = trianglesOf([squareBuilding()]).tris;
    expect(a.length).toBe(b.length);
    for (let i = 0; i < a.length; i++) {
      expect(a[i].a).toEqual(b[i].a);
      expect(a[i].b).toEqual(b[i].b);
      expect(a[i].c).toEqual(b[i].c);
    }
  });
});

describe('roof surfaces face the right way', () => {
  const windings: [string, number[]][] = [
    ['counter-clockwise (x, z)', [0, 0, 20, 0, 20, 12, 0, 12]],
    ['clockwise (x, z)', [0, 12, 20, 12, 20, 0, 0, 0]],
  ];

  for (const [label, ring] of windings) {
    it(`up-facing roof tris really face up, and outer walls face away — ${label}`, () => {
      const { tris } = trianglesOf([squareBuilding({ rings: [ring], kind: 'yes' })]);
      expect(tris.length).toBeGreaterThan(0);
      for (const t of tris) {
        // normal attribute must agree with the winding: recompute from the positions
        const ux = t.b[0] - t.a[0], uy = t.b[1] - t.a[1], uz = t.b[2] - t.a[2];
        const vx = t.c[0] - t.a[0], vy = t.c[1] - t.a[1], vz = t.c[2] - t.a[2];
        const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        const len = Math.hypot(nx, ny, nz);
        expect(len).toBeGreaterThan(1e-6);
        expect(nx / len).toBeCloseTo(t.n[0], 4);
        expect(ny / len).toBeCloseTo(t.n[1], 4);
        expect(nz / len).toBeCloseTo(t.n[2], 4);

        // anything at roof height with a vertical normal must face up, never down
        if (t.cy > BASE_Y + 8.99 && Math.abs(t.n[1]) > 0.9) {
          expect(t.n[1]).toBeGreaterThan(0);
        }
      }

      // Every vertical surface on the footprint ring must face along that edge's outward
      // normal (the window jambs and glass sit on the same plane and are the only faces a
      // centre-ray test would wrongly flag, so the plane itself is checked).
      const walls = tris.filter((t) => Math.abs(t.n[1]) < 0.1 && t.cy < BASE_Y + 8);
      expect(walls.length).toBeGreaterThan(8);
      const n = ring.length / 2;
      // signed area, to apply the same winding correction the builder does
      let signedArea = 0;
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        signedArea += ring[i * 2] * ring[j * 2 + 1] - ring[j * 2] * ring[i * 2 + 1];
      }
      const ringCw = signedArea < 0;
      const edges: { mx: number; mz: number; nx: number; nz: number }[] = [];
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        const ex = ring[j * 2] - ring[i * 2];
        const ez = ring[j * 2 + 1] - ring[i * 2 + 1];
        const l = Math.hypot(ex, ez);
        edges.push({
          mx: (ring[i * 2] + ring[j * 2]) / 2,
          mz: (ring[i * 2 + 1] + ring[j * 2 + 1]) / 2,
          nx: ringCw ? -ez / l : ez / l,
          nz: ringCw ? ex / l : -ex / l,
        });
      }
      let areaOut = 0;
      let areaIn = 0;
      for (const t of walls) {
        const px = (t.a[0] + t.b[0] + t.c[0]) / 3;
        const pz = (t.a[2] + t.b[2] + t.c[2]) / 3;
        // the ring edge whose line this face lies on
        let best = edges[0], bestD = Infinity;
        for (const e of edges) {
          const d = Math.abs((px - e.mx) * e.nx + (pz - e.mz) * e.nz);
          if (d < bestD) { bestD = d; best = e; }
        }
        expect(bestD).toBeLessThan(0.5); // it is a ring face, not something floating
        const ux = t.b[0] - t.a[0], uy = t.b[1] - t.a[1], uz = t.b[2] - t.a[2];
        const vx = t.c[0] - t.a[0], vy = t.c[1] - t.a[1], vz = t.c[2] - t.a[2];
        const area = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
        const dot = t.n[0] * best.nx + t.n[2] * best.nz;
        if (dot > 0.05) areaOut += area;
        else if (dot < -0.05) areaIn += area;
      }
      // Solid facade must dominate. The only inward-facing faces allowed are the window
      // jambs and glass (a few square centimetres each); a mis-wound wall would be a whole
      // facade and would blow this ratio up.
      expect(areaOut).toBeGreaterThan(4 * areaIn);
    });
  }
});

describe('the roof never breaks the tile batch', () => {
  it('stays one merged mesh, and reports what the triangle cap dropped', () => {
    const features: BuildingFeature[] = [];
    for (let i = 0; i < 40; i++) {
      features.push(squareBuilding({ rings: [[i * 30, 0, i * 30 + 20, 0, i * 30 + 20, 14, i * 30, 14]] }));
    }
    const sampler = new TerrainSampler(flatTerrain());
    const full = buildBuildingBatch(features, sampler);
    expect(full.group.children.length).toBe(1);
    expect(full.flatRoofs + full.pitchedRoofs).toBe(40);
    expect(full.droppedBuildings).toBe(0);

    const capped = buildBuildingBatch(features, sampler, { maxTriangles: 500 });
    expect(capped.triangleCount).toBe(500);
    expect(capped.droppedTriangles).toBeGreaterThan(0);
    expect(capped.droppedBuildings).toBeGreaterThan(0);
    expect(capped.flatRoofs + capped.pitchedRoofs).toBe(capped.droppedBuildings === 0 ? 40 : 40 - capped.droppedBuildings);
  });
});
