import * as THREE from 'three';
import type { TerrainSampler } from '../terrain/sampler.ts';
import type { CollisionField } from '../physics/Collision.ts';
import type { Input } from './Input.ts';

/**
 * First-person walker with ground following.
 *
 * Speeds are real: a walk is 1.6 m/s, a jog 4.6 m/s. Gravity is 9.81 m/s². Eye height is
 * 1.72 m. Jumping is enabled because the terrain is walkable almost everywhere and a small
 * hop over a kerb is part of exploring a city on foot. There is no vertical exaggeration in
 * any of these numbers.
 */

export const PLAYER = {
  eyeHeight: 1.72,
  radius: 0.42,
  walkSpeed: 1.65,
  runSpeed: 4.6,
  gravity: 9.81,
  jumpVelocity: 4.4,
  maxStepUp: 0.9,
  groundAcceleration: 26,
  airAcceleration: 4,
};

export class Player {
  readonly position = new THREE.Vector3();
  readonly velocity = new THREE.Vector3();
  yaw = 0;
  pitch = 0;
  onGround = true;
  private sampler: TerrainSampler;
  private collision: CollisionField | null = null;

  constructor(sampler: TerrainSampler) {
    this.sampler = sampler;
  }

  setCollision(field: CollisionField | null): void {
    this.collision = field;
  }

  setSampler(sampler: TerrainSampler): void {
    this.sampler = sampler;
  }

  placeAt(x: number, z: number, yawRad = 0): void {
    // Never leave the player standing inside a footprint: a drop point can land in a building
    // (the map and the fly camera both allow it), and being sealed inside a solid box is the
    // one state a walking camera cannot escape from.
    if (this.collision) {
      const safe = this.collision.resolve(x, z, PLAYER.radius, this.sampler.heightAt(x, z));
      x = safe.x;
      z = safe.z;
    }
    this.position.set(x, this.sampler.heightAt(x, z) + PLAYER.eyeHeight, z);
    this.velocity.set(0, 0, 0);
    this.yaw = yawRad;
    this.pitch = 0;
    this.onGround = true;
  }

  look(dx: number, dy: number, sensitivity: number): void {
    const yawRad = -dx * 0.0022 * sensitivity;
    const pitchRad = -dy * 0.0022 * sensitivity;
    this.yaw += yawRad;
    this.pitch = THREE.MathUtils.clamp(this.pitch + pitchRad, -1.35, 1.35);
  }

  update(dt: number, input: Input): void {
    const axis = input.moveAxis();
    const speed = axis.run ? PLAYER.runSpeed : PLAYER.walkSpeed;

    const sin = Math.sin(this.yaw);
    const cos = Math.cos(this.yaw);
    // forward is -z in local space
    const wishX = axis.x * cos - axis.z * sin;
    const wishZ = -axis.x * sin - axis.z * cos;

    const accel = this.onGround ? PLAYER.groundAcceleration : PLAYER.airAcceleration;
    this.velocity.x = THREE.MathUtils.damp(this.velocity.x, wishX * speed, accel * 0.35, dt);
    this.velocity.z = THREE.MathUtils.damp(this.velocity.z, wishZ * speed, accel * 0.35, dt);

    if (axis.jump && this.onGround) {
      this.velocity.y = PLAYER.jumpVelocity;
      this.onGround = false;
    }

    if (!this.onGround) this.velocity.y -= PLAYER.gravity * dt;

    let nx = this.position.x + this.velocity.x * dt;
    let nz = this.position.z + this.velocity.z * dt;

    const feet = this.position.y - PLAYER.eyeHeight;
    if (this.collision) {
      const res = this.collision.resolve(nx, nz, PLAYER.radius, feet);
      if (res.hit) {
        // Cancel only the component into the wall so the player slides along it.
        this.velocity.x = (res.x - this.position.x) / Math.max(dt, 1e-4);
        this.velocity.z = (res.z - this.position.z) / Math.max(dt, 1e-4);
      }
      nx = res.x;
      nz = res.z;
    }

    this.position.x = nx;
    this.position.z = nz;

    const groundY = this.sampler.heightAt(nx, nz);
    let ny = this.position.y + this.velocity.y * dt;

    if (this.velocity.y <= 0 && ny - PLAYER.eyeHeight <= groundY + 0.02) {
      ny = groundY + PLAYER.eyeHeight;
      this.velocity.y = 0;
      this.onGround = true;
    } else if (this.velocity.y > 0) {
      this.onGround = false;
    }

    // Never sink under a slope that rose faster than the step limit.
    if (ny - PLAYER.eyeHeight < groundY - PLAYER.maxStepUp) {
      ny = groundY + PLAYER.eyeHeight;
      this.velocity.y = 0;
      this.onGround = true;
    }

    this.position.y = ny;
  }

  applyToCamera(camera: THREE.PerspectiveCamera, shake = 0): void {
    camera.position.copy(this.position);
    if (shake > 0) {
      camera.position.y += Math.sin(performance.now() * 0.02) * shake;
    }
    camera.rotation.set(this.pitch, this.yaw, 0, 'YXZ');
  }

  get feetY(): number {
    return this.position.y - PLAYER.eyeHeight;
  }
}
