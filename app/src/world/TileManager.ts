import * as THREE from 'three';
import type { TileData, WorldManifest } from '../data/types.ts';
import { loadTile } from '../data/world.ts';
import { buildBuildingBatch } from '../buildings/BuildingBatch.ts';
import { buildRoadNetwork } from '../roads/RoadNetwork.ts';
import { buildWater } from '../roads/Water.ts';
import { buildTreeField } from '../vegetation/TreeField.ts';
import { buildSurfaceField } from '../ground/SurfaceField.ts';
import { buildBarrierField } from '../barriers/BarrierField.ts';
import type { TerrainSampler } from '../terrain/sampler.ts';
import type { QualitySettings } from '../engine/Quality.ts';
import type { CollisionField } from '../physics/Collision.ts';

/**
 * Streaming tiles.
 *
 * Tiles are 950 m squares of real geography. The manager keeps a ring of them loaded around
 * the focus point and frees anything beyond the ring, so memory stays bounded while walking
 * across the city. Static geometry is batched by tile and layer (buildings, roads, vegetation,
 * water, land cover and barriers), so draw cost follows visible layers rather than individual
 * OSM features.
 */

export interface TileRuntime {
  data: TileData;
  group: THREE.Group;
  buildings: THREE.Group | null;
  roads: THREE.Group | null;
  water: THREE.Group | null;
  waterTick: ((t: number) => void) | null;
  trees: THREE.Group | null;
  ground: THREE.Group | null;
  barriers: THREE.Group | null;
  loadedAt: number;
  lastSeen: number;
}

export class TileManager {
  readonly group = new THREE.Group();
  private tiles = new Map<string, TileRuntime>();
  private pending = new Set<string>();
  private manifest: WorldManifest | null = null;
  private sampler: TerrainSampler;
  private quality: QualitySettings;
  private collision: CollisionField;

  constructor(sampler: TerrainSampler, quality: QualitySettings, collision: CollisionField) {
    this.group.name = 'tiles';
    this.sampler = sampler;
    this.quality = quality;
    this.collision = collision;
  }

  setManifest(manifest: WorldManifest): void {
    this.manifest = manifest;
  }

  setQuality(q: QualitySettings): void {
    this.quality = q;
  }

  setSampler(s: TerrainSampler): void {
    this.sampler = s;
  }

  setCollision(c: CollisionField): void {
    this.collision = c;
  }

  /** Tile ids in the ring around a world position, nearest first. */
  desired(focus: THREE.Vector3): string[] {
    if (!this.manifest) return [];
    const reach = this.quality.maxTiles;
    const list: { id: string; d: number }[] = [];
    for (const t of this.manifest.tiles) {
      const decl = t.bounds;
      const cx = (decl.minX + decl.maxX) / 2;
      const cz = (decl.minZ + decl.maxZ) / 2;
      const half = Math.max(decl.maxX - decl.minX, decl.maxZ - decl.minZ) / 2;
      const d = Math.max(0, Math.hypot(cx - focus.x, cz - focus.z) - half);
      list.push({ id: t.id, d });
    }
    list.sort((a, b) => a.d - b.d);
    // Always keep the tile under the focus, then fill to the budget.
    return list.slice(0, reach).map((t) => t.id);
  }

  /** Load missing tiles and schedule unloading of distant ones. */
  update(focus: THREE.Vector3): void {
    if (!this.manifest) return;
    const want = new Set(this.desired(focus));
    const now = performance.now();

    for (const id of want) {
      const t = this.tiles.get(id);
      if (t) {
        t.lastSeen = now;
        continue;
      }
      if (this.pending.has(id)) continue;
      this.pending.add(id);
      void this.loadTile(id).finally(() => this.pending.delete(id));
    }

    for (const [id, t] of this.tiles) {
      if (want.has(id)) continue;
      this.unload(id, t);
    }
  }

  private async loadTile(id: string): Promise<void> {
    try {
      const data = await loadTile(id);
      if (this.tiles.has(id)) return;
      const group = new THREE.Group();
      group.name = `tile-${id}`;

      const buildings = buildBuildingBatch(data.buildings, this.sampler).group;
      buildings.name = `tile-${id}-buildings`;
      group.add(buildings);
      this.collision.addBuildings(data.buildings);

      const roads = buildRoadNetwork(data.roads, this.sampler).group;
      group.add(roads);

      const waterLayer = buildWater(data.water, { quality: this.quality.level });
      const water = waterLayer.group;
      group.add(water);

      const trees = buildTreeField(data.trees, this.sampler, this.quality.treeDensity);
      group.add(trees);

      // Land cover: parks, lawns, grass and the mapped paths through them, clipped to this
      // tile's own box. Pre-fix tiles carry whole polygons in one tile, so the clip is what
      // keeps a 20 km² forest from painting the neighbours.
      const ground = buildSurfaceField(
        data.surfaces ?? [],
        this.sampler,
        this.manifest?.tiles.find((t) => t.id === id)?.bounds,
      ).group;
      group.add(ground);

      // Mapped walls, fences, hedges and gates: the boundaries the city is actually made of.
      const barriers = buildBarrierField(data.barriers ?? [], this.sampler).group;
      group.add(barriers);

      this.group.add(group);
      this.tiles.set(id, {
        data,
        group,
        buildings,
        roads,
        water,
        waterTick: waterLayer.tick,
        trees,
        ground,
        barriers,
        loadedAt: performance.now(),
        lastSeen: performance.now(),
      });
      this.onTileLoaded?.(id, data);
    } catch (err) {
      console.warn(`Tile ${id} failed to load`, err);
    }
  }

  unload(id: string, t: TileRuntime): void {
    this.group.remove(t.group);
    for (const child of [t.buildings, t.roads, t.water, t.trees, t.ground, t.barriers]) {
      child?.traverse((o) => {
        if (o instanceof THREE.Mesh || o instanceof THREE.InstancedMesh) {
          o.geometry.dispose();
          const mat = o.material;
          if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
          else (mat as THREE.Material).dispose();
        }
      });
    }
    this.tiles.delete(id);
  }

  onTileLoaded: ((id: string, data: TileData) => void) | null = null;

  get loadedCount(): number {
    return this.tiles.size;
  }

  get revision(): number {
    return this.tiles.size;
  }

  /** Animate any time-varying surfaces (water ripple). */
  tick(timeSeconds: number): void {
    for (const t of this.tiles.values()) t.waterTick?.(timeSeconds);
  }

  /** Drop everything and rebuild — used when the quality tier changes. */
  rebuildAll(): void {
    for (const [id, t] of this.tiles) this.unload(id, t);
  }

  dispose(): void {
    this.rebuildAll();
    this.group.clear();
  }
}
