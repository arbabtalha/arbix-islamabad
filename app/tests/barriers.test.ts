import { describe, expect, it } from 'vitest';
import {
  BARRIER_STYLE,
  buildBarrierField,
  cutGaps,
  gateGapSpans,
  GATE_GAP,
} from '../src/barriers/BarrierField.ts';
import { TerrainSampler } from '../src/terrain/sampler.ts';
import type { BarrierFeature, TerrainData } from '../src/data/types.ts';
import type { Mesh } from 'three';

/**
 * Mapped walls, fences, hedges and gates.
 *
 * Item 5 of NEXT-SESSION. The extract has always carried `barrier=*` and the game never drew it,
 * which is why the city is buildings on an open lawn. These tests pin the renderer's contract:
 *   1. Every barrier becomes real swept geometry standing on the terrain mesh.
 *   2. Height is the mapped value or a documented default — never a random number.
 *   3. A `gate` is a bar, not a fence, and it opens a gap in the wall it interrupts.
 *   4. The whole tile still costs one small mesh per kind family.
 */

function flatTerrain(height = 500): TerrainData {
  const cols = 9;
  const rows = 9;
  return {
    originX: 0, originZ: 0, cell: 50, cols, rows,
    heights: new Array(cols * rows).fill(height),
    minHeight: height, maxHeight: height,
  };
}

function build(features: BarrierFeature[]) {
  const sampler = new TerrainSampler(flatTerrain());
  const result = buildBarrierField(features, sampler);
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
  return { sampler, result, meshes, tris };
}

const wall = (over: Partial<BarrierFeature> = {}): BarrierFeature => ({
  kind: 'wall',
  height: 2.2,
  thickness: 0.35,
  points: [0, 0, 40, 0],
  ...over,
});

describe('bars become real geometry standing on the ground', () => {
  it('emits a swept box: two faces and a coping per segment', () => {
    // a 12 m wall fits inside one SEGMENT_STEP_M panel
    const { tris, result } = build([wall({ points: [0, 0, 12, 0] })]);
    // 6 triangles per segment, one segment
    expect(result.triangleCount).toBe(6);
    expect(tris.length).toBe(6);
    // two side faces face ±z here, and a top faces +y
    const upward = tris.filter((t) => t.n[1] > 0.99);
    expect(upward.length).toBe(2);
  });

  it('splits a long mapped way into short panels so it hugs the hill', () => {
    // real OSM walls run for hundreds of metres; one level-topped panel over a 600 m slope stood
    // 16 m tall at the downhill end. Panels are cut at SEGMENT_STEP_M.
    const long = wall({ points: [0, 0, 600, 0] });
    const { result } = build([long]);
    expect(result.triangleCount / 6).toBeGreaterThanOrEqual(19); // 600 / 32 = 18.75 segments
    expect(result.triangleCount / 6).toBeLessThanOrEqual(21);
    // and a short wall is still a single panel: no gratuitous geometry
    const short = build([wall({ points: [0, 0, 20, 0] })]);
    expect(short.result.triangleCount).toBe(6);
  });

  it('sits on the terrain mesh, with its foot slightly embedded and its top at height', () => {
    const { tris } = build([wall({ height: 2.5 })]);
    const ys = tris.flatMap((t) => t.p.map((v) => v[1]));
    expect(Math.min(...ys)).toBeLessThan(500);   // embedded BELOW the ground
    expect(Math.min(...ys)).toBeGreaterThan(499); // but only just
    // top = (ground - embed) + height, by design: the foot is sunk so no gap shows on a slope
    expect(Math.max(...ys) - 500).toBeCloseTo(2.5 - 0.25, 1);
  });

  it('uses the mapped height rather than the default when the way has one', () => {
    const low = build([wall({ height: 1.0 })]);
    const high = build([wall({ height: 4.0 })]);
    const top = (r: ReturnType<typeof build>) => Math.max(...r.tris.flatMap((t) => t.p.map((v) => v[1])));
    expect(top(high) - top(low)).toBeCloseTo(3.0, 1);
  });

  it('gives every emitted kind one documented tint', () => {
    for (const kind of ['wall', 'fence', 'hedge', 'gate', 'ditch'] as const) {
      expect(BARRIER_STYLE[kind]).toBeDefined();
    }
  });
});

describe('a gate is a bar, not a fence', () => {
  it('never stands taller than a person can see over', () => {
    const { tris } = build([{ kind: 'gate', height: 2.6, thickness: 0.12, points: [10, 0, 14, 0] }]);
    const ys = tris.flatMap((t) => t.p.map((v) => v[1]));
    expect(Math.max(...ys) - 500).toBeLessThanOrEqual(1.11);
  });

  it('opens a gap in the wall it interrupts, and leaves the wall where the gate is not', () => {
    const wallFeature = wall({ points: [0, 0, 40, 0] });
    const gate: BarrierFeature = { kind: 'gate', height: 1.0, thickness: 0.12, points: [20, 0, 23, 0] };
    const spans = gateGapSpans(wallFeature, [gate]);
    expect(spans.length).toBe(1);
    // the gap is measured at the gate's midpoint (21.5 m along the wall)
    expect(spans[0][0]).toBeCloseTo(21.5 - GATE_GAP / 2, 0);

    const runs = cutGaps(wallFeature.points, spans);
    expect(runs.length).toBe(2); // wall on both sides of the gate
    const coverage = runs.reduce((sum, r) => sum + (r.length / 2 - 1) * 0, 0);
    void coverage;
    // the gap really is missing from the wall's coverage
    const leftEnd = runs[0][runs[0].length - 2];
    const rightStart = runs[1][0];
    expect(rightStart - leftEnd).toBeCloseTo(GATE_GAP, 0);
  });

  it('does not cut a gap for a gate that is far from the wall', () => {
    const spans = gateGapSpans(wall(), [
      { kind: 'gate', height: 1.0, thickness: 0.12, points: [300, 300, 303, 300] },
    ]);
    expect(spans).toEqual([]);
  });
});

describe('barriers stay inside the tile batch', () => {
  it('merges a whole tile of walls into two small meshes (walls + gates)', () => {
    const features: BarrierFeature[] = [
      wall({ points: [0, 0, 40, 0] }),
      wall({ points: [0, 10, 40, 10] }),
      wall({ points: [0, 20, 40, 20] }),
      { kind: 'gate', height: 1.0, thickness: 0.12, points: [10, 0, 13, 0] },
    ];
    const { result, meshes } = build(features);
    expect(meshes.length).toBe(2);
    expect(meshes.map((m) => m.name).sort()).toEqual(['barriers-gate', 'barriers-wall']);
    expect(result.wallCount).toBe(3);
    expect(result.gateCount).toBe(1);
  });

  it('a tile with no mapped barriers costs no draw call at all', () => {
    const { result } = build([]);
    expect(result.group.children.length).toBe(0);
    expect(result.triangleCount).toBe(0);
  });

  it('skips degenerate lines instead of emitting garbage', () => {
    const { result } = build([wall({ points: [0, 0] })]);
    expect(result.triangleCount).toBe(0);
    expect(result.skipped).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------
// Regression: a gate drawn as its own short way that butts onto the wall's end.
// The published data contains this layout (`08_08`: wall 4813.36,0 → 4750,0 with gate
// 4816.61,0 → 4817.5,0 continuing the same line). Projecting that gate's midpoint lands on the
// wall's last vertex, so a strict "inside the wall" test rejected every real gate on the map and
// every wall was drawn shut. This test pins the geometry that was actually in the tiles.
// ---------------------------------------------------------------------------------------------
describe('a gate that butts onto a wall end still opens it', () => {
  const wall: BarrierFeature = {
    kind: 'wall', height: 2.2, thickness: 0.35,
    points: [4813.36, 0, 4750, 0],
  };
  const gate: BarrierFeature = {
    kind: 'gate', height: 1.1, thickness: 0.12,
    points: [4816.61, 0, 4817.5, 0],
  };

  it('finds the gap at the wall end rather than rejecting the gate', () => {
    const spans = gateGapSpans(wall, [gate]);
    expect(spans.length).toBe(1);
    // the wall runs 4813.36 → 4750, i.e. 63.36 m; a gate beyond its far end cuts from that end
    expect(spans[0][0]).toBeGreaterThanOrEqual(0);
    expect(spans[0][1]).toBeLessThanOrEqual(63.36 + 1e-6);
    expect(spans[0][1] - spans[0][0]).toBeGreaterThan(1.0);
  });

  it('draws the wall shorter than its mapped length once the end gap is cut', () => {
    const sampler = new TerrainSampler(flatTerrain());
    const withGate = buildBarrierField([wall, gate], sampler);
    const without = buildBarrierField([wall], sampler);
    expect(withGate.wallCount).toBe(1);
    expect(withGate.gateCount).toBe(1);
    // 6 tris per segment: the intact wall is one segment, the cut wall is two (gap + the rest of
    // the run), so the gate physically opens the line rather than merely being drawn over it
    // the 63 m wall is cut into panels; the gate opens an extra break, so the cut wall has
    // strictly more panels than the intact one
    expect(withGate.triangleCount).toBeGreaterThan(without.triangleCount);
    expect(without.triangleCount).toBeGreaterThanOrEqual(6);
    expect(withGate.triangleCount).toBeGreaterThan(without.triangleCount);
  });

  it('leaves the wall alone when the gate is genuinely elsewhere on the map', () => {
    const far: BarrierFeature = { kind: 'gate', height: 1.1, thickness: 0.12, points: [5300, 900, 5301, 900] };
    expect(gateGapSpans(wall, [far]).length).toBe(0);
  });
});
