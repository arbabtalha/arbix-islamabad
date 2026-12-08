import * as THREE from 'three';
import type { TreeFeature } from '../data/types.ts';
import type { TerrainSampler } from '../terrain/sampler.ts';
import { SeededRandom } from '../terrain/TerrainMesh.ts';

/**
 * Trees placed by the pipeline from mapped land cover (forest, park, scrub), never at random
 * over the city and never in water or inside a footprint.
 *
 * One InstancedMesh per tile, two draw calls: a trunk and a canopy. Canopies are a low-poly
 * cluster whose silhouette holds at distance; the low tier simply draws fewer of them.
 */

export type TreeSpecies = 'pine' | 'broadleaf' | 'shrub';

function speciesFor(variant: number): TreeSpecies {
  if (variant < 0.46) return 'pine';
  if (variant < 0.9) return 'broadleaf';
  return 'shrub';
}

export function buildCanopyGeometry(species: TreeSpecies): THREE.BufferGeometry {
  const geo = new THREE.IcosahedronGeometry(1, species === 'shrub' ? 0 : 1);
  const pos = geo.attributes.position as THREE.BufferAttribute;
  const rnd = new SeededRandom(species === 'pine' ? 7 : 21);
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const wobble = 0.82 + rnd.next() * 0.34;
    if (species === 'pine') {
      // conical canopy
      const t = (y + 1) / 2;
      const r = (1 - t) * 1.05 * wobble;
      const len = Math.hypot(x, z) || 1;
      pos.setXYZ(i, (x / len) * r, y * 1.35, (z / len) * r);
    } else {
      pos.setXYZ(i, x * wobble, y * (species === 'shrub' ? 0.55 : 0.86) * wobble, z * wobble);
    }
  }
  geo.computeVertexNormals();
  return geo;
}

export function buildTreeField(
  trees: TreeFeature[],
  sampler: TerrainSampler,
  density: number,
): THREE.Group {
  const group = new THREE.Group();
  group.name = 'vegetation';
  if (!trees.length) return group;

  // A 750 m tile can hold several thousand mapped trees; draw a stable, evenly spaced subset
  // so the count per tile stays inside the budget at every quality tier.
  const cap = 1400;
  const stride = Math.max(1, Math.ceil(trees.length / cap));
  const step = stride * Math.max(1, Math.round(1 / Math.max(0.05, density)));
  const selected: TreeFeature[] = [];
  for (let i = 0; i < trees.length; i += step) selected.push(trees[i]);
  if (!selected.length) return group;

  const trunkGeo = new THREE.CylinderGeometry(0.16, 0.24, 1, 5, 1, true);
  trunkGeo.translate(0, 0.5, 0);

  const canopyGeo = buildCanopyGeometry('broadleaf');
  const pineGeo = buildCanopyGeometry('pine');

  const trunkMat = new THREE.MeshStandardMaterial({ color: '#4b3b2b', roughness: 0.95 });
  const leafMat = new THREE.MeshStandardMaterial({
    color: '#ffffff',
    roughness: 0.82,
    metalness: 0,
    flatShading: true,
    vertexColors: false,
  });
  const pineMat = leafMat.clone();
  pineMat.color = new THREE.Color('#ffffff');

  const broadleaf = selected.filter((t) => speciesFor(t.variant) === 'broadleaf');
  const pines = selected.filter((t) => speciesFor(t.variant) === 'pine');
  const shrubs = selected.filter((t) => speciesFor(t.variant) === 'shrub');

  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const s = new THREE.Vector3();
  const p = new THREE.Vector3();
  const color = new THREE.Color();

  const addSet = (
    subset: TreeFeature[],
    geo: THREE.BufferGeometry,
    baseScale: [number, number],
    heightScale: [number, number],
    useTrunk: boolean,
    tints: string[],
  ) => {
    if (!subset.length) return;
    const mesh = new THREE.InstancedMesh(geo, useTrunk ? leafMat : leafMat, subset.length);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
    const colAttr = new THREE.InstancedBufferAttribute(new Float32Array(subset.length * 3), 3);
    subset.forEach((t, i) => {
      const ground = sampler.heightAt(t.x, t.z);
      const h = baseScale[0] + (baseScale[1] - baseScale[0]) * t.variant;
      const height = heightScale[0] + (heightScale[1] - heightScale[0]) * t.variant;
      p.set(t.x, ground + (useTrunk ? height * 0.55 : 0.2), t.z);
      s.set(h, height, h);
      q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), t.variant * Math.PI * 2);
      m.compose(p, q, s);
      mesh.setMatrixAt(i, m);
      const tint = tints[Math.floor(t.variant * 997) % tints.length];
      color.set(tint);
      colAttr.setXYZ(i, color.r, color.g, color.b);
    });
    mesh.instanceColor = colAttr;
    mesh.geometry.computeBoundingSphere();
    group.add(mesh);
  };

  // Trunks for pines and broadleaf trees.
  const trunked = [...pines, ...broadleaf];
  if (trunked.length) {
    const trunkMesh = new THREE.InstancedMesh(trunkGeo, trunkMat, trunked.length);
    trunkMesh.castShadow = true;
    trunked.forEach((t, i) => {
      const ground = sampler.heightAt(t.x, t.z);
      const isPine = speciesFor(t.variant) === 'pine';
      const height = (isPine ? 9 : 6) + t.variant * 5;
      p.set(t.x, ground - 0.3, t.z);
      s.set(1, height * 0.6, 1);
      q.identity();
      m.compose(p, q, s);
      trunkMesh.setMatrixAt(i, m);
    });
    trunkMesh.geometry.computeBoundingSphere();
    group.add(trunkMesh);
  }

  addSet(broadleaf, canopyGeo, [2.4, 4.4], [4.6, 8.2], false, ['#4f6435', '#5d7040', '#3f5730', '#6b7a44']);
  addSet(pines, pineGeo, [1.6, 2.9], [5.8, 10.5], false, ['#37492c', '#2f4429', '#425434']);
  addSet(shrubs, canopyGeo, [0.8, 1.7], [0.7, 1.5], false, ['#6d7448', '#7c8150', '#5b6339']);

  group.traverse((o) => {
    if (o instanceof THREE.InstancedMesh) o.frustumCulled = true;
  });

  return group;
}
