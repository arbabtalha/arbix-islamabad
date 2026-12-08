/**
 * Quality tiers.
 * Detected once at boot from the GPU string and the device's memory/pointer profile,
 * then overridable by the player. Every tier only removes work: nothing here changes
 * the geometry the world is built from, so the city stays the same place at every setting.
 */

export type QualityLevel = 'low' | 'medium' | 'high';

export interface QualitySettings {
  level: QualityLevel;
  /** Device pixel ratio cap. */
  pixelRatio: number;
  shadows: boolean;
  shadowMapSize: number;
  shadowDistance: number;
  /** Metres at which a tile stops drawing buildings. */
  buildingDistance: number;
  /** Metres at which a tile stops drawing trees. */
  treeDistance: number;
  /** 0..1 fraction of mapped trees drawn. */
  treeDensity: number;
  /** Max simultaneous loaded tiles. */
  maxTiles: number;
  antialias: boolean;
  /** Extra terrain rings for the horizon shell. */
  horizon: boolean;
}

const PRESETS: Record<QualityLevel, Omit<QualitySettings, 'level'>> = {
  low: {
    pixelRatio: 1,
    shadows: false,
    shadowMapSize: 512,
    shadowDistance: 180,
    buildingDistance: 900,
    treeDistance: 520,
    treeDensity: 0.35,
    maxTiles: 20,
    antialias: false,
    horizon: false,
  },
  medium: {
    pixelRatio: Math.min(1.5, globalThis.devicePixelRatio || 1),
    shadows: true,
    shadowMapSize: 1024,
    shadowDistance: 320,
    buildingDistance: 1600,
    treeDistance: 900,
    treeDensity: 0.7,
    maxTiles: 34,
    antialias: true,
    horizon: true,
  },
  high: {
    pixelRatio: Math.min(2, globalThis.devicePixelRatio || 1),
    shadows: true,
    shadowMapSize: 2048,
    shadowDistance: 520,
    buildingDistance: 2600,
    treeDistance: 1400,
    treeDensity: 1,
    maxTiles: 48,
    antialias: true,
    horizon: true,
  },
};

export function presetFor(level: QualityLevel): QualitySettings {
  return { level, ...PRESETS[level] };
}

export interface GpuInfo {
  renderer: string;
  vendor: string;
  webgl2: boolean;
}

export function readGpuInfo(renderer: { getContext(): WebGL2RenderingContext | WebGLRenderingContext | null }): GpuInfo {
  const gl = renderer.getContext();
  if (!gl) return { renderer: 'unknown', vendor: 'unknown', webgl2: false };
  const isV2 = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;
  const dbg = gl.getExtension('WEBGL_debug_renderer_info');
  const rendererName = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : 'masked';
  const vendorName = dbg ? String(gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL)) : 'masked';
  return { renderer: rendererName, vendor: vendorName, webgl2: isV2 };
}

/** Conservative automatic choice: phones and software renderers get the low tier. */
export function detectQuality(gpu: GpuInfo): QualityLevel {
  const ua = navigator.userAgent;
  const mobile = /Android|iPhone|iPad|iPod|Mobile/i.test(ua);
  const gpuName = `${gpu.vendor} ${gpu.renderer}`.toLowerCase();
  const software = /swiftshader|llvmpipe|software|basic render/.test(gpuName);
  const weak = /mali-4|mali-t|adreno \(tm\) [345]|powervr sgx|intel\(r\) hd graphics (?:3|4|5)\d{3}/.test(gpuName);
  const cores = navigator.hardwareConcurrency ?? 4;
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 4;

  if (software) return 'low';
  if (mobile && (weak || cores <= 6 || memory <= 4)) return 'low';
  if (mobile) return 'medium';
  if (weak || cores <= 4) return 'medium';
  return 'high';
}
