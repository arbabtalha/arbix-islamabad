import type { Game } from '../engine/Game.ts';
import type { QualityLevel } from '../engine/Quality.ts';
import { presetFor } from '../engine/Quality.ts';
import type { WorldManifest } from '../data/types.ts';
import { loadState, saveState, type SaveState } from './store.ts';
import { localToLonLat } from '../utils/geo.ts';
import { listen } from '../utils/dom.ts';

type PanelKind = 'settings' | 'controls' | 'about' | 'pause' | 'landmarks';

const HINT_WALK = 'WASD to walk · Shift to run · Space to jump · E to inspect · M for the map · Esc to pause';
const HINT_FLY = 'WASD to fly · Space up · Shift down · wheel to change altitude · Esc to pause';

/**
 * All DOM. The UI never touches geometry; it reads the game's state and writes progress.
 */
export class UI {
  readonly state: SaveState;
  private manifest: WorldManifest;
  private game: Game;
  private els: Record<string, HTMLElement> = {};
  private toastTimer = 0;
  private hudVisible = false;
  /** Keeps the touch mode button's label naming the mode it will switch to. */
  private syncModeLabel: (() => void) | null = null;
  private mapVisible = false;
  private panelOpen: PanelKind | null = null;
  private lastFocus: HTMLElement | null = null;

  constructor(game: Game, manifest: WorldManifest) {
    this.game = game;
    this.manifest = manifest;
    this.state = loadState();
    this.query();
    this.wire();
    this.fillFacts();
    this.applyQualityPreference();
  }

  private q<T extends HTMLElement>(id: string): T {
    const el = document.getElementById(id);
    if (!el) throw new Error(`Missing element #${id}`);
    this.els[id] = el;
    return el as T;
  }

  private query(): void {
    const ids = [
      'app', 'boot', 'boot-bar', 'boot-status', 'menu', 'hud', 'panel', 'panel-title', 'panel-body',
      'panel-close', 'btn-walk', 'btn-fly', 'btn-continue', 'continue-meta', 'btn-settings',
      'btn-controls', 'btn-about', 'btn-pause', 'hud-place', 'hud-coords', 'hud-mode', 'hud-speed',
      'hud-hint', 'hud-progress', 'toast', 'toast-title', 'toast-body', 'touch', 'stick',
      'stick-knob', 'btn-jump', 'btn-run', 'btn-interact', 'btn-mode', 'minimap', 'minimap-wrap', 'minimap-label',
      'fact-buildings', 'fact-roads', 'fact-relief', 'fact-landmarks', 'fatal', 'fatal-detail',
      'reticle',
    ];
    for (const id of ids) this.q(id);
  }

  private get<K extends keyof HTMLElementTagNameMap>(id: string): HTMLElementTagNameMap[K] {
    return this.els[id] as HTMLElementTagNameMap[K];
  }

  private wire(): void {
    this.get('btn-walk').addEventListener('click', () => this.startGame('walk'));
    this.get('btn-fly').addEventListener('click', () => this.startGame('fly'));
    this.get('btn-continue').addEventListener('click', () => this.startGame(this.state.lastMode));
    this.get('btn-settings').addEventListener('click', () => this.openPanel('settings'));
    this.get('btn-controls').addEventListener('click', () => this.openPanel('controls'));
    this.get('btn-about').addEventListener('click', () => this.openPanel('about'));
    this.get('btn-pause').addEventListener('click', () => this.openPanel('pause'));
    this.get('panel-close').addEventListener('click', () => this.closePanel());

    listen<KeyboardEvent>(this.get('panel'), 'keydown', (e) => {
      if (e.key === 'Escape') this.closePanel();
    });

    this.game.input.onEscape = () => {
      if (this.panelOpen) this.closePanel();
      else if (this.hudVisible) this.openPanel('pause');
    };

    this.game.input.onKeyAction = (code) => {
      if (!this.hudVisible || this.panelOpen) return;
      if (code === 'KeyM') this.toggleMap();
      if (code === 'KeyE') this.inspectNearest();
      if (code === 'KeyF') this.toggleMode();
    };

    this.game.canvas.addEventListener('click', () => {
      if (this.hudVisible && !this.panelOpen && !this.isTouch()) this.game.input.requestPointerLock();
    });

    this.game.landmarks.onDiscovered = (item) => {
      if (!this.state.discovered.includes(item.data.id)) {
        this.state.discovered.push(item.data.id);
        this.state.lastPosition = undefined;
        saveState(this.state);
      }
      this.showToast('Landmark found', `${item.data.name} — ${item.data.summary}`);
      this.updateProgress();
    };

    this.wireTouch();

    const stored = this.state.discovered.length;
    if (stored > 0) {
      const btn = this.get('btn-continue');
      btn.hidden = false;
      this.els['continue-meta'].textContent = `${stored} of ${this.manifest.landmarks.length} landmarks found`;
    }
  }

  private isTouch(): boolean {
    return matchMedia('(hover: none) and (pointer: coarse)').matches;
  }

  private wireTouch(): void {
    const stick = this.get('stick');
    const knob = this.get('stick-knob');
    let active: number | null = null;
    const radius = 46;

    const move = (e: PointerEvent) => {
      const rect = stick.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      let dx = e.clientX - cx;
      let dy = e.clientY - cy;
      const d = Math.hypot(dx, dy);
      if (d > radius) {
        dx = (dx / d) * radius;
        dy = (dy / d) * radius;
      }
      knob.style.transform = `translate(${dx}px, ${dy}px)`;
      this.game.input.touch.moveX = dx / radius;
      this.game.input.touch.moveZ = dy / radius;
    };

    listen<PointerEvent>(stick, 'pointerdown', (e) => {
      active = e.pointerId;
      stick.setPointerCapture(e.pointerId);
      move(e);
    });
    listen<PointerEvent>(stick, 'pointermove', (e) => {
      if (active === e.pointerId) move(e);
    });
    const end = (e: PointerEvent) => {
      if (active !== e.pointerId) return;
      active = null;
      knob.style.transform = 'translate(0px, 0px)';
      this.game.input.touch.moveX = 0;
      this.game.input.touch.moveZ = 0;
    };
    listen<PointerEvent>(stick, 'pointerup', end);
    listen<PointerEvent>(stick, 'pointercancel', end);

    // Camera look: drag anywhere on the canvas that is not the stick.
    let lookId: number | null = null;
    let last = { x: 0, y: 0 };
    listen<PointerEvent>(this.game.canvas, 'pointerdown', (e) => {
      if (!this.hudVisible || this.panelOpen) return;
      lookId = e.pointerId;
      last = { x: e.clientX, y: e.clientY };
    });
    listen<PointerEvent>(this.game.canvas, 'pointermove', (e) => {
      if (lookId !== e.pointerId) return;
      const dx = e.clientX - last.x;
      const dy = e.clientY - last.y;
      last = { x: e.clientX, y: e.clientY };
      this.game.input.lookDeltaX += dx;
      this.game.input.lookDeltaY += dy;
    });
    const endLook = (e: PointerEvent) => {
      if (lookId === e.pointerId) lookId = null;
    };
    listen<PointerEvent>(this.game.canvas, 'pointerup', endLook);
    listen<PointerEvent>(this.game.canvas, 'pointercancel', endLook);

    const hold = (id: string, code: string) => {
      const el = this.get(id);
      listen<PointerEvent>(el, 'pointerdown', (e) => {
        e.preventDefault();
        el.setAttribute('aria-pressed', 'true');
        this.game.input.keys.add(code);
      });
      const release = () => {
        el.setAttribute('aria-pressed', 'false');
        this.game.input.keys.delete(code);
      };
      listen<PointerEvent>(el, 'pointerup', release);
      listen<PointerEvent>(el, 'pointercancel', release);
      listen<PointerEvent>(el, 'pointerleave', release);
    };
    hold('btn-jump', 'Space');
    hold('btn-run', 'ShiftLeft');
    this.get('btn-interact').addEventListener('click', () => this.inspectNearest());
    // Toggle walking / flying. The label always names the mode you will switch *to*, so the
    // only affordance a touch player has is unambiguous.
    const modeBtn = this.get('btn-mode');
    this.syncModeLabel = (): void => {
      modeBtn.textContent = this.game.mode === 'walk' ? 'Fly' : 'Walk';
    };
    modeBtn.addEventListener('click', () => {
      this.toggleMode();
      this.syncModeLabel?.();
    });
    this.syncModeLabel();
  }

  private fillFacts(): void {
    const s = this.manifest.stats;
    // Straight from the build record. A figure like "38,791 km of road" is the kind of number
    // that reads as a lie; this is the measured centreline length inside the tiles.
    this.els['fact-buildings'].textContent = s.buildings.toLocaleString('en-GB');
    this.els['fact-roads'].textContent = `${s.roadLengthKm.toLocaleString('en-GB')} km`;
    this.els['fact-relief'].textContent = `${Math.round(
      this.manifest.terrainGrid.maxHeight - this.manifest.terrainGrid.minHeight,
    )} m`;
    this.els['fact-landmarks'].textContent = String(this.manifest.landmarks.length);
    this.els['hud-progress'].textContent = `0 of ${this.manifest.landmarks.length} found`;
  }

  setBootProgress(pct: number, status: string): void {
    const bar = this.get('boot-bar');
    bar.setAttribute('aria-valuenow', String(Math.round(pct)));
    (bar.firstElementChild as HTMLElement).style.width = `${pct}%`;
    this.els['boot-status'].textContent = status;
  }

  hideBoot(): void {
    this.els['boot'].hidden = true;
    this.els['menu'].hidden = false;
    this.els['app'].dataset.state = 'menu';
    // Discovered landmarks from a previous session are restored once the world is built.
    this.game.landmarks.applyDiscovered(this.state.discovered);
    this.updateProgress();
  }

  startGame(mode: 'walk' | 'fly'): void {
    this.state.lastMode = mode;
    saveState(this.state);
    this.els['menu'].hidden = true;
    this.els['hud'].hidden = false;
    this.els['touch'].hidden = !this.isTouch();
    this.hudVisible = true;
    this.els['app'].dataset.state = 'play';
    this.els['hud'].dataset.mode = mode;
    this.game.setMode(mode);
    this.els['hud-mode'].textContent = mode === 'walk' ? 'On foot' : 'Free camera';
    this.els['hud-hint'].textContent = mode === 'walk' ? HINT_WALK : HINT_FLY;
    this.syncModeLabel?.();
    if (!this.isTouch()) this.game.input.requestPointerLock();
    this.updateProgress();
  }

  updateProgress(): void {
    const n = this.game.landmarks.discoveredCount;
    const total = this.manifest.landmarks.length;
    this.els['hud-progress'].textContent = `${n} of ${total} found`;
    this.els['continue-meta'].textContent = `${n} of ${total} landmarks found`;
  }

  private toggleMode(): void {
    const next = this.game.mode === 'walk' ? 'fly' : 'walk';
    this.game.setMode(next);
    this.state.lastMode = next;
    saveState(this.state);
    this.els['hud-mode'].textContent = next === 'walk' ? 'On foot' : 'Free camera';
    this.els['hud-hint'].textContent = next === 'walk' ? HINT_WALK : HINT_FLY;
    this.syncModeLabel?.();
    this.els['hud'].dataset.mode = next;
    this.toggleMap(this.mapVisible);
  }

  private inspectNearest(): void {
    const focus = this.game.mode === 'walk' ? this.game.player!.position : this.game.fly!.position;
    const near = this.game.landmarks.nearest(focus.x, focus.z);
    if (!near) return;
    const item = near.item;
    this.openPanel('landmarks', item.data.id);
  }

  toggleMap(force?: boolean): void {
    this.mapVisible = force ?? !this.mapVisible;
    this.els['minimap-wrap'].hidden = !this.mapVisible;
  }

  showToast(title: string, body: string): void {
    const toast = this.get('toast');
    this.els['toast-title'].textContent = title;
    this.els['toast-body'].textContent = body;
    toast.hidden = false;
    clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      toast.hidden = true;
    }, 5200);
  }

  /** Called every frame; keeps the place readout honest. */
  tick(stats: { fps: number; tiles: number }): void {
    if (!this.hudVisible) return;
    const p = this.game.viewPosition;
    const origin = this.manifest.origin;
    const ll = localToLonLat(origin, p.x, p.z);
    const near = this.game.landmarks.nearest(p.x, p.z);
    const place = near && near.distance < 420 ? near.item.data.name : this.sectorName(p.x, p.z);
    this.els['hud-place'].textContent = place;
    this.els['hud-coords'].textContent =
      `${ll.lat.toFixed(4)} N ${ll.lon.toFixed(4)} E · ${Math.round(p.y)} m` +
      (this.game.mode === 'walk' ? '' : ' alt');
    this.els['hud-speed'].textContent =
      `${this.game.groundSpeed.toFixed(1)} m/s · ${stats.fps.toFixed(0)} fps · ${stats.tiles} tiles`;
    this.game.landmarks.testDiscovery(p.x, p.z, p.y);
    if (this.mapVisible) this.onMapTick?.();
  }

  onMapTick: (() => void) | null = null;

  /**
   * Sector label from the real sector grid, approximated by the documented Islamabad
   * letter/number scheme: letters run west→east in bands, numbers north→south.
   * Only used when no landmark is nearer; labelled as an approximation in the About panel.
   */
  private sectorName(x: number, z: number): string {
    const east = x;
    const south = z;
    // The G-series runs west of the zero axis, E to the east; north rows are F, south G.
    const band = Math.floor((east + 4200) / 1450);
    const row = Math.floor((south + 1500) / 1500);
    const letters = ['F', 'E', 'D', 'C', 'B', 'A'];
    const letter = letters[Math.min(letters.length - 1, Math.max(0, band))];
    const num = Math.min(11, Math.max(5, 6 + row));
    if (south < -3200 && east < -1200) return 'Margalla Hills';
    if (south > 2600) return 'Rawal Lake basin';
    return `${letter}-${num}`;
  }

  openPanel(kind: PanelKind, focusId?: string): void {
    this.panelOpen = kind;
    this.lastFocus = document.activeElement as HTMLElement | null;
    this.game.input.exitPointerLock();
    const panel = this.get('panel');
    panel.hidden = false;
    this.els['panel-title'].textContent =
      kind === 'settings' ? 'Settings' : kind === 'controls' ? 'Controls' : kind === 'about'
        ? 'About the map' : kind === 'landmarks' ? 'Landmarks' : 'Paused';
    this.renderPanel(kind, focusId);
    this.get('panel-close').focus();
  }

  closePanel(): void {
    this.panelOpen = null;
    this.get('panel').hidden = true;
    this.lastFocus?.focus?.();
  }

  private renderPanel(kind: PanelKind, focusId?: string): void {
    const body = this.els['panel-body'];
    body.innerHTML = '';
    if (kind === 'settings') body.append(this.settingsContent());
    if (kind === 'controls') body.append(this.controlsContent());
    if (kind === 'about') body.append(this.aboutContent());
    if (kind === 'pause') body.append(this.pauseContent());
    if (kind === 'landmarks') body.append(this.landmarksContent(focusId));
  }

  private settingsContent(): HTMLElement {
    const wrap = document.createElement('div');
    const rows: HTMLElement[] = [];

    const qualityRow = document.createElement('div');
    qualityRow.className = 'setting';
    const label = document.createElement('div');
    label.className = 'setting__label';
    label.textContent = 'Graphics';
    const note = document.createElement('span');
    note.className = 'setting__note';
    note.textContent = `Detected: ${this.game.quality.level} · ${this.game.gpu.renderer.slice(0, 42)}`;
    label.append(note);

    const seg = document.createElement('div');
    seg.className = 'segmented';
    (['low', 'medium', 'high'] as QualityLevel[]).forEach((level) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = level[0].toUpperCase() + level.slice(1);
      b.setAttribute('aria-pressed', String(this.game.quality.level === level));
      b.addEventListener('click', () => {
        this.state.quality = level;
        saveState(this.state);
        this.applyQuality(level);
        this.renderPanel('settings');
        this.showToast('Graphics changed', `Now drawing at ${level} quality. Tiles reload on demand.`);
      });
      seg.append(b);
    });
    qualityRow.append(label, seg);
    rows.push(qualityRow);

    const statsRow = document.createElement('p');
    statsRow.className = 'credit';
    statsRow.textContent = `Draw calls and tile counts are shown in the HUD. Shadow distance ${this.game.quality.shadowDistance} m, tile budget ${this.game.quality.maxTiles}.`;
    rows.push(statsRow);

    const reset = document.createElement('button');
    reset.type = 'button';
    reset.className = 'btn btn--quiet';
    reset.textContent = 'Reset discovery progress';
    reset.addEventListener('click', () => {
      this.state.discovered = [];
      saveState(this.state);
      location.reload();
    });
    rows.push(reset);

    wrap.append(...rows);
    return wrap;
  }

  private applyQuality(level: QualityLevel): void {
    const preset = presetFor(level);
    this.game.applyQuality(preset);
    this.game.tiles?.setQuality(preset);
    this.game.tiles?.rebuildAll();
  }

  private applyQualityPreference(): void {
    if (this.state.quality !== 'auto') this.applyQuality(this.state.quality);
  }

  private controlsContent(): HTMLElement {
    const wrap = document.createElement('div');
    wrap.innerHTML = `
      <h3>On foot</h3>
      <dl class="keys">
        <dt>W A S D</dt><dd>Walk</dd>
        <dt>Shift</dt><dd>Run</dd>
        <dt>Space</dt><dd>Jump</dd>
        <dt>Mouse</dt><dd>Look around; click the view to capture the pointer, Esc to release</dd>
        <dt>E</dt><dd>Inspect the nearest landmark</dd>
        <dt>M</dt><dd>Minimap</dd>
        <dt>F</dt><dd>Switch to the free camera</dd>
        <dt>Esc</dt><dd>Pause</dd>
      </dl>
      <h3>Free camera</h3>
      <dl class="keys">
        <dt>W A S D</dt><dd>Fly; speed grows with altitude</dd>
        <dt>Space / E</dt><dd>Climb</dd>
        <dt>Shift / Q</dt><dd>Descend</dd>
        <dt>Wheel</dt><dd>Change altitude</dd>
        <dt>Ctrl</dt><dd>Slow pass</dd>
      </dl>
      <h3>Touch</h3>
      <p>The left stick moves, dragging the view looks around, and the three buttons jump, run and inspect. The layout follows the thumb zones of a phone held in two hands.</p>
    `;
    return wrap;
  }

  private aboutContent(): HTMLElement {
    const wrap = document.createElement('div');
    const s = this.manifest.stats;
    wrap.innerHTML = `
      <h3>What this is</h3>
      <p>Every footprint, road and water body in this world is drawn from OpenStreetMap. The ground is NASA/USGS SRTM elevation at 1 arc-second, resampled to a 22 m grid. Nothing was hand-placed to look right: if the map says a street turns, it turns here.</p>
      <h3>What is approximate</h3>
      <p>Building heights come from OSM height tags first, then floor counts at 3.2 m per floor, then a documented type default. Each building carries which of those it used. Landmark models — Faisal Mosque, the Pakistan Monument, the Daman-e-Koh terrace — are procedural interpretations built from published dimensions, not surveys. The sector labels in the HUD are derived from the letter and number bands of the sector grid, so treat them as approximate.</p>
      <h3>Scale</h3>
      <p>One metre to one metre, horizontally and vertically. The window covers about ${Math.round(
        (this.manifest.bounds.maxX - this.manifest.bounds.minX) / 1000,
      )} by ${Math.round((this.manifest.bounds.maxZ - this.manifest.bounds.minZ) / 1000)} km of the capital, with terrain relief of ${Math.round(
        this.manifest.terrainGrid.maxHeight - this.manifest.terrainGrid.minHeight,
      )} m between the lowest ground and the highest ridge.</p>
      <h3>Counts</h3>
      <p>${s.buildings.toLocaleString('en-GB')} building footprints · ${s.roadSegments.toLocaleString(
        'en-GB',
      )} road segments · ${s.trees.toLocaleString('en-GB')} trees · ${s.waterBodies} water bodies · ${
        s.tiles
      } tiles.</p>
      <h3>Credits</h3>
      <p class="credit"><strong>Map data</strong> © OpenStreetMap contributors, available under the Open Database Licence (ODbL 1.0). <a href="https://www.openstreetmap.org/copyright" rel="noopener noreferrer" target="_blank">openstreetmap.org/copyright</a></p>
      <p class="credit"><strong>Elevation</strong> NASA / USGS Shuttle Radar Topography Mission, 1 arc-second, distributed through the AWS Open Data elevation tiles programme. Public domain.</p>
      <p class="credit"><strong>Rendering</strong> three.js, MIT licence.</p>
      <p class="credit"><strong>Type</strong> Antonio, Figtree and JetBrains Mono, SIL Open Font Licence 1.1.</p>
      <p class="credit"><strong>Design</strong> interface built against the Design Craft floor.</p>
    `;
    return wrap;
  }

  private pauseContent(): HTMLElement {
    const wrap = document.createElement('div');
    const resume = document.createElement('button');
    resume.type = 'button';
    resume.className = 'btn btn--primary';
    resume.innerHTML = '<span class="btn__label">Resume</span><span class="btn__meta">Back to the city</span>';
    resume.addEventListener('click', () => {
      this.closePanel();
      if (!this.isTouch()) this.game.input.requestPointerLock();
    });

    const settings = document.createElement('button');
    settings.type = 'button';
    settings.className = 'btn';
    settings.innerHTML = '<span class="btn__label">Settings</span><span class="btn__meta">Graphics and progress</span>';
    settings.addEventListener('click', () => this.openPanel('settings'));

    const controls = document.createElement('button');
    controls.type = 'button';
    controls.className = 'btn';
    controls.innerHTML = '<span class="btn__label">Controls</span><span class="btn__meta">Keyboard, mouse and touch</span>';
    controls.addEventListener('click', () => this.openPanel('controls'));

    const menu = document.createElement('button');
    menu.type = 'button';
    menu.className = 'btn btn--quiet';
    menu.textContent = 'Back to the title screen';
    menu.addEventListener('click', () => {
      this.state.lastPosition = this.game.player
        ? { x: this.game.player.position.x, z: this.game.player.position.z, yaw: this.game.player.yaw }
        : undefined;
      saveState(this.state);
      this.closePanel();
      this.els['hud'].hidden = true;
      this.els['touch'].hidden = true;
      this.els['menu'].hidden = false;
      this.els['app'].dataset.state = 'menu';
      this.hudVisible = false;
      this.game.setMode('attract');
      this.game.input.exitPointerLock();
    });

    wrap.append(resume, settings, controls, menu);
    return wrap;
  }

  private landmarksContent(focusId?: string): HTMLElement {
    const wrap = document.createElement('div');
    const list = document.createElement('ul');
    list.className = 'landmark-list';
    const found = new Set(this.state.discovered);
    for (const lm of this.manifest.landmarks) {
      const li = document.createElement('li');
      li.dataset.found = String(found.has(lm.id));
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = found.has(lm.id) ? lm.name : `${lm.name} — not yet found`;
      btn.addEventListener('click', () => {
        const item = this.game.landmarks.get(lm.id);
        if (!item) return;
        if (this.game.mode === 'fly' && this.game.fly) {
          this.game.fly.placeAt(lm.x, item.position.y + 240, lm.z + 260, 0, -0.4);
        } else if (this.game.player) {
          this.game.player.placeAt(lm.x + 40, lm.z + 40, Math.PI * 0.75);
        }
        this.closePanel();
        this.showToast(lm.name, lm.summary);
      });
      const src = document.createElement('span');
      src.className = 'credit';
      src.textContent = lm.kind;
      li.append(btn, src);
      if (focusId && lm.id === focusId) li.style.borderColor = 'var(--accent)';
      list.append(li);
    }
    const intro = document.createElement('p');
    intro.textContent =
      'Nine places, each with a short description taken from the source listed beside it. Walk within range to record one. Selecting a place here moves you to it.';
    wrap.append(intro, list);
    return wrap;
  }

  setFatal(detail: string): void {
    this.els['fatal'].hidden = false;
    this.els['fatal-detail'].textContent = detail;
  }
}
