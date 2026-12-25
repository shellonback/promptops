import type { Terminal } from '@xterm/xterm';

/** Past this amount it is better to start again from the native buffer. */
export const MAX_PARKED_OUTPUT = 512 * 1024;

/**
 * Output that arrived while a terminal was parked.
 *
 * Absolute offsets tell whether the bytes are contiguous: a gap, or an offset that
 * starts over (process restarted), makes the terminal unrecoverable.
 */
export class ParkedOutput {
  private chunks: string[] = [];
  private size = 0;
  private lost = false;

  get stale(): boolean { return this.lost; }

  /** `expected`: end of the last chunk seen. Returns false when something was lost. */
  push(data: string, start: number | undefined, expected: number | null): boolean {
    if (this.lost) return false;
    this.size += data.length;
    if (start === undefined || expected === null || start !== expected || this.size > MAX_PARKED_OUTPUT) {
      this.lost = true;
      this.chunks = [];
      return false;
    }
    this.chunks.push(data);
    return true;
  }

  lose(): void {
    this.lost = true;
    this.chunks = [];
  }

  take(): string {
    const out = this.chunks.join('');
    this.chunks = [];
    return out;
  }
}

/**
 * Reading position of a terminal about to leave the DOM: once detached, the
 * browser resets its scroll and the event arrives later, so it is restored right
 * away and again on the next two frames.
 */
export function rememberScroll(xterm: Terminal): () => void {
  const buf = xterm.buffer.active;
  const line = buf.viewportY === buf.baseY ? null : buf.viewportY;
  const apply = (): void => {
    try { if (line === null) xterm.scrollToBottom(); else xterm.scrollToLine(line); } catch { /* disposed */ }
  };
  return () => {
    apply();
    requestAnimationFrame(() => { apply(); requestAnimationFrame(apply); });
  };
}
