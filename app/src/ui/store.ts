/**
 * Progress and preferences persistence.
 * One localStorage key, versioned, defensive: a corrupt or unavailable store degrades to a
 * fresh session rather than throwing.
 */

const KEY = 'cipher-islamabad-3d:v1';

export interface SaveState {
  version: 1;
  discovered: string[];
  lastMode: 'walk' | 'fly';
  quality: 'low' | 'medium' | 'high' | 'auto';
  lastPosition?: { x: number; z: number; yaw: number };
  visitedAt?: string;
}

const DEFAULT_STATE: SaveState = {
  version: 1,
  discovered: [],
  lastMode: 'walk',
  quality: 'auto',
};

export function loadState(): SaveState {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { ...DEFAULT_STATE };
    const parsed = JSON.parse(raw) as Partial<SaveState>;
    if (parsed.version !== 1) return { ...DEFAULT_STATE };
    return {
      ...DEFAULT_STATE,
      ...parsed,
      discovered: Array.isArray(parsed.discovered) ? parsed.discovered.filter((d) => typeof d === 'string') : [],
    };
  } catch {
    return { ...DEFAULT_STATE };
  }
}

export function saveState(state: SaveState): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(state));
  } catch {
    /* private mode or quota: progress simply does not persist */
  }
}

export function clearState(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* nothing to do */
  }
}
