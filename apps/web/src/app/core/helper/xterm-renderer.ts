import type { IDisposable, Terminal } from '@xterm/xterm';
import { WebglAddon } from '@xterm/addon-webgl';
import { Unicode11Addon } from '@xterm/addon-unicode11';

/** Terminal performance toggles, resolved from the user's UI preferences. */
export interface TerminalPerfPrefs {
  /** WebGL GPU renderer (vs the slower DOM renderer). */
  gpu: boolean;
  /** File/URL link detection on output (regex per chunk). */
  links: boolean;
  /** Blinking cursor (continuous repaint). */
  cursorBlink: boolean;
}

/**
 * Read the terminal performance toggles published by UiPreferencesService on
 * `window.__PO_UI_PREFS__`. Every flag defaults to ON (`true`) when unset, so a
 * missing/older preferences object keeps the full-featured behavior.
 */
export function readTerminalPerfPrefs(): TerminalPerfPrefs {
  const p = (window as any).__PO_UI_PREFS__ ?? {};
  return {
    gpu: p.terminal_gpu_acceleration !== false,
    links: p.terminal_link_detection !== false,
    cursorBlink: p.terminal_cursor_blink !== false,
  };
}

/**
 * Attach the WebGL renderer to an xterm instance.
 *
 * The default DOM renderer repaints per-keystroke and lags visibly on Windows
 * (no fast compositing as on macOS), so typing into a busy terminal stutters
 * and feels like keystrokes are being dropped. WebGL offloads the grid to the
 * GPU and removes that bottleneck.
 *
 * Must be called AFTER `xterm.open()` — the addon needs a live DOM element to
 * acquire a WebGL context. On context loss or init failure we dispose and let
 * xterm silently fall back to its built-in DOM renderer, so a missing/blocked
 * WebGL context never breaks the terminal.
 */
export function attachWebglRenderer(xterm: Terminal): void {
  if (idleWebgl.delete(xterm) && webglAddons.has(xterm)) return;
  // Contexts almost used up: terminals nobody is watching give theirs up first.
  for (const idle of idleWebgl) {
    if (webglTerminals.size < MAX_WEBGL_CONTEXTS) break;
    releaseWebglRenderer(idle);
  }
  webglTerminals.add(xterm);
  if (!cleanupHooked.has(xterm)) {
    cleanupHooked.add(xterm);
    try {
      xterm.loadAddon({ activate() { /* noop */ }, dispose() { webglTerminals.delete(xterm); idleWebgl.delete(xterm); } });
    } catch { /* terminal already disposed */ }
  }
  tryAttachWebgl(xterm, 3);
}

/**
 * Opens the terminal directly with the WebGL renderer.
 *
 * On its own `open()` creates the DOM renderer first, which injects its styles
 * into the document and measures the characters: two recalculations of the whole
 * page per terminal, thrown away a moment later (measured: ~215 ms out of the
 * ~370 of the first opening of a session with 4 terminals). An addon loaded
 * BEFORE `open()` activates itself during the opening and xterm skips the DOM
 * renderer.
 *
 * Without WebGL the usual path stays: open with the DOM renderer.
 */
export function openTerminal(xterm: Terminal, container: HTMLElement, gpu: boolean): void {
  if (!gpu || !webgl2Available()) {
    xterm.open(container);
    if (gpu) attachWebglRenderer(xterm);
    return;
  }
  attachWebglRenderer(xterm);
  xterm.open(container);
  const addon = webglAddons.get(xterm) as (WebglAddon & { _renderer?: unknown }) | undefined;
  // Context denied right now: xterm has already fallen back to the DOM renderer.
  if (addon && !addon._renderer) releaseWebglRenderer(xterm);
}

let webgl2Supported: boolean | null = null;
/** Tried only once; the probe context is given back right away. */
function webgl2Available(): boolean {
  if (webgl2Supported === null) {
    try {
      const gl = document.createElement('canvas').getContext('webgl2');
      webgl2Supported = !!gl;
      gl?.getExtension('WEBGL_lose_context')?.loseContext();
    } catch {
      webgl2Supported = false;
    }
  }
  return webgl2Supported;
}

/**
 * Frees the WebGL context of a parked terminal: the webview grants about
 * fifteen in total. `attachWebglRenderer` takes it back.
 */
export function releaseWebglRenderer(xterm: Terminal): void {
  idleWebgl.delete(xterm);
  webglTerminals.delete(xterm);
  const addon = webglAddons.get(xterm);
  webglAddons.delete(xterm);
  try { addon?.dispose(); } catch { /* context already lost */ }
}

/**
 * Parked terminal that keeps its WebGL context: reopening it is the slowest part
 * of coming back. `attachWebglRenderer` reuses it, or hands it to a terminal on
 * screen when contexts are scarce.
 */
export function idleWebglRenderer(xterm: Terminal): void {
  if (webglAddons.has(xterm)) idleWebgl.add(xterm);
}

/** Below the webview limit (~16), past which the webview closes the oldest ones. */
export const MAX_WEBGL_CONTEXTS = 10;

/** In ordine di parcheggio. */
const idleWebgl = new Set<Terminal>();
const webglAddons = new WeakMap<Terminal, WebglAddon>();
const cleanupHooked = new WeakSet<Terminal>();

/** Live terminals with a WebGL renderer (for the coordinated atlas clear). */
const webglTerminals = new Set<Terminal>();

/**
 * Regenerates the WebGL glyph atlas SAFELY.
 *
 * The WebGL addon shares the same TextureAtlas across all terminals with the
 * same config (CharAtlasCache). `xterm.clearTextureAtlas()` on ONE terminal
 * empties the atlas for all of them, but only that terminal rebuilds its model: the
 * others keep stale glyph coordinates and show random characters until
 * the cells change (scroll) — the glitch of idle panes when the grid changes.
 * Here the atlas is emptied once and the model of EVERY WebGL terminal is invalidated in the
 * same tick (subsequent clears find the atlas empty and don't touch it).
 */
export function clearTextureAtlasShared(xterm: Terminal): void {
  const targets = webglTerminals.has(xterm) ? webglTerminals : new Set([xterm]);
  for (const t of Array.from(targets)) {
    try { t.clearTextureAtlas(); } catch { webglTerminals.delete(t); }
  }
}

/**
 * Keeps xterm's hidden textarea on the cursor row.
 *
 * xterm moves it only when the cursor moves: if the pane gets shorter while the
 * agent is idle, it stays on the old row, below the edge. On the first typed
 * letter the browser scrolls the container down to it and the terminal looks
 * empty.
 */
export function keepInputInView(xterm: Terminal): void {
  xterm.onResize(() => requestAnimationFrame(() => {
    try { (xterm as unknown as { _core?: { _syncTextArea?: () => void } })._core?._syncTextArea?.(); } catch { /* disposed */ }
    const container = xterm.element?.parentElement;
    if (container?.scrollTop) container.scrollTop = 0;
  }));
}

/**
 * Switch xterm's cell-width tables from Unicode 6 (its default) to Unicode 11.
 * Under v6, emoji and many wide glyphs measure 1 cell instead of 2, so TUI
 * frames that use them (spinners, status icons) draw misaligned borders and
 * overlapping glyphs. Safe to call before or after `open()`.
 */
export function attachUnicode11(xterm: Terminal): void {
  try {
    xterm.loadAddon(new Unicode11Addon());
    xterm.unicode.activeVersion = '11';
  } catch {
    /* addon unavailable — keep xterm's built-in width tables */
  }
}

/**
 * WKWebView (Tauri/macOS) drops WebGL contexts far more readily than Chromium
 * — e.g. when many terminal canvases coexist across session switches. A lost
 * context used to silently demote the terminal to the DOM renderer mid-session
 * (visible repaint glitches). Instead, dispose the dead addon and re-attach a
 * fresh one after a short delay, up to `retriesLeft` times per loss chain.
 */
function tryAttachWebgl(xterm: Terminal, retriesLeft: number): void {
  // Parked or closed while waiting to retry.
  if (!webglTerminals.has(xterm)) return;
  try {
    const webgl = new WebglAddon();
    let trailing: IDisposable | null = null;
    webgl.onContextLoss(() => {
      trailing?.dispose();
      if (webglAddons.get(xterm) === webgl) webglAddons.delete(xterm);
      try { webgl.dispose(); } catch { /* already gone */ }
      // Off screen: a new one is opened only on return.
      if (idleWebgl.delete(xterm)) { webglTerminals.delete(xterm); return; }
      if (retriesLeft > 0) {
        setTimeout(() => tryAttachWebgl(xterm, retriesLeft - 1), 250);
      }
    });
    // Shared atlas: new pages / merges / removed pages change the
    // texture indices of glyphs already in use in the OTHER terminals, which however don't
    // redraw until their content changes (idle pane = random glyphs
    // until scroll, e.g. right after an agent spawns).
    webgl.onAddTextureAtlasCanvas(() => scheduleRepaintAllWebgl());
    webgl.onRemoveTextureAtlasCanvas(() => scheduleRepaintAllWebgl());
    xterm.loadAddon(webgl);
    webglAddons.set(xterm, webgl);
    if (isLinuxDesktop()) trailing = attachTrailingRedraw(xterm);
  } catch {
    /* WebGL unavailable or terminal disposed — xterm keeps its DOM renderer */
  }
}

/** OS injected by Rust: the WebKitGTK user agent claims to be Safari on macOS. */
function isLinuxDesktop(): boolean {
  return (window as { __PROMPTOPS_OS__?: string }).__PROMPTOPS_OS__ === 'linux';
}

/**
 * Linux (reported on WebKitGTK + NVIDIA): the last WebGL frame can stay
 * unpresented until the canvas is redrawn, so the last typed character only
 * shows up when the cursor blinks (~0.6 s). After every render we queue an
 * identical one, which pushes out the frame left behind.
 *
 * It does not loop: xterm emits no `onRender` for a refresh requested from
 * inside `onRender`, unless more content arrives in the meantime (and then the
 * trailing frame is needed again). The spec checks it: mind xterm upgrades.
 *
 * The addon redraws the whole canvas even for a single row, but drops the cursor
 * when its row is outside the range: that is why exactly that row is refreshed.
 */
export function attachTrailingRedraw(xterm: Terminal): IDisposable {
  return xterm.onRender(() => {
    const buf = xterm.buffer.active;
    const row = Math.min(buf.baseY + buf.cursorY - buf.viewportY, xterm.rows - 1);
    xterm.refresh(row, row);
  });
}

let repaintAllRaf: number | null = null;
/** Full redraw (one frame, coalesced) of all live WebGL terminals. */
function scheduleRepaintAllWebgl(): void {
  if (repaintAllRaf !== null) return;
  repaintAllRaf = requestAnimationFrame(() => {
    repaintAllRaf = null;
    for (const t of Array.from(webglTerminals)) {
      try { t.refresh(0, t.rows - 1); } catch { webglTerminals.delete(t); }
    }
  });
}
