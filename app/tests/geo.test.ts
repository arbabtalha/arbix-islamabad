import { describe, expect, it } from 'vitest';
import {
  bearingDegrees,
  distanceMetres,
  localToLonLat,
  lonLatToLocal,
  metresPerDegreeLat,
  metresPerDegreeLon,
} from '../src/utils/geo.ts';

const ORIGIN = { lat: 33.6937, lon: 73.0468 };

describe('local metric frame', () => {
  it('puts the origin at (0,0)', () => {
    const p = lonLatToLocal(ORIGIN, ORIGIN.lon, ORIGIN.lat);
    expect(p.x).toBeCloseTo(0, 6);
    expect(p.z).toBeCloseTo(0, 6);
  });

  it('is round-trip stable to a centimetre', () => {
    for (const [lon, lat] of [
      [73.0700, 33.7290],
      [73.1010, 33.6930],
      [73.0400, 33.6900],
      [72.9900, 33.7400],
    ]) {
      const local = lonLatToLocal(ORIGIN, lon, lat);
      const back = localToLonLat(ORIGIN, local.x, local.z);
      expect(back.lat).toBeCloseTo(lat, 7);
      expect(back.lon).toBeCloseTo(lon, 7);
    }
  });

  it('orients +x east and +z south', () => {
    const east = lonLatToLocal(ORIGIN, ORIGIN.lon + 0.01, ORIGIN.lat);
    expect(east.x).toBeGreaterThan(0);
    expect(Math.abs(east.z)).toBeLessThan(1e-6);

    const south = lonLatToLocal(ORIGIN, ORIGIN.lon, ORIGIN.lat - 0.01);
    expect(south.z).toBeGreaterThan(0);
    expect(Math.abs(south.x)).toBeLessThan(1e-6);
  });

  it('agrees with the great-circle distance to within 0.2% over 5 km', () => {
    const target = { lat: 33.7290, lon: 73.1010 };
    const local = lonLatToLocal(ORIGIN, target.lon, target.lat);
    const planar = Math.hypot(local.x, local.z);
    const geodesic = distanceMetres(ORIGIN, target);
    expect(Math.abs(planar - geodesic) / geodesic).toBeLessThan(0.002);
  });

  it('uses the spherical metre-per-degree constants', () => {
    expect(metresPerDegreeLat()).toBeCloseTo(111319.49, 1);
    expect(metresPerDegreeLon(33.6937)).toBeCloseTo(92619.5, 0);
  });
});

describe('bearings', () => {
  it('reads north as 0 and east as 90', () => {
    const north = bearingDegrees(ORIGIN, { lat: ORIGIN.lat + 0.01, lon: ORIGIN.lon });
    expect(north).toBeCloseTo(0, 1);
    const east = bearingDegrees(ORIGIN, { lat: ORIGIN.lat, lon: ORIGIN.lon + 0.01 });
    expect(east).toBeCloseTo(90, 1);
  });
});
