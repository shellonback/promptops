import type { Terminal } from '@xterm/xterm';
import { createTerminalWriteBatcher, writeGap } from './terminal-write-batcher';

function fakeXterm() {
  const writes: string[] = [];
  return { writes, xterm: { write: (d: string) => writes.push(d) } as unknown as Terminal };
}

describe('terminal-write-batcher', () => {
  beforeEach(() => jasmine.clock().install());
  afterEach(() => jasmine.clock().uninstall());

  it('coalesces chunks into one write, in order', () => {
    const { writes, xterm } = fakeXterm();
    const b = createTerminalWriteBatcher(xterm);
    b.write('a');
    b.write('b');
    b.write('c');
    expect(writes).toEqual([]);
    jasmine.clock().tick(60);
    expect(writes).toEqual(['abc']);
  });

  it('flush writes pending data immediately', () => {
    const { writes, xterm } = fakeXterm();
    const b = createTerminalWriteBatcher(xterm);
    b.write('x');
    b.flush();
    expect(writes).toEqual(['x']);
    jasmine.clock().tick(60);
    expect(writes).toEqual(['x']);
  });

  it('holds output while the pane is hidden and releases it when shown', () => {
    const { writes, xterm } = fakeXterm();
    const el = document.createElement('div');
    el.style.visibility = 'hidden';
    document.body.appendChild(el);
    const b = createTerminalWriteBatcher(xterm, { element: () => el });
    b.write('hidden');
    jasmine.clock().tick(600);
    expect(writes).toEqual([]);
    el.style.visibility = 'visible';
    jasmine.clock().tick(300);
    expect(writes).toEqual(['hidden']);
    el.remove();
  });

  it('holds output while the window is hidden and releases it on visibilitychange', () => {
    const { writes, xterm } = fakeXterm();
    let hidden = true;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    try {
      const b = createTerminalWriteBatcher(xterm);
      b.write('min');
      b.write('imized');
      jasmine.clock().tick(2000);
      expect(writes).toEqual([]);
      hidden = false;
      document.dispatchEvent(new Event('visibilitychange'));
      expect(writes).toEqual(['minimized']);
      b.dispose();
    } finally {
      delete (document as unknown as { hidden?: boolean }).hidden;
    }
  });

  describe('write pacing', () => {
    beforeEach(() => jasmine.clock().mockDate(new Date(2026, 11, 21)));

    /** One chunk every 20 ms for a second, like an agent's spinner. */
    const feed = (b: { write(d: string): void }, chunk: string) => {
      for (let i = 0; i < 50; i++) { b.write(chunk); jasmine.clock().tick(20); }
      jasmine.clock().tick(300);
    };

    it('draws a trickle of small updates about ten times a second at most', () => {
      const { writes, xterm } = fakeXterm();
      const b = createTerminalWriteBatcher(xterm);
      feed(b, 'x'.repeat(80));
      expect(writes.length).toBeGreaterThan(4);
      expect(writes.length).toBeLessThanOrEqual(12);
      expect(writes.join('').length).toBe(80 * 50);
      b.dispose();
    });

    it('draws bulk output more often than a trickle', () => {
      const { writes, xterm } = fakeXterm();
      const b = createTerminalWriteBatcher(xterm);
      feed(b, 'x'.repeat(4096));
      expect(writes.length).toBeGreaterThan(12);
      expect(writes.join('').length).toBe(4096 * 50);
      b.dispose();
    });

    it('keeps the focused terminal fluid even for small streamed updates', () => {
      expect(writeGap('darwin', true, true)).toBe(0);
      expect(writeGap('darwin', false, true)).toBe(33);
      expect(writeGap('windows', true, true)).toBe(33);
      expect(writeGap('windows', false, true)).toBe(100);
      expect(writeGap('linux', false, false)).toBe(33);
    });

    it('releases waiting output right after user input', () => {
      const { writes, xterm } = fakeXterm();
      let input: () => void = () => {};
      (xterm as unknown as { onData: unknown }).onData = (cb: () => void) => {
        input = cb;
        return { dispose() {} };
      };
      // Only the fake timers count: the real frame must not fire.
      spyOn(window, 'requestAnimationFrame').and.returnValue(1);
      const b = createTerminalWriteBatcher(xterm);
      b.write('a');
      jasmine.clock().tick(50);
      expect(writes).toEqual(['a']);
      b.write('b');
      jasmine.clock().tick(10);
      input();
      expect(writes).toEqual(['a', 'b']);
      b.write('c'); // eco: nessun frame di attesa
      expect(writes).toEqual(['a', 'b', 'c']);
      b.dispose();
    });
  });

  it('drops everything after dispose', () => {
    const { writes, xterm } = fakeXterm();
    const b = createTerminalWriteBatcher(xterm);
    b.write('a');
    b.dispose();
    b.write('b');
    jasmine.clock().tick(60);
    expect(writes).toEqual([]);
  });
});
