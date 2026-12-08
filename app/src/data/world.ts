import type { BuildingFeature, TerrainData, TileData, WorldManifest } from './types.ts';

/**
 * Pull-based access to the processed world.
 * The manifest is committed (it is small); tiles and the terrain grid are fetched on demand
 * from the same relative base, so the game works under any GitHub Pages project path.
 */

const cache = new Map<string, Promise<unknown>>();

export function assetUrl(path: string): string {
  const base = import.meta.env.BASE_URL || '/';
  return `${base.replace(/\/$/, '')}/${path.replace(/^\//, '')}`;
}

async function fetchJson<T>(path: string): Promise<T> {
  const key = path;
  const hit = cache.get(key);
  if (hit) return hit as Promise<T>;
  const task = (async () => {
    const res = await fetch(assetUrl(path), { cache: 'force-cache' });
    if (!res.ok) throw new Error(`Failed to load ${path}: HTTP ${res.status}`);
    return (await res.json()) as T;
  })();
  cache.set(key, task);
  try {
    return await task;
  } catch (err) {
    cache.delete(key);
    throw err;
  }
}

let manifestPromise: Promise<WorldManifest> | null = null;

export function loadManifest(): Promise<WorldManifest> {
  if (!manifestPromise) manifestPromise = fetchJson<WorldManifest>('data/manifest.json');
  return manifestPromise;
}

export function loadTile(id: string): Promise<TileData> {
  return fetchJson<TileData>(`data/tiles/${id}.json`);
}

export function loadTerrainData(): Promise<TerrainData> {
  return fetchJson<TerrainData>('data/terrain.json');
}

export function loadContextTerrain(): Promise<TerrainData> {
  return fetchJson<TerrainData>('data/context.json');
}

export type { TerrainData, TileData, WorldManifest, BuildingFeature };
