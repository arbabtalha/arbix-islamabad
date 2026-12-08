import * as THREE from 'three';
import type { WaterFeature } from '../data/types.ts';
import { triangulateRing } from '../buildings/BuildingBatch.ts';

/**
 * Water bodies from mapped shorelines (Rawal Lake, streams, ponds).
 *
 * The surface sits at the body's stored level, which the pipeline derives from the DEM at
 * the shoreline, so a lake does not cut through a hill or float above a valley. Shallow
 * ripples come from a normal perturbation in the shader rather than a texture that would
 * have to be invented.
 */

export const WATER_COLORS = {
  deep: new THREE.Color('#24424a'),
  shallow: new THREE.Color('#4f7477'),
  sky: new THREE.Color('#9db3bd'),
};

export interface WaterLayer {
  group: THREE.Group;
  tick: (t: number) => void;
}

export function buildWater(
  features: WaterFeature[],
  opts: { quality: 'low' | 'medium' | 'high' },
): WaterLayer {
  const group = new THREE.Group();
  group.name = 'water';
  if (!features.length) return { group, tick: () => undefined };

  const positions: number[] = [];
  const normals: number[] = [];
  const colors: number[] = [];

  for (const f of features) {
    const ring = f.rings[0];
    if (!ring || ring.length < 6) continue;
    const tris = triangulateRing(ring);
    for (let t = 0; t < tris.length; t += 3) {
      const idx = [tris[t], tris[t + 1], tris[t + 2]];
      for (const i of idx) {
        positions.push(ring[i * 2], f.level, ring[i * 2 + 1]);
        normals.push(0, 1, 0);
        const c = WATER_COLORS.deep.clone().lerp(WATER_COLORS.shallow, 0.35);
        colors.push(c.r, c.g, c.b);
      }
    }
  }

  if (!positions.length) return { group, tick: () => undefined };

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geo.computeBoundingSphere();

  const mat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.12,
    metalness: 0.35,
    transparent: true,
    opacity: 0.94,
    envMapIntensity: 1,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -3,
  });
  // A slow, world-space normal wobble: the shoreline stays exact, only the shading moves.
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = { value: 0 };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vWorldPos;')
      .replace(
        '#include <worldpos_vertex>',
        '#include <worldpos_vertex>\nvWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;',
      );
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vWorldPos;\nuniform float uTime;')
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
         float r1 = sin(vWorldPos.x * 0.32 + uTime * 0.9) * cos(vWorldPos.z * 0.27 - uTime * 0.7);
         float r2 = sin(vWorldPos.x * 0.09 - uTime * 0.35) * cos(vWorldPos.z * 0.11 + uTime * 0.4);
         normal = normalize(normal + vec3(r1 * 0.055, 0.0, r2 * 0.055));`,
      );
    mat.userData.shader = shader;
  };
  mat.userData.tick = (t: number) => {
    const sh = mat.userData.shader as { uniforms: { uTime: { value: number } } } | undefined;
    if (sh) sh.uniforms.uTime.value = t;
  };

  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  mesh.name = 'water-surface';
  group.add(mesh);

  if (opts.quality !== 'low') {
    // A second, slightly larger, very transparent sheet reads as a shoreline sheen.
    const sheen = new THREE.Mesh(geo.clone(), new THREE.MeshBasicMaterial({
      color: WATER_COLORS.sky,
      transparent: true,
      opacity: 0.06,
      depthWrite: false,
    }));
    sheen.position.y = 0.09;
    sheen.name = 'water-sheen';
    group.add(sheen);
  }

  const tick = mat.userData.tick as (t: number) => void;
  return {
    group,
    tick: (t: number) => {
      if (opts.quality !== 'low') tick(t);
    },
  };
}
