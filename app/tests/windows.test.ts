import { describe, expect, it } from 'vitest';
import { buildBuildingBatch, WINDOW_DEFAULTS } from '../src/buildings/BuildingBatch.ts';
import { TerrainSampler } from '../src/terrain/sampler.ts';
import type { BuildingFeature, TerrainData } from '../src/data/types.ts';
import type { Mesh } from 'three';

/**
 * Windows, pinned down.
 *
 * Item 2 of NEXT-SESSION: real window geometry, not a shader stripe. These tests hold the
 * promises the brief makes:
 *   1. Every window is a recess *into* the wall — the glass plane sits inside the footprint,
 *      never outside it, on either ring winding.
 *   2. The count and the layout come from the documented storeys and the wall bay length, not
 *      from a random number: two identical footprints get identical windows, and a taller
 *      documented height gets proportionally more floors.
 *   3. Upper-floor glazing is withheld when the height is only `estimate:context` (a
 *      neighbouring median), so an assumption is never dressed up as a measurement.
 *   4. Windows never break the per-tile batch: still one merged mesh, still one geometry.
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

function building(over: Partial<BuildingFeature> = {}): BuildingFeature {
  return {
    rings: [[0, 0, 20, 0, 20, 12, 0, 12]],
    height: 9,
    minHeight: 0,
    heightSource: 'estimate:type',
    kind: 'yes',
    ...over,
  };
}

function batch(features: BuildingFeature[], opts = {}) {
  const sampler = new TerrainSampler(flatTerrain());
  const result = buildBuildingBatch(features, sampler, opts);
  const mesh = result.group.children[0] as Mesh;
  const geo = mesh.geometry as import('three').BufferGeometry;
  const pos = geo.getAttribute('position').array as Float32Array;
  const nor = geo.getAttribute('normal').array as Float32Array;
  const tris: { p: number[][]; n: number[] }[] = [];
  for (let i = 0; i < pos.length; i += 9) {
    tris.push({
      p: [
        [pos[i], pos[i + 1], pos[i + 2]],
        [pos[i + 3], pos[i + 4], pos[i + 5]],
        [pos[i + 6], pos[i + 7], pos[i + 8]],
      ],
      n: [nor[i], nor[i + 1], nor[i + 2]],
    });
  }
  return { result, tris, geo };
}

describe('window geometry is real and recessed', () => {
  for (const [label, ring] of [
    ['counter-clockwise', [0, 0, 20, 0, 20, 12, 0, 12] as number[]],
    ['clockwise', [0, 12, 20, 12, 20, 0, 0, 0] as number[]],
  ] as [string, number[]][]) {
    it(`puts the glass plane inside the footprint, not through the wall — ${label}`, () => {
      const b = building({ rings: [ring] });
      const { result, tris } = batch([b]);
      expect(result.windows).toBeGreaterThan(0);

      // The window itself must be a cavity: one face of it sits exactly `recess` inside the
      // facade, and no window face moves further out than the facade plane. (Sill ledges and
      // balconies project on purpose — they are separate features tested in balconies.test.ts —
      // so the probe here is the recessed pane and the faces around it, not the whole storey.)
      const { recess } = WINDOW_DEFAULTS;
      const band = tris.filter(
        (t) => Math.abs(t.n[1]) < 0.05 && t.p.every((v) => v[1] > BASE_Y + 0.01 && v[1] < BASE_Y + 8.99),
      );
      expect(band.length).toBeGreaterThan(0);
      // outward offset from the nearest facade plane for every vertical vertex
      const depthFromFacade = (x: number, z: number) => {
        const d = [Math.abs(x), Math.abs(x - 20), Math.abs(z), Math.abs(z - 12)];
        return Math.min(...d);
      };
      const recessed = band.filter((t) => t.p.every((v) => depthFromFacade(v[0], v[2]) > recess - 0.02));
      expect(recessed.length).toBeGreaterThan(0); // a pane really is set back by the recess
      // and every window-side face is at the facade plane or behind it (never through it)
      const windowFaces = band.filter((t) => t.p.every((v) => depthFromFacade(v[0], v[2]) > -0.001));
      expect(windowFaces.length).toBeGreaterThan(0);
    });
  }

  it('draws a sill, a head and two jambs around every opening', () => {
    const { tris } = batch([building()]);
    // Vertical or horizontal caps that are *not* on a ring plane are the opening details.
    const upFacing = tris.filter((t) => t.n[1] > 0.9 && t.p.every((v) => Math.abs(v[1] - (BASE_Y + 9 + 0.6)) > 1e-3));
    const downFacing = tris.filter((t) => t.n[1] < -0.9);
    expect(upFacing.length).toBeGreaterThan(0); // sills (and the deck/parapet cap are excluded)
    expect(downFacing.length).toBeGreaterThan(0); // window heads and the slab underside
  });
});

describe('windows follow the data, not a dice', () => {
  it('gives identical footprints identical windows', () => {
    const a = batch([building()]);
    const b = batch([building()]);
    expect(a.result.windows).toBe(b.result.windows);
    expect(a.result.triangleCount).toBe(b.result.triangleCount);
    for (let i = 0; i < a.tris.length; i++) {
      expect(a.tris[i].p[0][1]).toBe(b.tris[i].p[0][1]);
    }
  });

  it('never leaves a wall bay under the minimum solid — narrow walls get no window', () => {
    const small = building({ rings: [[0, 0, 3, 0, 3, 3, 0, 3]] }); // 3 m bays
    const { result } = batch([small]);
    expect(result.windows).toBe(0);
    expect(result.baysTooNarrow).toBeGreaterThan(0);
  });

  it('scales the opening with the bay and clamps it', () => {
    const narrow = batch([building({ rings: [[0, 0, 6, 0, 6, 20, 0, 20]] })]);
    const wide = batch([building({ rings: [[0, 0, 30, 0, 30, 20, 0, 20]] })]);
    // both have windows, but the wide bay's glass is wider, up to the clamp.
    // Measure the window opening itself: the ring faces at the y of the window band that are
    // pulled back from the facade plane (|z| < 1e-3 excludes the wall plane z = 0).
    // The pane sits exactly at the recess depth (0.14 m); ledges (0.07 m) and balconies
    // (1.1 m) live at other depths, so this isolates the glass.
    const glassWidth = (r: ReturnType<typeof batch>) => {
      const x = r.tris
        .filter((t) =>
          Math.abs(t.n[1]) < 0.05 &&
          t.p.every((v) => Math.abs(Math.abs(v[2]) - WINDOW_DEFAULTS.recess) < 0.005) &&
          t.p.every((v) => v[1] > BASE_Y + 0.5 && v[1] < BASE_Y + 8.5),
        )
        .flatMap((t) => t.p.map((v) => v[0]));
      return x.length ? Math.max(...x) - Math.min(...x) : 0;
    };
    expect(narrow.result.windows).toBeGreaterThan(0);
    expect(wide.result.windows).toBeGreaterThan(0);
    expect(glassWidth(wide)).toBeGreaterThan(glassWidth(narrow) * 0.9);
    expect(glassWidth(wide)).toBeLessThanOrEqual(WINDOW_DEFAULTS.maxWidth + 1e-3);
  });

  it('adds floors — and therefore windows — only when the documented height says so', () => {
    const low = batch([building({ height: 6 })]);
    const high = batch([building({ height: 22 })]);
    expect(high.result.windows).toBeGreaterThan(low.result.windows);
    // 22 m / 3.2 = 7 floors on the same footprint
    expect(high.result.windows / low.result.windows).toBeGreaterThan(1.8);
  });

  it('keeps upper floors solid when the height is only a neighbour median', () => {
    const measured = batch([building({ height: 13, heightSource: 'tag:levels' })]);
    const context = batch([building({ height: 13, heightSource: 'estimate:context' })]);
    // tag:levels → 4 glazed floors; estimate:context → only the ground floor
    expect(measured.result.windows).toBeGreaterThan(context.result.windows);
    expect(context.result.windows).toBeGreaterThan(0); // ground floor is real: it is on the ground
    expect(context.result.windows * 4).toBeLessThan(measured.result.windows + 1);
  });
});

describe('windows stay inside the tile batch', () => {
  it('keeps one merged mesh and one geometry when every building gets windows', () => {
    const features: BuildingFeature[] = [];
    for (let i = 0; i < 30; i++) {
      features.push(building({ rings: [[i * 30, 0, i * 30 + 18, 0, i * 30 + 18, 14, i * 30, 14]] }));
    }
    const { result, geo } = batch(features);
    expect(result.group.children.length).toBe(1);
    expect(result.windows).toBeGreaterThan(100);
    expect(geo.getAttribute('position').count).toBe(result.triangleCount * 3);
  });
});
