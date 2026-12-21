import { Terminal } from '@xterm/xterm';
import { attachTrailingRedraw, attachWebglRenderer } from './xterm-renderer';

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
