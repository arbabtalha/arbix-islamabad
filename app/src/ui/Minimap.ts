import type { Game } from '../engine/Game.ts';
import type { TerrainData, WorldManifest } from '../data/types.ts';

/**
 * Minimap.
 *
 * The terrain relief, the play window and the landmarks are drawn from the same manifest the
 * world is built from, so the map cannot drift from the city. The player is a heading arrow;
 * found landmarks are solid, unfound ones hollow.
 */
export class Minimap {
  private ctx: CanvasRenderingContext2D;
  private canvas: HTMLCanvasElement;
  private manifest: WorldManifest;
  private game: Game;
  private terrain: TerrainData;
  private relief: HTMLCanvasElement | null = null;

  constructor(canvas: HTMLCanvasElement, manifest: WorldManifest, game: Game, terrain: TerrainData) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2D context unavailable');
    this.ctx = ctx;
    this.manifest = manifest;
    this.game = game;
    this.terrain = terrain;
    this.renderRelief();
  }

  /** Bake the elevation grid once into an offscreen image. */
  private renderRelief(): void {
    const { bounds } = this.manifest;
    const terrain = this.terrain;
    const w = 256;
    const h = 256;
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d');
    if (!ctx) return;
    const img = ctx.createImageData(w, h);
    const spanX = bounds.maxX - bounds.minX;
    const spanZ = bounds.maxZ - bounds.minZ;
    for (let py = 0; py < h; py++) {
      for (let px = 0; px < w; px++) {
        const wx = bounds.minX + (px / (w - 1)) * spanX;
        const wz = bounds.minZ + (py / (h - 1)) * spanZ;
        const gx = Math.round((wx - terrain.originX) / terrain.cell);
        const gz = Math.round((wz - terrain.originZ) / terrain.cell);
        const cx = Math.min(terrain.cols - 1, Math.max(0, gx));
        const cz = Math.min(terrain.rows - 1, Math.max(0, gz));
        const y = terrain.heights[cz * terrain.cols + cx] ?? terrain.minHeight;
        const t = (y - terrain.minHeight) / Math.max(1, terrain.maxHeight - terrain.minHeight);
        const shade = 0.22 + t * 0.62;
        const i = (py * w + px) * 4;
        img.data[i] = Math.round(56 * shade + 22);
        img.data[i + 1] = Math.round(74 * shade + 26);
        img.data[i + 2] = Math.round(58 * shade + 24);
        img.data[i + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    this.relief = c;
  }

  draw(): void {
    const { ctx, canvas, manifest, game } = this;
    const size = canvas.width;
    ctx.clearRect(0, 0, size, size);

    // circular clip
    ctx.save();
    ctx.beginPath();
    ctx.arc(size / 2, size / 2, size / 2 - 1, 0, Math.PI * 2);
    ctx.clip();

    ctx.fillStyle = '#16211c';
    ctx.fillRect(0, 0, size, size);
    if (this.relief) ctx.drawImage(this.relief, 0, 0, size, size);

    const b = manifest.bounds;
    const toPx = (x: number, z: number): [number, number] => [
      ((x - b.minX) / (b.maxX - b.minX)) * size,
      ((z - b.minZ) / (b.maxZ - b.minZ)) * size,
    ];

    // landmark dots
    const found = new Set(this.game.landmarks.all().filter((l) => l.discovered).map((l) => l.data.id));
    for (const lm of manifest.landmarks) {
      const [px, py] = toPx(lm.x, lm.z);
      ctx.beginPath();
      ctx.arc(px, py, 3.4, 0, Math.PI * 2);
      if (found.has(lm.id)) {
        ctx.fillStyle = '#e0b872';
        ctx.fill();
      } else {
        ctx.strokeStyle = 'rgba(233,224,205,0.6)';
        ctx.lineWidth = 1.2;
        ctx.stroke();
      }
    }

    // player
    const p = game.mode === 'walk' ? game.player!.position : game.fly!.position;
    const yaw = game.mode === 'walk' ? game.player!.yaw : game.fly!.yaw;
    const [px, py] = toPx(p.x, p.z);
    ctx.save();
    ctx.translate(px, py);
    ctx.rotate(-yaw);
    ctx.beginPath();
    ctx.moveTo(0, -7);
    ctx.lineTo(5, 6);
    ctx.lineTo(0, 3);
    ctx.lineTo(-5, 6);
    ctx.closePath();
    ctx.fillStyle = '#f2e6c8';
    ctx.fill();
    ctx.restore();

    ctx.restore();

    // north mark
    ctx.fillStyle = 'rgba(233,224,205,0.75)';
    ctx.font = '10px "JetBrains Mono", monospace';
    ctx.textAlign = 'center';
    ctx.fillText('N', size / 2, 14);
  }
}
