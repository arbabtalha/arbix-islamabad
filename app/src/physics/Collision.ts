import type { BuildingFeature } from '../data/types.ts';

/**
 * Collision against building footprints.
 *
 * A uniform grid of axis-aligned bounding boxes is built per loaded tile. The player is a
 * capsule approximated by a circle of radius r; each candidate box is tested in 2D and the
 * player is pushed out along the axis of least penetration. Buildings are the only blocking
 * geometry (roads, water and vegetation are walkable), which is what a city exploration game
 * needs and keeps the cost at a few hundred box tests per frame.
 */

interface Box {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  height: number;
}

export class CollisionField {
  private boxes: Box[] = [];
  private cellSize = 60;
  private grid = new Map<string, number[]>();
  private minX = Infinity;
  private minZ = Infinity;

  addBuildings(buildings: BuildingFeature[]): void {
    for (const b of buildings) {
      for (const ring of b.rings) {
        let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
        for (let i = 0; i < ring.length; i += 2) {
          const x = ring[i], z = ring[i + 1];
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (z < minZ) minZ = z;
          if (z > maxZ) maxZ = z;
        }
        if (!Number.isFinite(minX)) continue;
        this.boxes.push({ minX, maxX, minZ, maxZ, height: b.height });
      }
    }
    this.rebuildIndex();
  }

  private key(cx: number, cz: number): string {
    return `${cx},${cz}`;
  }

  private rebuildIndex(): void {
    this.grid.clear();
    this.minX = Infinity;
    this.minZ = Infinity;
    for (const b of this.boxes) {
      this.minX = Math.min(this.minX, b.minX);
      this.minZ = Math.min(this.minZ, b.minZ);
    }
    if (!Number.isFinite(this.minX)) { this.minX = 0; this.minZ = 0; }
    this.boxes.forEach((b, i) => {
      const x0 = Math.floor((b.minX - this.minX) / this.cellSize);
      const x1 = Math.floor((b.maxX - this.minX) / this.cellSize);
      const z0 = Math.floor((b.minZ - this.minZ) / this.cellSize);
      const z1 = Math.floor((b.maxZ - this.minZ) / this.cellSize);
      for (let cx = x0; cx <= x1; cx++) {
        for (let cz = z0; cz <= z1; cz++) {
          const k = this.key(cx, cz);
          const list = this.grid.get(k);
          if (list) list.push(i); else this.grid.set(k, [i]);
        }
      }
    });
  }

  get count(): number {
    return this.boxes.length;
  }

  /**
   * Resolve a proposed move. Returns the corrected position and whether a wall was hit,
   * so the controller can cancel velocity into the wall instead of sliding oddly.
   */
  resolve(x: number, z: number, radius: number, feetY: number): { x: number; z: number; hit: boolean } {
    let px = x;
    let pz = z;
    let hit = false;
    const cx = Math.floor((px - this.minX) / this.cellSize);
    const cz = Math.floor((pz - this.minZ) / this.cellSize);
    const candidates = new Set<number>();
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const list = this.grid.get(this.key(cx + dx, cz + dz));
        if (list) for (const i of list) candidates.add(i);
      }
    }
    for (const i of candidates) {
      const b = this.boxes[i];
      // Only block when the player's body actually spans this building's height.
      if (feetY > b.height + 1.5) continue;
      const nearX = Math.min(b.maxX, Math.max(b.minX, px));
      const nearZ = Math.min(b.maxZ, Math.max(b.minZ, pz));
      const dx = px - nearX;
      const dz = pz - nearZ;
      const dist2 = dx * dx + dz * dz;
      if (dist2 >= radius * radius) continue;
      hit = true;
      if (dist2 > 1e-6) {
        const dist = Math.sqrt(dist2);
        const push = radius - dist;
        px += (dx / dist) * push;
        pz += (dz / dist) * push;
      } else {
        // centre inside the box: push out along the shallowest face
        const toLeft = px - b.minX;
        const toRight = b.maxX - px;
        const toTop = pz - b.minZ;
        const toBottom = b.maxZ - pz;
        const m = Math.min(toLeft, toRight, toTop, toBottom);
        if (m === toLeft) px = b.minX - radius;
        else if (m === toRight) px = b.maxX + radius;
        else if (m === toTop) pz = b.minZ - radius;
        else pz = b.maxZ + radius;
      }
    }
    return { x: px, z: pz, hit };
  }
}
