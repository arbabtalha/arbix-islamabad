/**
 * Keyboard, pointer and touch input.
 *
 * Pointer lock is requested only from a real gesture and released on Escape, so a player is
 * never trapped. Gameplay keys never scroll the page while the canvas has focus.
 */

export interface TouchState {
  moveX: number;
  moveZ: number;
  lookX: number;
  lookY: number;
}

const MOVE_KEYS = new Set([
  'KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'ShiftLeft', 'ShiftRight', 'Space', 'KeyE', 'KeyM', 'KeyF', 'KeyV', 'Escape', 'Tab',
]);

export class Input {
  readonly keys = new Set<string>();
  pointerLocked = false;
  lookDeltaX = 0;
  lookDeltaY = 0;
  wheelDelta = 0;
  readonly touch: TouchState = { moveX: 0, moveZ: 0, lookX: 0, lookY: 0 };
  onEscape: (() => void) | null = null;
  onKeyAction: ((code: string) => void) | null = null;

  private el: HTMLElement;
  private dragging = false;
  private lastPointer = { x: 0, y: 0 };
  private disposers: (() => void)[] = [];

  constructor(el: HTMLElement) {
    this.el = el;
    this.bind();
  }

  private on<E extends Event>(target: EventTarget, type: string, fn: (e: E) => void, opts?: AddEventListenerOptions): void {
    target.addEventListener(type, fn as EventListener, opts);
    this.disposers.push(() => target.removeEventListener(type, fn as EventListener, opts));
  }

  private bind(): void {
    this.on<KeyboardEvent>(window, 'keydown', (e) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      this.keys.add(e.code);
      if (MOVE_KEYS.has(e.code) && (this.pointerLocked || document.activeElement === document.body)) {
        e.preventDefault();
      }
      if (e.code === 'Escape') {
        this.onEscape?.();
        return;
      }
      if (!e.repeat) this.onKeyAction?.(e.code);
    });
    this.on<KeyboardEvent>(window, 'keyup', (e) => {
      this.keys.delete(e.code);
    });
    this.on(window, 'blur', () => {
      this.keys.clear();
      this.touch.moveX = 0;
      this.touch.moveZ = 0;
    });

    this.on<Event>(document, 'pointerlockchange', () => {
      this.pointerLocked = document.pointerLockElement === this.el;
    });
    this.on<MouseEvent>(this.el, 'mousedown', (e) => {
      if (this.pointerLocked) return;
      this.dragging = true;
      this.lastPointer = { x: e.clientX, y: e.clientY };
    });
    this.on<MouseEvent>(window, 'mouseup', () => { this.dragging = false; });
    this.on<MouseEvent>(this.el, 'mousemove', (e) => {
      if (this.pointerLocked) {
        this.lookDeltaX += e.movementX;
        this.lookDeltaY += e.movementY;
      } else if (this.dragging) {
        this.lookDeltaX += e.clientX - this.lastPointer.x;
        this.lookDeltaY += e.clientY - this.lastPointer.y;
        this.lastPointer = { x: e.clientX, y: e.clientY };
      }
    });
    this.on<MouseEvent>(this.el, 'contextmenu', (e) => e.preventDefault());
    this.on<WheelEvent>(this.el, 'wheel', (e) => {
      this.wheelDelta += e.deltaY;
      e.preventDefault();
    }, { passive: false });
  }

  requestPointerLock(): void {
    if (document.pointerLockElement === this.el) return;
    const p = this.el.requestPointerLock?.({ unadjustedMovement: false } as PointerLockOptions);
    if (p && typeof (p as Promise<void>).catch === 'function') (p as Promise<void>).catch(() => undefined);
  }

  exitPointerLock(): void {
    if (document.pointerLockElement === this.el) document.exitPointerLock();
  }

  consumeLook(): { x: number; y: number } {
    const out = { x: this.lookDeltaX, y: this.lookDeltaY };
    this.lookDeltaX = 0;
    this.lookDeltaY = 0;
    return out;
  }

  consumeWheel(): number {
    const w = this.wheelDelta;
    this.wheelDelta = 0;
    return w;
  }

  /** Movement intent in local axes: x right, z forward-negative. */
  moveAxis(): { x: number; z: number; run: boolean; jump: boolean } {
    let x = 0;
    let z = 0;
    if (this.keys.has('KeyW') || this.keys.has('ArrowUp')) z -= 1;
    if (this.keys.has('KeyS') || this.keys.has('ArrowDown')) z += 1;
    if (this.keys.has('KeyA') || this.keys.has('ArrowLeft')) x -= 1;
    if (this.keys.has('KeyD') || this.keys.has('ArrowRight')) x += 1;
    if (this.touch.moveX || this.touch.moveZ) {
      x += this.touch.moveX;
      z += this.touch.moveZ;
    }
    const len = Math.hypot(x, z);
    if (len > 1) { x /= len; z /= len; }
    return {
      x,
      z,
      run: this.keys.has('ShiftLeft') || this.keys.has('ShiftRight'),
      jump: this.keys.has('Space'),
    };
  }

  dispose(): void {
    for (const d of this.disposers) d();
    this.disposers = [];
  }
}
