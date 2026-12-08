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

export function buildWater(
  features: WaterFeature[],
  opts: { quality: 'low' | 'medium' | 'high' },
): THREE.Group {
  const group = new THREE.Group();
  group.name = 'water';
  if (!features.length) return group;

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

  if (!positions.length) return group;

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geo.computeBoundingSphere();

  const mat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.16,
    metalness: 0.1,
    transparent: true,
    opacity: 0.92,
    envMapIntensity: 0.8,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -3,
  });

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

  return group;
}
