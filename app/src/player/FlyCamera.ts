import * as THREE from 'three';
import type { TerrainSampler } from '../terrain/sampler.ts';
import type { Input } from './Input.ts';

/**
 * Free exploration camera.
 *
 * Absolute, real-world altitude: the camera reports metres above sea level, and it is
 * blocked from going below 2 m over the terrain so it cannot clip into the ground.
 * Speed scales with altitude so a low pass over Blue Area and a high pass over the
 * Margallas both feel controllable.
 */
export class FlyCamera {
  readonly position = new THREE.Vector3();
  yaw = 0;
  pitch = -0.25;
  private sampler: TerrainSampler;
  readonly velocity = new THREE.Vector3();

  constructor(sampler: TerrainSampler) {
    this.sampler = sampler;
  }

  setSampler(sampler: TerrainSampler): void {
    this.sampler = sampler;
  }

  placeAt(x: number, y: number, z: number, yawRad = 0, pitchRad = -0.3): void {
    this.position.set(x, y, z);
    this.yaw = yawRad;
    this.pitch = pitchRad;
    this.velocity.set(0, 0, 0);
  }

  look(dx: number, dy: number, sensitivity: number): void {
    this.yaw -= dx * 0.0022 * sensitivity;
    this.pitch = THREE.MathUtils.clamp(this.pitch - dy * 0.0022 * sensitivity, -1.5, 1.5);
  }

  zoom(wheel: number): void {
    this.position.y *= wheel > 0 ? 0.94 : 1.06;
  }

  update(dt: number, input: Input): void {
    const axis = input.moveAxis();
    const ground = this.sampler.heightAt(this.position.x, this.position.z);
    const altitude = Math.max(5, this.position.y - ground);
    const base = THREE.MathUtils.clamp(altitude * 0.55, 6, 220);
    const speed = (axis.run ? base * 3.2 : base) * (input.keys.has('ControlLeft') ? 0.3 : 1);

    const sin = Math.sin(this.yaw);
    const cos = Math.cos(this.yaw);
    // horizontal movement follows yaw; vertical is separate so looking down does not sink you
    const forwardX = -sin;
    const forwardZ = -cos;
    const rightX = cos;
    const rightZ = -sin;

    const targetX = (forwardX * -axis.z + rightX * axis.x) * speed;
    const targetZ = (forwardZ * -axis.z + rightZ * axis.x) * speed;
    let targetY = 0;
    if (input.keys.has('KeyE') || input.keys.has('Space')) targetY += speed * 0.8;
    if (input.keys.has('KeyQ') || input.keys.has('ShiftLeft')) targetY -= speed * 0.8;

    this.velocity.x = THREE.MathUtils.damp(this.velocity.x, targetX, 6, dt);
    this.velocity.z = THREE.MathUtils.damp(this.velocity.z, targetZ, 6, dt);
    this.velocity.y = THREE.MathUtils.damp(this.velocity.y, targetY, 6, dt);

    this.position.x += this.velocity.x * dt;
    this.position.z += this.velocity.z * dt;
    this.position.y += this.velocity.y * dt;

    // Wheel zoom is applied in zoom(); clamp so the camera never enters the ground.
    const floor = this.sampler.heightAt(this.position.x, this.position.z) + 2.2;
    if (this.position.y < floor) this.position.y = floor;
    if (this.position.y > 4200) this.position.y = 4200;
  }

  applyToCamera(camera: THREE.PerspectiveCamera): void {
    camera.position.copy(this.position);
    camera.rotation.set(this.pitch, this.yaw, 0, 'YXZ');
  }

  get altitudeAboveSea(): number {
    return this.position.y;
  }

  get speedVector(): THREE.Vector3 {
    return this.velocity;
  }
}
