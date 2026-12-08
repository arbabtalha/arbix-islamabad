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
    // A lake is a rough, dark dielectric, not chrome: the tighter the highlight the more the
    // sun blob reads as a painted circle. 0.28 spreads it into a believable shimmer.
    roughness: 0.34,
    metalness: 0.06,
    transparent: true,
    opacity: 0.94,
    envMapIntensity: 1,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -3,
  });
  // Two scales of moving normal perturbation: the shoreline stays exact, only the shading moves.
  // The wavelengths are metres, so the pattern reads as wind ripple rather than as tiles.
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = { value: 0 };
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
         uniform float uTime;
         // Stable 2D value hash, no texture needed.
         float hash21(vec2 p) {
           p = fract(p * vec2(123.34, 456.21));
           p += dot(p, p + 45.32);
           return fract(p.x * p.y);
         }`,
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
         // Irregular wind chop. Pure sums of sines read as corduroy, so the sample point is
         // domain-warped by a cheap value noise first, and the amplitude itself is modulated by
         // a second, slower noise. Wavelengths are metres.
         vec2 wp = vWorldPos.xz;
         float warp = hash21(floor(wp * 0.05)) * 6.2831 + uTime * 0.05;
         wp += vec2(cos(warp), sin(warp)) * 2.4;
         float c1 = sin(dot(wp, vec2(0.87, 0.49)) * 0.90 + uTime * 1.15);
         float c2 = sin(dot(wp, vec2(-0.36, 0.93)) * 1.31 - uTime * 0.85);
         float c3 = sin(dot(wp, vec2(0.71, -0.70)) * 1.77 + uTime * 1.42);
         float s1 = sin(dot(wp, vec2(0.62, -0.78)) * 0.16 - uTime * 0.28);
         float s2 = sin(dot(wp, vec2(0.96, 0.28)) * 0.11 + uTime * 0.21);
         float amp = 0.45 + 0.55 * smoothstep(0.15, 0.85, hash21(floor(vWorldPos.xz * 0.02)));
         vec3 chop = vec3(
           (c1 * 0.030 + c2 * 0.018 + c3 * 0.011 + s1 * 0.011) * amp,
           0.0,
           (c2 * 0.030 - c1 * 0.016 + c3 * 0.013 + s2 * 0.011) * amp
         );
         normal = normalize(normal + chop);`,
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
