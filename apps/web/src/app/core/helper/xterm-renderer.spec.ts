import { Terminal } from '@xterm/xterm';
import {
  MAX_WEBGL_CONTEXTS, attachTrailingRedraw, attachWebglRenderer, idleWebglRenderer, keepInputInView, openTerminal, releaseWebglRenderer,
} from './xterm-renderer';

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const w = window as { __PROMPTOPS_OS__?: string };

describe('xterm-renderer trailing redraw', () => {
  let host: HTMLElement;
  let xterm: Terminal;
  let renders: { start: number; end: number }[];
  let savedOs: string | undefined;

  beforeEach(async () => {
    savedOs = w.__PROMPTOPS_OS__;
    host = document.createElement('div');
    host.style.cssText = 'position:fixed;top:0;left:0;width:600px;height:300px';
    document.body.appendChild(host);
    xterm = new Terminal({ cols: 40, rows: 10, cursorBlink: false, allowProposedApi: true });
    xterm.open(host);
    await wait(200);
    renders = [];
    // Public onRender skips redraw-only frames: count the ones actually drawn.
    (xterm as any)._core._renderService.onRender((e: { start: number; end: number }) => renders.push(e));
  });

  afterEach(() => {
    xterm.dispose();
    host.remove();
    if (savedOs === undefined) delete w.__PROMPTOPS_OS__;
    else w.__PROMPTOPS_OS__ = savedOs;
  });

  it('adds one redraw of the cursor row after the last output, then stops', async () => {
    attachTrailingRedraw(xterm);
    xterm.write('a\r\nb');
    await wait(300);
    expect(renders.length).toBe(2);
    expect(renders[1]).toEqual({ start: 1, end: 1 });
    await wait(200);
    expect(renders.length).toBe(2);
  });

  it('adds another redraw when a keystroke is drawn together with the trailing one', async () => {
    attachTrailingRedraw(xterm);
    let injected = false;
    xterm.onRender(() => {
      if (injected) return;
      injected = true;
      // Right after this frame, with the trailing refresh already queued: the new
      // content merges into it (real output never lands inside onRender itself).
      queueMicrotask(() => (xterm as any)._core.writeSync('x'));
    });
    xterm.write('a');
    await wait(300);
    expect(injected).toBeTrue();
    expect(renders.length).toBe(3);
  });

  it('stops after dispose', async () => {
    attachTrailingRedraw(xterm).dispose();
    xterm.write('a');
    await wait(200);
    expect(renders.length).toBe(1);
  });

  for (const [os, expected] of [['linux', 2], ['darwin', 1], ['win32', 1]] as const) {
    it(`with WebGL on ${os} draws ${expected} frame(s) per keystroke`, async () => {
      w.__PROMPTOPS_OS__ = os;
      attachWebglRenderer(xterm);
      if (!host.querySelector('.xterm-screen > canvas:not(.xterm-link-layer)')) {
        pending('WebGL2 not available in this browser');
      }
      await wait(500);
      renders.length = 0;
      xterm.write('a');
      await wait(300);
      expect(renders.length).toBe(expected);
    });
  }
});

describe('keepInputInView', () => {
  it('moves the hidden input back in view when the pane gets shorter', async () => {
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;top:0;left:0;width:600px;height:200px;overflow:hidden';
    document.body.appendChild(host);
    const xterm = new Terminal({ cols: 40, rows: 40, allowProposedApi: true });
    keepInputInView(xterm);
    xterm.open(host);
    await new Promise<void>((r) => xterm.write('line\r\n'.repeat(60), r));
    await wait(100);
    xterm.focus();
    xterm.resize(40, 8);
    await wait(100);
    const screen = host.querySelector('.xterm-screen')!.getBoundingClientRect();
    const input = host.querySelector('textarea')!.getBoundingClientRect();
    expect(input.top).toBeLessThan(screen.bottom);
    expect(host.scrollTop).toBe(0);
    xterm.dispose();
    host.remove();
  });
});

describe('WebGL of parked terminals', () => {
  const open: { host: HTMLElement; xterm: Terminal }[] = [];
  const make = () => {
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;top:0;left:0;width:200px;height:100px';
    document.body.appendChild(host);
    const xterm = new Terminal({ cols: 10, rows: 4, allowProposedApi: true });
    xterm.open(host);
    attachWebglRenderer(xterm);
    const t = { host, xterm };
    open.push(t);
    return t;
  };
  const canvas = (t: { host: HTMLElement }) => t.host.querySelector('.xterm-screen > canvas:not(.xterm-link-layer)');
  afterEach(() => { for (const t of open.splice(0)) { t.xterm.dispose(); t.host.remove(); } });

  it('is reused on return and given up when released', () => {
    const t = make();
    const before = canvas(t);
    if (!before) { pending('WebGL not available'); return; }
    idleWebglRenderer(t.xterm);
    attachWebglRenderer(t.xterm);
    expect(canvas(t)).toBe(before);
    idleWebglRenderer(t.xterm);
    releaseWebglRenderer(t.xterm);
    expect(canvas(t)).toBeNull();
    attachWebglRenderer(t.xterm);
    expect(canvas(t)).not.toBeNull();
  });

  it('is handed to visible terminals when contexts run short', () => {
    const parked = make(), visible = make();
    if (!canvas(parked)) { pending('WebGL not available'); return; }
    idleWebglRenderer(parked.xterm);
    for (let i = 2; i <= MAX_WEBGL_CONTEXTS; i++) make();
    expect(canvas(parked)).toBeNull();
    expect(canvas(visible)).not.toBeNull();
  });
});

describe('openTerminal', () => {
  let host: HTMLElement;
  let xterm: Terminal;
  const canvas = () => host.querySelector('.xterm-screen > canvas:not(.xterm-link-layer)');
  const domRenderer = () => host.querySelector('.xterm-rows');
  beforeEach(() => {
    host = document.createElement('div');
    host.style.cssText = 'position:fixed;top:0;left:0;width:600px;height:300px';
    document.body.appendChild(host);
    xterm = new Terminal({ cols: 40, rows: 10, allowProposedApi: true });
  });
  afterEach(() => { xterm.dispose(); host.remove(); });

  it('goes straight to WebGL, with the same cell size as opening in two steps', async () => {
    openTerminal(xterm, host, true);
    if (!canvas()) { pending('WebGL not available'); return; }
    await wait(100);
    expect(domRenderer()).toBeNull();
    const cell = (t: Terminal) => (t as any)._core._renderService.dimensions.css.cell;
    const direct = { ...cell(xterm) };
    expect(direct.width).toBeGreaterThan(0);

    const other = document.createElement('div');
    other.style.cssText = host.style.cssText;
    document.body.appendChild(other);
    const twoSteps = new Terminal({ cols: 40, rows: 10, allowProposedApi: true });
    twoSteps.open(other);
    attachWebglRenderer(twoSteps);
    await wait(50);
    expect({ ...cell(twoSteps) }).toEqual(direct);
    twoSteps.dispose();
    other.remove();
  });

  it('falls back to the DOM renderer when the WebGL context is refused', async () => {
    const original = HTMLCanvasElement.prototype.getContext;
    openTerminal(new Terminal(), document.createElement('div'), true); // support already probed
    spyOn(HTMLCanvasElement.prototype, 'getContext').and.callFake(function (this: HTMLCanvasElement, type: string, ...rest: unknown[]) {
      return type === 'webgl2' ? null : (original as any).call(this, type, ...rest);
    } as any);
    const onerror = window.onerror;
    window.onerror = () => true; // xterm reports the refused context on a timer
    openTerminal(xterm, host, true);
    await wait(50);
    window.onerror = onerror;
    expect(canvas()).toBeNull();
    expect(domRenderer()).not.toBeNull();
    await new Promise<void>((r) => xterm.write('ciao', r));
    await wait(100);
    expect(domRenderer()!.textContent).toContain('ciao');
  });

  it('keeps the DOM renderer when GPU acceleration is off', () => {
    openTerminal(xterm, host, false);
    expect(canvas()).toBeNull();
    expect(domRenderer()).not.toBeNull();
  });

  it('can give up WebGL and take it back, like a parked terminal', () => {
    openTerminal(xterm, host, true);
    if (!canvas()) { pending('WebGL not available'); return; }
    releaseWebglRenderer(xterm);
    expect(canvas()).toBeNull();
    expect(domRenderer()).not.toBeNull();
    attachWebglRenderer(xterm);
    expect(canvas()).not.toBeNull();
  });
});
