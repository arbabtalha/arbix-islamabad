import * as THREE from 'three';
import type { TerrainSampler } from './sampler.ts';

/**
 * The shell beyond the play window.
 *
 * The play area is a ~9 × 8 km window; without this the world would end in a cliff.
 * The shell is built from the same elevation dataset at a coarser step, tinted toward the
 * atmosphere with distance so the boundary reads as haze rather than as an edge.
 */
export class Horizon {
  readonly mesh: THREE.Mesh;
  private readonly material: THREE.MeshStandardMaterial;

  /**
   * @param context sampler over the coarse shell grid (covers the play window and beyond)
   * @param play    sampler over the detailed play grid (defines the hole)
   */
  constructor(context: TerrainSampler, play: TerrainSampler) {
    const d = context.data;
    const step = Math.max(2, Math.round(160 / d.cell));
    const cols = Math.floor((d.cols - 1) / step) + 1;
    const rows = Math.floor((d.rows - 1) / step) + 1;

    const pb = play.data;
    const playMinX = pb.originX;
    const playMinZ = pb.originZ;
    const playMaxX = pb.originX + (pb.cols - 1) * pb.cell;
    const playMaxZ = pb.originZ + (pb.rows - 1) * pb.cell;

    const positions: number[] = [];
    const colors: number[] = [];
    const indices: number[] = [];
    const index = new Map<string, number>();
    const c = new THREE.Color();

    const vertex = (i: number, j: number): number => {
      const key = `${i}:${j}`;
      const hit = index.get(key);
      if (hit !== undefined) return hit;
      const x = d.originX + i * step * d.cell;
      const z = d.originZ + j * step * d.cell;
      const y = context.heightAt(x, z);
      positions.push(x, y, z);
      // Tint by height and slope: forested slope above, plain below, and a haze lift outward.
      const relief = Math.max(1, d.maxHeight - d.minHeight);
      const t = (y - d.minHeight) / relief;
      c.set('#8a8670').lerp(new THREE.Color('#4f6040'), THREE.MathUtils.smoothstep(t, 0.15, 0.65));
      c.lerp(new THREE.Color('#9a9484'), THREE.MathUtils.smoothstep(t, 0.72, 0.95) * 0.35);
      const dx = Math.max(0, playMinX - x, x - playMaxX);
      const dz = Math.max(0, playMinZ - z, z - playMaxZ);
      const away = Math.min(1, Math.hypot(dx, dz) / 6000);
      c.lerp(new THREE.Color('#bdb8a6'), away * 0.35);
      colors.push(c.r, c.g, c.b);
      index.set(key, positions.length / 3 - 1);
      return positions.length / 3 - 1;
    };

    for (let j = 0; j < rows - 1; j++) {
      for (let i = 0; i < cols - 1; i++) {
        const x0 = d.originX + i * step * d.cell;
        const x1 = d.originX + (i + 1) * step * d.cell;
        const z0 = d.originZ + j * step * d.cell;
        const z1 = d.originZ + (j + 1) * step * d.cell;
        // Skip any quad fully inside the play window: the detailed mesh owns that area.
        const inside = x0 >= playMinX - 1 && x1 <= playMaxX + 1 && z0 >= playMinZ - 1 && z1 <= playMaxZ + 1;
        if (inside) continue;
        const a = vertex(i, j);
        const b = vertex(i + 1, j);
        const cc = vertex(i + 1, j + 1);
        const dd = vertex(i, j + 1);
        indices.push(a, dd, cc, a, cc, b);
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    geo.setIndex(indices);
    geo.computeVertexNormals();
    geo.computeBoundingSphere();

    this.material = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 1,
      metalness: 0,
      fog: true,
    });
    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.name = 'horizon';
    this.mesh.receiveShadow = false;
    this.mesh.matrixAutoUpdate = false;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.material.dispose();
  }
}
