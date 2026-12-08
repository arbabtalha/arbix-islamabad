/**
 * Geographic helpers shared by the runtime (and mirrored, in Python, by the pipeline).
 * The local frame is metres: +x east, +z south, origin at manifest.origin.
 */

export const EARTH_RADIUS_M = 6378137;

export interface LatLon {
  lat: number;
  lon: number;
}

/** Metres per degree of longitude at a latitude. */
export function metresPerDegreeLon(lat: number): number {
  return (Math.PI / 180) * EARTH_RADIUS_M * Math.cos((lat * Math.PI) / 180);
}

/** Metres per degree of latitude (spherical approximation, agreement with UTM < 0.3% at this latitude). */
export function metresPerDegreeLat(): number {
  return (Math.PI / 180) * EARTH_RADIUS_M;
}

/**
 * Equirectangular projection about the origin.
 * Deliberately chosen over a full UTM transform in the browser: the play radius is ~8 km,
 * where the scale error is far below the terrain sampling resolution, and it keeps the
 * runtime dependency-free. The pipeline uses EPSG:32643 and reports the deviation.
 */
export function lonLatToLocal(origin: LatLon, lon: number, lat: number): { x: number; z: number } {
  const x = (lon - origin.lon) * metresPerDegreeLon(origin.lat);
  const z = -(lat - origin.lat) * metresPerDegreeLat();
  return { x, z };
}

export function localToLonLat(origin: LatLon, x: number, z: number): LatLon {
  const lon = origin.lon + x / metresPerDegreeLon(origin.lat);
  const lat = origin.lat - z / metresPerDegreeLat();
  return { lat, lon };
}

/** Great-circle distance in metres. */
export function distanceMetres(a: LatLon, b: LatLon): number {
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLon = ((b.lon - a.lon) * Math.PI) / 180;
  const lat1 = (a.lat * Math.PI) / 180;
  const lat2 = (b.lat * Math.PI) / 180;
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Bearing in degrees (0 = north, clockwise). */
export function bearingDegrees(from: LatLon, to: LatLon): number {
  const lat1 = (from.lat * Math.PI) / 180;
  const lat2 = (to.lat * Math.PI) / 180;
  const dLon = ((to.lon - from.lon) * Math.PI) / 180;
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return (Math.atan2(y, x) * 180) / Math.PI;
}
