import * as THREE from 'three';
import { SkyRig } from './Sky.ts';
import { detectQuality, presetFor, readGpuInfo, type QualityLevel, type QualitySettings } from './Quality.ts';
import { TerrainSampler } from '../terrain/sampler.ts';
import { TerrainMesh } from '../terrain/TerrainMesh.ts';
import { Horizon } from '../terrain/Horizon.ts';
import { CollisionField } from '../physics/Collision.ts';
import { TileManager } from '../world/TileManager.ts';
import { LandmarkSystem } from '../landmarks/LandmarkSystem.ts';
import { Player } from '../player/Player.ts';
import { FlyCamera } from '../player/FlyCamera.ts';
import { Input } from '../player/Input.ts';
import type { TerrainData, WorldManifest } from '../data/types.ts';

export type CameraMode = 'walk' | 'fly' | 'attract';

export interface FrameStats {
  fps: number;
  drawCalls: number;
  triangles: number;
  tiles: number;
}

/**
 * The game engine: one renderer, one scene, one loop.
 *
 * Modes:
 *  attract — a slow orbit behind the menu
 *  walk    — first person, ground following, collision
 *  fly     — free camera with real altitude
 */
export class Game {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  readonly input: Input;
  readonly quality: QualitySettings;
  readonly gpu = { renderer: 'unknown', vendor: 'unknown', webgl2: false };

  manifest: WorldManifest | null = null;
  contextData!: TerrainData;
  sampler: TerrainSampler | null = null;
  collision = new CollisionField();
  sky = new SkyRig(8000);
  terrainMesh: TerrainMesh | null = null;
  horizon: Horizon | null = null;
  tiles: TileManager | null = null;
  landmarks = new LandmarkSystem(new TerrainSampler(EMPTY_TERRAIN));
  player: Player | null = null;
  fly: FlyCamera | null = null;
  mode: CameraMode = 'attract';

  onFrame: ((stats: FrameStats) => void) | null = null;

  /** The point the streamer and the lighting follow. */
  get focusPosition(): THREE.Vector3 {
    if (this.mode === 'walk' && this.player) return this.player.position;
    if (this.mode === 'fly' && this.fly) return this.fly.position;
    return this.camera.position;
  }

  /** Position of whatever the player is controlling (never the attract camera). */
  get viewPosition(): THREE.Vector3 {
    if (this.mode === 'walk' && this.player) return this.player.position;
    if (this.mode === 'fly' && this.fly) return this.fly.position;
    return this.camera.position;
  }

  get viewYaw(): number {
    if (this.mode === 'walk' && this.player) return this.player.yaw;
    if (this.mode === 'fly' && this.fly) return this.fly.yaw;
    return 0;
  }

  /** Horizontal speed in metres per second. */
  get groundSpeed(): number {
    if (this.mode === 'walk' && this.player) return Math.hypot(this.player.velocity.x, this.player.velocity.z);
    if (this.mode === 'fly' && this.fly) {
      const v = this.fly.speedVector;
      return Math.hypot(v.x, v.y, v.z);
    }
    return 0;
  }

  private clock = new THREE.Clock();
  private attractAngle = 0;
  private running = false;
  private frameCount = 0;
  private fpsAccum = 0;
  private lastFps = 0;

  constructor(readonly canvas: HTMLCanvasElement, qualityOverride?: QualityLevel) {
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      powerPreference: 'high-performance',
      alpha: false,
      stencil: false,
    });
    Object.assign(this.gpu, readGpuInfo(this.renderer));
    this.quality = presetFor(qualityOverride ?? detectQuality(this.gpu));
    this.camera = new THREE.PerspectiveCamera(66, 1, 0.4, 14000);
    this.input = new Input(canvas);
    this.applyQuality(this.quality);
  }

  get supportsWebGL2(): boolean {
    return this.gpu.webgl2;
  }

  applyQuality(q: QualitySettings): void {
    Object.assign(this.quality, q);
    this.renderer.setPixelRatio(Math.min(2, this.quality.pixelRatio));
    this.renderer.shadowMap.enabled = this.quality.shadows;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.02;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.sky.setShadowExtent(this.quality.shadowDistance, this.quality.shadowMapSize);
    this.scene.fog = this.sky.makeFog();
    this.resize();
  }

  boot(manifest: WorldManifest, terrain: TerrainData, context: TerrainData): void {
    this.manifest = manifest;
    this.contextData = context;
    this.sampler = new TerrainSampler(terrain);
    this.player = new Player(this.sampler);
    this.fly = new FlyCamera(this.sampler);
    this.landmarks = new LandmarkSystem(this.sampler);

    this.scene.add(this.sky.group);
    this.scene.fog = this.sky.makeFog();

    this.terrainMesh = new TerrainMesh(this.sampler, {
      segments: this.quality.level === 'low' ? Math.round((terrain.cols - 1) * 0.5) : undefined,
    });
    this.scene.add(this.terrainMesh.mesh);

    if (this.quality.horizon) {
      this.horizon = new Horizon(new TerrainSampler(this.contextData), this.sampler);
      this.scene.add(this.horizon.mesh);
    }

    this.tiles = new TileManager(this.sampler, this.quality, this.collision);
    this.tiles.setManifest(manifest);
    this.scene.add(this.tiles.group);

    this.landmarks.load(manifest.landmarks);
    this.scene.add(this.landmarks.group);

    // Start on the Faisal Mosque axis so the first frame is recognisably Islamabad.
    const start = manifest.landmarks.find((l) => l.id === 'faisal-mosque') ?? manifest.landmarks[0];
    const sx = start ? start.x + 120 : 0;
    const sz = start ? start.z + 210 : 0;
    this.player?.placeAt(sx, sz, Math.PI * 0.18);
    this.fly?.placeAt(sx, (this.sampler?.heightAt(sx, sz) ?? 500) + 260, sz + 320, 0, -0.42);

    // Look toward the city centre from wherever the player spawns, so the first frame of play
    // contains the mosque and the sectors behind it rather than empty ground.
    if (this.player && this.manifest) {
      const target = new THREE.Vector3(0, 0, 0);
      const m = this.manifest.landmarks.find((l) => l.id === 'pakistan-monument');
      if (m) target.set(m.x, 0, m.z);
      const dx = target.x - this.player.position.x;
      const dz = target.z - this.player.position.z;
      this.player.yaw = Math.atan2(-dx, -dz);
      this.player.pitch = -0.04;
      if (this.fly) {
        this.fly.yaw = this.player.yaw;
        this.fly.pitch = -0.38;
      }
    }

    this.resize();
    window.addEventListener('resize', () => this.resize());
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.clock.stop();
      else this.clock.start();
    });
    this.start();
  }

  resize(): void {
    const w = this.canvas.clientWidth || window.innerWidth;
    const h = this.canvas.clientHeight || window.innerHeight;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.clock.start();
    const loop = () => {
      if (!this.running) return;
      requestAnimationFrame(loop);
      this.tick();
    };
    requestAnimationFrame(loop);
  }

  stop(): void {
    this.running = false;
  }

  setMode(mode: CameraMode): void {
    this.mode = mode;
    this.input.exitPointerLock();
    if (mode === 'walk' && this.player && this.fly) {
      // Entering walk mode from the map: drop in at the fly camera's ground position.
      const x = this.fly.position.x;
      const z = this.fly.position.z;
      this.player.placeAt(x, z, this.fly.yaw);
      this.fly.setSampler(this.sampler!);
    }
    if (mode === 'fly' && this.player && this.fly) {
      this.fly.placeAt(
        this.player.position.x,
        this.player.position.y + 180,
        this.player.position.z,
        this.player.yaw,
        -0.34,
      );
    }
  }

  private tick(): void {
    const dt = Math.min(0.05, this.clock.getDelta());
    this.frameCount++;
    this.fpsAccum += dt;
    if (this.fpsAccum >= 0.5) {
      this.lastFps = this.frameCount / this.fpsAccum;
      this.frameCount = 0;
      this.fpsAccum = 0;
    }

    const look = this.input.consumeLook();
    const focus = new THREE.Vector3();
    const speedKmh = { value: 0 };

    if (this.mode === 'walk' && this.player) {
      this.player.look(look.x, look.y, 1);
      this.player.update(dt, this.input);
      this.player.applyToCamera(this.camera);
      focus.copy(this.player.position);
      speedKmh.value = Math.hypot(this.player.velocity.x, this.player.velocity.z);
    } else if (this.mode === 'fly' && this.fly) {
      this.fly.look(look.x, look.y, 1);
      const wheel = this.input.consumeWheel();
      if (wheel) this.fly.zoom(wheel);
      this.fly.update(dt, this.input);
      this.fly.applyToCamera(this.camera);
      focus.copy(this.fly.position);
    } else {
      this.attractAngle += dt * 0.045;
      const center = new THREE.Vector3(0, 0, 0);
      if (this.manifest) {
        const start = this.manifest.landmarks.find((l) => l.id === 'faisal-mosque');
        if (start) center.set(start.x, 0, start.z);
      }
      const radius = 900;
      const groundY = this.sampler?.heightAt(center.x, center.z) ?? 500;
      this.camera.position.set(
        center.x + Math.cos(this.attractAngle) * radius,
        groundY + 330 + Math.sin(this.attractAngle * 0.7) * 40,
        center.z + Math.sin(this.attractAngle) * radius,
      );
      this.camera.lookAt(center.x, groundY + 40, center.z);
      focus.copy(center);
    }

    this.sky.follow(this.camera, focus);

    if (this.tiles) {
      this.tiles.update(focus);
      const camDist = this.camera.position.distanceTo(focus);
      void camDist;
    }

    this.tiles?.tick(this.clock.elapsedTime);

    this.renderer.render(this.scene, this.camera);

    this.onFrame?.({
      fps: this.lastFps,
      drawCalls: this.renderer.info.render.calls,
      triangles: this.renderer.info.render.triangles,
      tiles: this.tiles?.loadedCount ?? 0,
    });
  }

  dispose(): void {
    this.stop();
    this.input.dispose();
    this.tiles?.dispose();
    this.terrainMesh?.dispose();
    this.horizon?.dispose();
    this.renderer.dispose();
  }
}

const EMPTY_TERRAIN = {
  originX: 0,
  originZ: 0,
  cell: 30,
  cols: 2,
  rows: 2,
  heights: [0, 0, 0, 0],
  minHeight: 0,
  maxHeight: 0,
};
