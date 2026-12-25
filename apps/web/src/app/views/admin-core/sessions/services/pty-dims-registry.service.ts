import { Injectable } from '@angular/core';

export interface PtyDims {
  cols: number;
  rows: number;
}

const STORAGE_KEY = 'po_pty_dims';

const DAY_MS = 86_400_000;
/** A grid unused for this long belongs to a terminal that no longer exists. */
const EXPIRE_DAYS = 60;
/** The last-use date is refreshed rarely: it must not cost one write a day per entry. */
const TOUCH_DAYS = 7;

/** `at` = day of last use (missing in entries written by older versions). */
interface StoredDims extends PtyDims {
  at?: number;
}

/**
 * Remembers the last cols/rows actually sent to each PTY, keyed by
 * `sa:<subAgentId>` or `session:<sessionId>`.
 *
 * Terminal components are destroyed on session switch and recreated on
 * return, but the PTY (and the raw buffer it produced) keeps the grid it
 * had when the user left. Replaying that buffer into a fresh xterm only
 * renders correctly if the xterm grid matches the PTY grid — this registry
 * is how the fresh component learns that grid before writing the replay.
 *
 * Backed by localStorage (write-through) so it also survives a webapp
 * reload. After an app restart the PTYs are recreated at default
 * dims, but the disk-restored buffer was generated at the OLD dims — the
 * stale entry here still matches the buffer content, so the replay stays
 * correct and the live stream is realigned by the first real resize.
 *
 * Storage is written only when something really changed, and always on top of
 * what is there now: a detached window shares the same key, and must not erase
 * the entries of the main one (nor the other way round). Entries unused for
 * EXPIRE_DAYS are dropped at startup.
 */
@Injectable({ providedIn: 'root' })
export class PtyDimsRegistry {
  private dims = new Map<string, StoredDims>();

  constructor() {
    this.dims = this.read();
    this.expire();
  }

  get(key: string): PtyDims | null {
    const value = this.dims.get(key);
    if (!value) return null;
    if (this.today() - (value.at ?? 0) >= TOUCH_DAYS) this.write(key, value.cols, value.rows);
    return { cols: value.cols, rows: value.rows };
  }

  set(key: string, cols: number, rows: number): void {
    if (!this.isValid({ cols, rows })) return;
    const old = this.dims.get(key);
    if (old && old.cols === cols && old.rows === rows && this.today() - (old.at ?? 0) < TOUCH_DAYS) return;
    this.write(key, cols, rows);
  }

  remove(key: string): void {
    if (!this.dims.delete(key)) return;
    this.persist((stored) => stored.delete(key));
  }

  private write(key: string, cols: number, rows: number): void {
    const value: StoredDims = { cols, rows, at: this.today() };
    this.dims.set(key, value);
    this.persist((stored) => stored.set(key, value));
  }

  /** Entries without a date count from today. Expired ones go away. */
  private expire(): void {
    const today = this.today();
    let changed = false;
    for (const [key, value] of this.dims) {
      if (value.at === undefined || value.at > today) {
        value.at = today;
        changed = true;
      } else if (today - value.at > EXPIRE_DAYS) {
        this.dims.delete(key);
        changed = true;
      }
    }
    if (changed) this.save(this.dims);
  }

  private today(): number {
    return Math.floor(Date.now() / DAY_MS);
  }

  private isValid(value: PtyDims): boolean {
    return Number.isInteger(value?.cols) && Number.isInteger(value?.rows)
      && value.cols >= 2 && value.rows >= 2;
  }

  private read(): Map<string, StoredDims> {
    const out = new Map<string, StoredDims>();
    try {
      const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Record<string, StoredDims>;
      for (const [key, value] of Object.entries(parsed ?? {})) {
        if (!this.isValid(value)) continue;
        out.set(key, { cols: value.cols, rows: value.rows, ...(Number.isInteger(value.at) ? { at: value.at } : {}) });
      }
    } catch { /* corrupted/unavailable storage — start empty */ }
    return out;
  }

  private persist(change: (stored: Map<string, StoredDims>) => void): void {
    const stored = this.read();
    change(stored);
    this.save(stored);
  }

  private save(value: Map<string, StoredDims>): void {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(value)));
    } catch { /* storage full/unavailable — in-memory map still works */ }
  }
}
