import * as THREE from 'three';

/**
 * Physically-flavoured daylight sky.
 * A gradient dome plus a sun disc and the light rig that belongs with it.
 * Colours are authored here (not CSS tokens) because they are lighting values in
 * linear space, and they are exposed as a small palette so the UI can echo them.
 */

export const ATMOSPHERE = {
  zenith: new THREE.Color('#1f4f86'),
  midSky: new THREE.Color('#7ea7cc'),
  horizon: new THREE.Color('#d8d3c4'),
  haze: new THREE.Color('#e9e0cd'),
  sun: new THREE.Color('#fff3d6'),
  groundBounce: new THREE.Color('#8d8168'),
};

/** Mid-morning sun over Islamabad, ~38° above the horizon from the south-east. */
const SUN_DIRECTION = new THREE.Vector3(0.42, 0.62, -0.66).normalize();

export class SkyRig {
  readonly group = new THREE.Group();
  readonly sun: THREE.DirectionalLight;
  readonly hemi: THREE.HemisphereLight;
  readonly ambient: THREE.AmbientLight;
  readonly dome: THREE.Mesh<THREE.SphereGeometry, THREE.ShaderMaterial>;
  readonly sunDirection = SUN_DIRECTION.clone();

  constructor(radius = 7000) {
    const geo = new THREE.SphereGeometry(radius, 32, 20);
    const mat = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      uniforms: {
        uZenith: { value: ATMOSPHERE.zenith.clone() },
        uMid: { value: ATMOSPHERE.midSky.clone() },
        uHorizon: { value: ATMOSPHERE.horizon.clone() },
        uHaze: { value: ATMOSPHERE.haze.clone() },
        uSunDir: { value: SUN_DIRECTION.clone() },
        uSunColor: { value: ATMOSPHERE.sun.clone() },
      },
      vertexShader: /* glsl */ `
        varying vec3 vDir;
        void main() {
          vDir = normalize(position);
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_Position = projectionMatrix * mv;
          gl_Position.z = gl_Position.w; // pin to the far plane
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uZenith; uniform vec3 uMid; uniform vec3 uHorizon; uniform vec3 uHaze;
        uniform vec3 uSunDir; uniform vec3 uSunColor;
        varying vec3 vDir;
        void main() {
          vec3 d = normalize(vDir);
          float h = clamp(d.y, -0.2, 1.0);
          float t = pow(clamp(h, 0.0, 1.0), 0.55);
          vec3 sky = mix(uHorizon, uMid, smoothstep(0.0, 0.42, t));
          sky = mix(sky, uZenith, smoothstep(0.38, 1.0, t));
          // haze band hugging the horizon
          float band = exp(-max(h, 0.0) * 16.0);
          sky = mix(sky, uHaze, band * 0.55);
          // sun disc and forward scatter
          float cosA = dot(d, normalize(uSunDir));
          float disc = smoothstep(0.9994, 0.99975, cosA);
          float glow = pow(max(cosA, 0.0), 220.0) * 0.55 + pow(max(cosA, 0.0), 12.0) * 0.12;
          sky += uSunColor * (disc * 2.4 + glow);
          // ground half: keep the horizon reading as land, never as sky
          sky = mix(sky, uHaze * 0.82, smoothstep(0.0, -0.08, h));
          gl_FragColor = vec4(sky, 1.0);
          #include <colorspace_fragment>
        }
      `,
    });
    this.dome = new THREE.Mesh(geo, mat);
    this.dome.frustumCulled = false;
    this.dome.renderOrder = -1000;
    this.group.add(this.dome);

    this.sun = new THREE.DirectionalLight(ATMOSPHERE.sun.clone(), 2.35);
    this.sun.position.copy(SUN_DIRECTION).multiplyScalar(1200);
    this.sun.castShadow = true;
    this.sun.shadow.camera.near = 10;
    this.sun.shadow.camera.far = 3200;
    this.sun.shadow.bias = -0.0006;
    this.sun.shadow.normalBias = 1.6;
    this.group.add(this.sun);
    this.group.add(this.sun.target);

    // A clear midday sky still fills a facade that faces away from the sun: the sky is a huge
    // blue area light and the ground bounces a warm tone back up. Without that fill every
    // shadowed wall in the city renders black, which reads as a rendering fault rather than as
    // shade. These values were set by looking at a street at midday, not by picking a number.
    this.hemi = new THREE.HemisphereLight(ATMOSPHERE.midSky.clone(), ATMOSPHERE.groundBounce.clone(), 1.75);
    this.group.add(this.hemi);

    this.ambient = new THREE.AmbientLight(new THREE.Color('#5d6f80'), 0.55);
    this.group.add(this.ambient);
  }

  setShadowExtent(halfExtent: number, mapSize: number): void {
    const cam = this.sun.shadow.camera;
    cam.left = -halfExtent;
    cam.right = halfExtent;
    cam.top = halfExtent;
    cam.bottom = -halfExtent;
    cam.updateProjectionMatrix();
    if (this.sun.shadow.mapSize.x !== mapSize) {
      this.sun.shadow.mapSize.set(mapSize, mapSize);
      this.sun.shadow.map?.dispose();
      this.sun.shadow.map = null;
    }
  }

  /** Keep the dome centred on the camera and the shadow frustum around the player. */
  follow(camera: THREE.Camera, focus: THREE.Vector3): void {
    this.dome.position.copy(camera.position);
    this.sun.position.copy(focus).addScaledVector(SUN_DIRECTION, 900);
    this.sun.target.position.copy(focus);
    this.sun.target.updateMatrixWorld();
  }

  /** Fog matched to the horizon so tile edges dissolve instead of ending. */
  makeFog(): THREE.FogExp2 {
    return new THREE.FogExp2(ATMOSPHERE.haze.clone(), 0.00022);
  }
}
