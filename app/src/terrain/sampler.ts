import type { TerrainData } from '../data/types.ts';

/**
 * Bilinear elevation lookup over the pipeline's regular grid.
 * Shared by the renderer, the player controller and prop placement so nothing floats
 * and nothing is buried.
 */
export class TerrainSampler {
  readonly data: TerrainData;
  /** Local x of grid column 0 and local z of grid row 0. */
  readonly x0: number;
  readonly z0: number;
  private readonly cell: number;
  private readonly cols: number;
  private readonly rows: number;
  private readonly h: Float32Array;

  constructor(data: TerrainData) {
    this.data = data;
    this.cell = data.cell;
    this.cols = data.cols;
    this.rows = data.rows;
    this.x0 = data.originX;
    this.z0 = data.originZ;
    this.h = Float32Array.from(data.heights);
  }

  get minHeight(): number {
    return this.data.minHeight;
  }

  get maxHeight(): number {
    return this.data.maxHeight;
  }

  /** Elevation at a local position, clamped at the grid edge. */
  heightAt(x: number, z: number): number {
    const gx = (x - this.x0) / this.cell;
    const gz = (z - this.z0) / this.cell;
    const cx = Math.min(this.cols - 1, Math.max(0, gx));
    const cz = Math.min(this.rows - 1, Math.max(0, gz));
    const ix = Math.min(this.cols - 2, Math.floor(cx));
    const iz = Math.min(this.rows - 2, Math.floor(cz));
    const fx = cx - ix;
    const fz = cz - iz;

    const i00 = iz * this.cols + ix;
    const i10 = i00 + 1;
    const i01 = i00 + this.cols;
    const i11 = i01 + 1;

    const a = this.h[i00] * (1 - fx) + this.h[i10] * fx;
    const b = this.h[i01] * (1 - fx) + this.h[i11] * fx;
    return a * (1 - fz) + b * fz;
  }

  /** Surface normal, useful for slope-aware placement. */
  normalAt(x: number, z: number): { x: number; y: number; z: number } {
    const d = this.cell;
    const hl = this.heightAt(x - d, z);
    const hr = this.heightAt(x + d, z);
    const hd = this.heightAt(x, z - d);
    const hu = this.heightAt(x, z + d);
    const nx = hl - hr;
    const nz = hd - hu;
    const ny = 2 * d;
    const len = Math.hypot(nx, ny, nz) || 1;
    return { x: nx / len, y: ny / len, z: nz / len };
  }

  /** Steepness in degrees. */
  slopeDegrees(x: number, z: number): number {
    const n = this.normalAt(x, z);
    return (Math.acos(Math.min(1, Math.abs(n.y))) * 180) / Math.PI;
  }

  contains(x: number, z: number): boolean {
    const maxX = this.x0 + (this.cols - 1) * this.cell;
    const maxZ = this.z0 + (this.rows - 1) * this.cell;
    return x >= this.x0 && x <= maxX && z >= this.z0 && z <= maxZ;
  }

  /**
   * March along a ray and return the first point where the ray dips below the ground.
   * Used by the free camera so it cannot go underground and by the walk controller.
   */
  raycastDown(x: number, z: number): number {
    return this.heightAt(x, z);
  }
}
