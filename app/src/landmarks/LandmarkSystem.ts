import * as THREE from 'three';
import type { LandmarkData } from '../data/types.ts';
import type { TerrainSampler } from '../terrain/sampler.ts';
import {
  buildFaisalMosque,
  buildGenericLandmark,
  buildPakistanMonument,
  buildViewpointTerrace,
  landmarkMaterials,
} from './models.ts';

/**
 * Landmarks: geometry, discovery and waypoints.
 *
 * A landmark is discovered when the player comes within its radius (or, in free camera,
 * within a wider radius at altitude). Discovery is saved, announced once, and never
 * re-announced. Descriptions come from the pipeline's `landmarks.json`, which carries a
 * source label per entry, so nothing in the UI is a remembered fact.
 */

export interface LandmarkRuntime {
  data: LandmarkData;
  object: THREE.Object3D;
  position: THREE.Vector3;
  radius: number;
  discovered: boolean;
}

const DISCOVERY_RADIUS: Record<string, number> = {
  mosque: 200,
  monument: 140,
  viewpoint: 130,
  lake: 260,
  market: 110,
  government: 120,
  landmark: 100,
};

export class LandmarkSystem {
  readonly group = new THREE.Group();
  readonly markers = new THREE.Group();
  private items = new Map<string, LandmarkRuntime>();
  private beacons = new Map<string, THREE.Mesh>();
  private materials = landmarkMaterials();

  constructor(private sampler: TerrainSampler) {
    this.group.name = 'landmarks';
    this.markers.name = 'landmark-markers';
    this.group.add(this.markers);
  }

  load(landmarks: LandmarkData[]): void {
    for (const lm of landmarks) {
      const ground = this.sampler.heightAt(lm.x, lm.z);
      let model: THREE.Group;
      switch (lm.id) {
        case 'faisal-mosque':
          model = buildFaisalMosque(this.materials);
          break;
        case 'pakistan-monument':
          model = buildPakistanMonument(this.materials);
          break;
        case 'daman-e-koh':
          model = buildViewpointTerrace(this.materials);
          break;
        default:
          model = buildGenericLandmark(this.materials, lm.kind);
      }
      model.position.set(lm.x, ground, lm.z);
      model.traverse((o) => {
        if (o instanceof THREE.Mesh) {
          o.castShadow = true;
          o.receiveShadow = true;
        }
      });
      this.group.add(model);

      // Discovery beacon: a soft vertical shaft, subtle, hidden once found.
      const beacon = this.makeBeacon();
      beacon.position.set(lm.x, ground + 1, lm.z);
      this.markers.add(beacon);
      this.beacons.set(lm.id, beacon);

      this.items.set(lm.id, {
        data: lm,
        object: model,
        position: new THREE.Vector3(lm.x, ground, lm.z),
        radius: DISCOVERY_RADIUS[lm.kind] ?? 110,
        discovered: false,
      });
    }
  }

  private makeBeacon(): THREE.Mesh {
    const geo = new THREE.CylinderGeometry(1.6, 2.6, 34, 10, 1, true);
    const mat = new THREE.MeshBasicMaterial({
      color: '#e8d7a8',
      transparent: true,
      opacity: 0.14,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.y = 17;
    return mesh;
  }

  applyDiscovered(ids: string[]): void {
    for (const id of ids) this.markDiscovered(id, false);
  }

  markDiscovered(id: string, announce = true): LandmarkRuntime | null {
    const item = this.items.get(id);
    if (!item || item.discovered) return null;
    item.discovered = true;
    const beacon = this.beacons.get(id);
    if (beacon) beacon.visible = false;
    if (announce) this.onDiscovered?.(item);
    return item;
  }

  onDiscovered: ((item: LandmarkRuntime) => void) | null = null;

  /** Test the player position against every undiscovered landmark. */
  testDiscovery(x: number, z: number, altitude: number): LandmarkRuntime | null {
    for (const item of this.items.values()) {
      if (item.discovered) continue;
      const d = Math.hypot(item.position.x - x, item.position.z - z);
      const radius = altitude > 60 ? item.radius * 1.8 : item.radius;
      if (d <= radius) return this.markDiscovered(item.data.id, true);
    }
    return null;
  }

  /** Nearest landmark to a position, for the HUD's "nearby" readout. */
  nearest(x: number, z: number): { item: LandmarkRuntime; distance: number } | null {
    let best: { item: LandmarkRuntime; distance: number } | null = null;
    for (const item of this.items.values()) {
      const d = Math.hypot(item.position.x - x, item.position.z - z);
      if (!best || d < best.distance) best = { item, distance: d };
    }
    return best;
  }

  get(id: string): LandmarkRuntime | undefined {
    return this.items.get(id);
  }

  all(): LandmarkRuntime[] {
    return [...this.items.values()];
  }

  get discoveredCount(): number {
    let n = 0;
    for (const i of this.items.values()) if (i.discovered) n++;
    return n;
  }

  get total(): number {
    return this.items.size;
  }

  setSampler(sampler: TerrainSampler): void {
    this.sampler = sampler;
  }
}
