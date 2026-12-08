import * as THREE from 'three';
import type { TerrainSampler } from './sampler.ts';

/**
 * Terrain surface from the pipeline's elevation grid.
 *
 * Two things matter for the look and both are honest:
 *  1. The mesh is the real elevation grid — no vertical exaggeration.
 *  2. The material mixes a ground albedo with slope- and height-driven tints so the
 *     Margalla slopes read as scrub and rock and the plain reads as city ground,
 *     without a texture atlas that would have to be invented.
 */

export const GROUND_COLORS = {
  plain: new THREE.Color('#8b8770'),
  city: new THREE.Color('#9a9584'),
  scrub: new THREE.Color('#6f7550'),
  forest: new THREE.Color('#4a5b39'),
  rock: new THREE.Color('#8a816f'),
  sand: new THREE.Color('#b6a88c'),
};

export class TerrainMesh {
  readonly mesh: THREE.Mesh;
  readonly sampler: TerrainSampler;

  constructor(sampler: TerrainSampler, opts: { segments?: number; skirt?: number } = {}) {
    this.sampler = sampler;
    const data = sampler.data;
    const segmentsX = opts.segments ?? data.cols - 1;
    const segmentsZ = opts.segments ?? data.rows - 1;

    const width = (data.cols - 1) * data.cell;
    const depth = (data.rows - 1) * data.cell;

    const geo = new THREE.PlaneGeometry(width, depth, segmentsX, segmentsZ);
    geo.rotateX(-Math.PI / 2);

    const pos = geo.attributes.position as THREE.BufferAttribute;
    const colors = new Float32Array(pos.count * 3);
    const c = new THREE.Color();

    for (let idx = 0; idx < pos.count; idx++) {
      const x = pos.getX(idx) + data.originX + width / 2;
      const z = pos.getZ(idx) + data.originZ + depth / 2;
      const y = sampler.heightAt(x, z);
      pos.setY(idx, y);

      const slope = sampler.slopeDegrees(x, z);
      const above = y - sampler.minHeight;
      const relief = Math.max(1, sampler.maxHeight - sampler.minHeight);

      // Height drives land cover first: low ground is built-up, high ground is scrub and rock.
      const altitude = above / relief;
      c.copy(GROUND_COLORS.plain).lerp(GROUND_COLORS.city, 1 - Math.min(1, altitude * 2.4));
      c.lerp(GROUND_COLORS.scrub, THREE.MathUtils.smoothstep(altitude, 0.18, 0.46));
      c.lerp(GROUND_COLORS.forest, THREE.MathUtils.smoothstep(altitude, 0.34, 0.62) * 0.85);
      c.lerp(GROUND_COLORS.rock, THREE.MathUtils.smoothstep(slope, 26, 52));
      c.lerp(GROUND_COLORS.sand, THREE.MathUtils.smoothstep(slope, 58, 76) * 0.5);

      // Two-scale tonal break-up, deterministic from position: broad patches, then a fine
      // grain roughly the size of a car, which keeps the ground from washing out up close.
      const broad = hash2(x * 0.012, z * 0.012) * 0.16 - 0.08;
      const grain = (hash2(x * 0.42, z * 0.42) - 0.5) * 0.055;
      const n = broad + grain;
      colors[idx * 3] = THREE.MathUtils.clamp(c.r + n, 0, 1);
      colors[idx * 3 + 1] = THREE.MathUtils.clamp(c.g + n, 0, 1);
      colors[idx * 3 + 2] = THREE.MathUtils.clamp(c.b + n * 0.8, 0, 1);
    }

    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geo.computeVertexNormals();
    geo.computeBoundingSphere();

    const mat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.97,
      metalness: 0,
      dithering: true,
    });

    // Per-vertex colour alone leaves the ground looking like flat felt at walking distance,
    // because a 22 m grid carries almost no variation across a few metres. This adds a
    // position-hashed grain and a mild slope-driven darkening in the fragment shader: no
    // texture, no invented features, just enough surface response to read as ground.
    mat.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vWorldPos;')
        .replace(
          '#include <worldpos_vertex>',
          '#include <worldpos_vertex>\nvWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;',
        );
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
           varying vec3 vWorldPos;
           float groundHash(vec2 p) {
             p = fract(p * vec2(127.31, 311.7));
             p += dot(p, p + 34.23);
             return fract(p.x * p.y);
           }`,
        )
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
           // three scales of grain, in metres: pebbles, patches, drifts
           float g1 = groundHash(floor(vWorldPos.xz * 1.7));
           float g2 = groundHash(floor(vWorldPos.xz * 0.21) + 17.3);
           float g3 = groundHash(floor(vWorldPos.xz * 0.034) + 41.9);
           float grain = (g1 - 0.5) * 0.055 + (g2 - 0.5) * 0.085 + (g3 - 0.5) * 0.070;
           diffuseColor.rgb *= 1.0 + grain;`,
        );
    };

    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.position.set(data.originX + width / 2, 0, data.originZ + depth / 2);
    this.mesh.receiveShadow = true;
    this.mesh.castShadow = false;
    this.mesh.name = 'terrain';
    this.mesh.matrixAutoUpdate = false;
    this.mesh.updateMatrix();
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    (this.mesh.material as THREE.Material).dispose();
  }
}

/** Deterministic 2D value noise in [0,1), no dependency, stable across runs. */
export function hash2(x: number, y: number): number {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

export class SeededRandom {
  private state: number;
  constructor(seed: number) {
    this.state = seed >>> 0 || 1;
  }
  next(): number {
    // xorshift32
    let x = this.state;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.state = x >>> 0;
    return this.state / 4294967296;
  }
  range(min: number, max: number): number {
    return min + (max - min) * this.next();
  }
}
