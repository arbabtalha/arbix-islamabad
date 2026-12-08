import '@fontsource-variable/antonio/index.css';
import '@fontsource-variable/figtree/index.css';
import '@fontsource/jetbrains-mono/400.css';
import './styles/app.css';

import { Game } from './engine/Game.ts';
import { UI } from './ui/UI.ts';
import { Minimap } from './ui/Minimap.ts';
import { loadContextTerrain, loadManifest, loadTerrainData } from './data/world.ts';

/**
 * Boot sequence, in the order the player experiences it:
 *   manifest → renderer → terrain → tiles around the start point → menu.
 * Each step reports into the boot bar so a slow connection shows honest progress rather than
 * a spinner that means nothing.
 */

async function main(): Promise<void> {
  const canvas = document.getElementById('world') as HTMLCanvasElement | null;
  if (!canvas) throw new Error('canvas missing');

  // Probe on a throwaway canvas: a canvas can only ever hand out one context, so probing the
  // real one would leave three.js with a dead context.
  const probeCanvas = document.createElement('canvas');
  probeCanvas.width = 8;
  probeCanvas.height = 8;
  const probe = probeCanvas.getContext('webgl2');
  if (!probe) {
    document.getElementById('fatal')!.hidden = false;
    (document.getElementById('fatal-detail') as HTMLElement).textContent =
      'This browser could not create a WebGL 2 context. Try a recent Chrome, Edge, Firefox or Safari, and check that hardware acceleration is enabled.';
    document.getElementById('boot')!.hidden = true;
    return;
  }
  probe.getExtension('WEBGL_lose_context')?.loseContext();

  const game = new Game(canvas);

  // UI needs a manifest for its copy, so fetch it before constructing the UI.
  const bootStatus = (pct: number, text: string): void => {
    const bar = document.getElementById('boot-bar');
    const status = document.getElementById('boot-status');
    if (bar) {
      bar.setAttribute('aria-valuenow', String(Math.round(pct)));
      (bar.firstElementChild as HTMLElement).style.width = `${pct}%`;
    }
    if (status) status.textContent = text;
  };

  bootStatus(6, 'Reading terrain and footprints');
  let manifest;
  try {
    manifest = await loadManifest();
  } catch (err) {
    bootStatus(100, 'World data is missing');
    document.getElementById('fatal')!.hidden = false;
    (document.getElementById('fatal-detail') as HTMLElement).textContent =
      'The processed world data could not be loaded. If you are the site owner, run the data pipeline (see docs/DATA_SOURCES.md) and redeploy.';
    console.error(err);
    return;
  }

  bootStatus(28, 'Reading the elevation grid');
  const [terrain, context] = await Promise.all([loadTerrainData(), loadContextTerrain()]);

  bootStatus(46, 'Building the ground');
  const ui = new UI(game, manifest);
  game.boot(manifest, terrain, context);

  bootStatus(72, 'Loading the city around Faisal Mosque');
  // Give the tile manager a couple of frames at the start point before showing the menu.
  await new Promise((r) => setTimeout(r, 60));
  const minimapCanvas = document.getElementById('minimap') as HTMLCanvasElement;
  const minimap = new Minimap(minimapCanvas, manifest, game, terrain);

  bootStatus(100, 'Ready');
  await new Promise((r) => requestAnimationFrame(() => r(null)));
  ui.hideBoot();

  let acc = 0;
  game.onFrame = (stats) => {
    acc++;
    if (acc % 6 === 0) ui.tick({ fps: stats.fps, tiles: stats.tiles });
    if (acc % 4 === 0) {
      const wrap = document.getElementById('minimap-wrap');
      if (wrap && !wrap.hidden) minimap.draw();
    }
  };

  // Expose a small handle for automated smoke tests; harmless in production.
  (window as unknown as { __cipher?: unknown }).__cipher = {
    game,
    ui,
    manifest,
    ready: true,
  };
  document.getElementById('app')!.dataset.ready = 'true';
}

main().catch((err) => {
  console.error(err);
  const fatal = document.getElementById('fatal');
  if (fatal) {
    fatal.hidden = false;
    (document.getElementById('fatal-detail') as HTMLElement).textContent = String(err);
  }
});
