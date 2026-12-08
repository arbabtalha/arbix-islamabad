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

  constructor(sampler: TerrainSampler, rings = 4, step = 420) {
    const playCols = sampler.data.cols;
    const playRows = sampler.data.rows;

    const buildGrid = (): THREE.BufferGeometry => {
      const data = sampler.data;
      const playMinX = data.originX;
      const playMinZ = data.originZ;
      const playMaxX = data.originX + (playCols - 1) * data.cell;
      const playMaxZ = data.originZ + (playRows - 1) * data.cell;

      // One flat ring of quads per side, each subdivided into `step`-metre cells.
      const positions: number[] = [];
      const indices: number[] = [];
      const colors: number[] = [];
      const c = new THREE.Color();
      let vi = 0;

      const pushQuadStrip = (
        ax: number, az: number, bx: number, bz: number,
        dirX: number, dirZ: number, length: number,
      ) => {
        const steps = Math.max(1, Math.round(Math.hypot(bx - ax, bz - az) / step));
        for (let r = 0; r < rings; r++) {
          const d0 = (length / rings) * r;
          const d1 = (length / rings) * (r + 1);
          for (let s = 0; s < steps; s++) {
            const t0 = s / steps;
            const t1 = (s + 1) / steps;
            const x0 = ax + (bx - ax) * t0;
            const z0 = az + (bz - az) * t0;
            const x1 = ax + (bx - ax) * t1;
            const z1 = az + (bz - az) * t1;
            const p = [
              [x0 + dirX * d0, z0 + dirZ * d0],
              [x1 + dirX * d0, z1 + dirZ * d0],
              [x1 + dirX * d1, z1 + dirZ * d1],
              [x0 + dirX * d1, z0 + dirZ * d1],
            ];
            for (const [px, pz] of p) {
              const y = sampler.heightAt(px, pz);
              positions.push(px, y, pz);
              const fade = THREE.MathUtils.clamp(d0 / length, 0, 1);
              c.set('#7d7a63').lerp(new THREE.Color('#c3c1b0'), fade * 0.55);
              c.lerp(new THREE.Color('#6e7a52'), 0.35);
              colors.push(c.r, c.g, c.b);
            }
            indices.push(vi, vi + 1, vi + 2, vi, vi + 2, vi + 3);
            vi += 4;
          }
        }
      };

      const w = playMaxX - playMinX;
      const d = playMaxZ - playMinZ;
      const L = 7000;
      // north, south, west, east strips
      pushQuadStrip(playMinX, playMinZ, playMaxX, playMinZ, 0, -1, L);
      pushQuadStrip(playMinX, playMaxZ, playMaxX, playMaxZ, 0, 1, L);
      pushQuadStrip(playMinX, playMinZ, playMinX, playMaxZ, -1, 0, L);
      pushQuadStrip(playMaxX, playMinZ, playMaxX, playMaxZ, 1, 0, L);
      // corners
      pushQuadStrip(playMinX, playMinZ, playMinX, playMinZ, -1, -1, L);
      pushQuadStrip(playMaxX, playMinZ, playMaxX, playMinZ, 1, -1, L);
      pushQuadStrip(playMinX, playMaxZ, playMinX, playMaxZ, -1, 1, L);
      pushQuadStrip(playMaxX, playMaxZ, playMaxX, playMaxZ, 1, 1, L);
      void w;
      void d;

      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
      geo.setIndex(indices);
      geo.computeVertexNormals();
      geo.computeBoundingSphere();
      return geo;
    };

    this.material = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 1,
      metalness: 0,
      fog: true,
    });
    this.mesh = new THREE.Mesh(buildGrid(), this.material);
    this.mesh.name = 'horizon';
    this.mesh.receiveShadow = false;
    this.mesh.matrixAutoUpdate = false;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.material.dispose();
  }
}
