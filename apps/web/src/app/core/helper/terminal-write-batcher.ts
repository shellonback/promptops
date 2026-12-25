import type { Terminal } from '@xterm/xterm';

/**
 * Coalesces a PTY's live output into ONE `write()` per frame.
 *
 * The channel delivers output in small, dense chunks (a streaming TUI sends
 * dozens per frame): one write per chunk means one parse and one scheduled
 * render per chunk, and text scrolls in jerks. Here chunks pile up and go out
 * together on the next frame.
 *
 * Hidden pane (inactive tab, `visibility:hidden`): xterm would keep parsing
 * and drawing through WebGL for nothing. Output stays queued and is released
 * when the pane is visible again, or right away past `MAX_PENDING`, so memory
 * cannot grow without bound.
 *
 * Minimized or hidden window (`document.hidden`): same thing. Nobody is
 * looking at the terminal, so parsing and drawing wait until it is back in
 * view (`visibilitychange`), which flushes the queue right away without
 * waiting for the timer, throttled by the browser while the window is hidden.
 *
 * Pacing: the WebGL renderer redraws and presents the WHOLE canvas at every
 * write, even for the few bytes of a working agent's spinner. GPU cost follows
 * the number of writes, not the bytes. After a pause the first chunk goes out on
 * the next frame; the following ones keep a minimum distance (`writeGap`):
 * streamed text comes in tiny chunks too, so the focused terminal stays smooth
 * and only the others save work, where the GPU is the bottleneck. While the user
 * types or scrolls there is no wait, not even a frame: xterm already coalesces
 * its draws, one more rAF would only delay the echo.
 *
 * Schedulers run outside the Angular zone (`runOutside`): a rAF inside the
 * zone would trigger change detection on every frame of output.
 */
const MAX_PENDING = 2 * 1024 * 1024;
const HIDDEN_RECHECK_MS = 250;
/** rAF does not run while the window is minimized: a timer guarantees the flush. */
const FALLBACK_MS = 50;
/** A few bytes in a terminal without focus, Windows and Linux (~10 per second). */
const SMALL_GAP_MS = 100;
/** Minimum distance between two writes in every other case (~30 per second). */
const SMOOTH_GAP_MS = 33;
/** From this queued size on, output counts as bulk. */
const BULK_SIZE = 2048;
/** For this long after user input no distance applies. */
const INPUT_GRACE_MS = 500;

/** Minimum distance between two writes; 0 = one per frame. */
export function writeGap(os: string | undefined, focused: boolean, small: boolean): number {
  if (os === 'darwin') return focused ? 0 : SMOOTH_GAP_MS;
  return focused || !small ? SMOOTH_GAP_MS : SMALL_GAP_MS;
}

export interface TerminalWriteBatcher {
  write(data: string): void;
  /** Writes what is queued right away (before replay/resize/dispose). */
  flush(): void;
  dispose(): void;
}

export function createTerminalWriteBatcher(
  xterm: Terminal,
  opts: {
    /** Pane element: while it is not visible, output stays queued. */
    element?: () => HTMLElement | null | undefined;
    runOutside?: (fn: () => void) => void;
    /** Direct writes, no queue (the previous behavior). */
    passthrough?: boolean;
  } = {},
): TerminalWriteBatcher {
  const run = opts.runOutside ?? ((fn: () => void) => fn());
  let pending: string[] = [];
  let pendingSize = 0;
  let raf: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  /** Wait for the minimum distance: kept apart so it can be cut short. */
  let gapTimer: ReturnType<typeof setTimeout> | null = null;
  let gapIsSmall = false;
  let lastWriteAt = -Infinity;
  let lastInputAt = -Infinity;

  const cancel = () => {
    if (raf !== null) { cancelAnimationFrame(raf); raf = null; }
    if (timer !== null) { clearTimeout(timer); timer = null; }
    if (gapTimer !== null) { clearTimeout(gapTimer); gapTimer = null; }
  };

  const isHidden = (): boolean => {
    if (typeof document !== 'undefined' && document.hidden) return true;
    const el = opts.element?.();
    if (!el) return false;
    const anyEl = el as HTMLElement & { checkVisibility?: (o?: object) => boolean };
    if (typeof anyEl.checkVisibility === 'function') {
      return !anyEl.checkVisibility({ visibilityProperty: true });
    }
    return getComputedStyle(el).visibility === 'hidden';
  };

  const isFocused = (): boolean => {
    const el = opts.element?.();
    return !!el && document.hasFocus() && el.contains(document.activeElement);
  };

  const flush = () => {
    cancel();
    if (disposed || pending.length === 0) return;
    const data = pending.length === 1 ? pending[0] : pending.join('');
    pending = [];
    pendingSize = 0;
    lastWriteAt = Date.now();
    try { xterm.write(data); } catch { /* terminal already disposed */ }
  };

  const tick = () => {
    cancel();
    if (disposed || pending.length === 0) return;
    if (pendingSize < MAX_PENDING && isHidden()) {
      run(() => { timer = setTimeout(tick, HIDDEN_RECHECK_MS); });
      return;
    }
    flush();
  };

  const nextFrame = () => {
    raf = requestAnimationFrame(tick);
    timer = setTimeout(tick, FALLBACK_MS);
  };

  const schedule = () => {
    if (Date.now() - lastInputAt < INPUT_GRACE_MS) { tick(); return; }
    if (raf !== null || timer !== null) return;
    const now = Date.now();
    const small = pendingSize < BULK_SIZE;
    if (gapTimer !== null) {
      // Already waiting: reschedule only if it now has to go out sooner.
      if (!gapIsSmall || small) return;
      clearTimeout(gapTimer);
      gapTimer = null;
    }
    const os = (window as { __PROMPTOPS_OS__?: string }).__PROMPTOPS_OS__;
    const gap = writeGap(os, isFocused(), small);
    const wait = Math.min(gap, lastWriteAt + gap - now);
    run(() => {
      if (wait <= 0) { nextFrame(); return; }
      gapIsSmall = small;
      gapTimer = setTimeout(() => { gapTimer = null; nextFrame(); }, wait);
    });
  };

  // Keys, paste, wheel and mouse forwarded to the PTY: what comes back right
  // after is the reply to the user. The waiting queue goes out right away too.
  const onInput = () => {
    lastInputAt = Date.now();
    if (pending.length > 0) schedule();
  };
  const inputSubs = opts.passthrough ? [] : [xterm.onData?.(onInput), xterm.onBinary?.(onInput)];

  const onVisibility = () => {
    if (!document.hidden && pending.length > 0) tick();
  };
  if (!opts.passthrough && typeof document !== 'undefined') {
    run(() => document.addEventListener('visibilitychange', onVisibility));
  }

  return {
    write(data: string) {
      if (disposed || !data) return;
      if (opts.passthrough) { try { xterm.write(data); } catch { /* disposed */ } return; }
      pending.push(data);
      pendingSize += data.length;
      if (pendingSize >= MAX_PENDING) { flush(); return; }
      schedule();
    },
    flush,
    dispose() {
      cancel();
      for (const sub of inputSubs) sub?.dispose();
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
      disposed = true;
      pending = [];
      pendingSize = 0;
    },
  };
}
