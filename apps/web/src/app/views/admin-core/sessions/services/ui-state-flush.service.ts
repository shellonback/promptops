import { Injectable } from '@angular/core';

export type UiStateFlusher = () => Promise<unknown> | unknown;

/**
 * UI saves still pending (0.3-2 s delays) to send right away, before the app
 * closes for an update. Whoever holds state with a delayed write registers
 * here; whoever is about to close the app awaits `flushAll`.
 */
@Injectable({ providedIn: 'root' })
export class UiStateFlushService {
  private readonly flushers = new Map<string, UiStateFlusher>();

  /** Registers a save; returns the function that removes it. */
  register(name: string, flusher: UiStateFlusher): () => void {
    this.flushers.set(name, flusher);
    return () => {
      if (this.flushers.get(name) === flusher) this.flushers.delete(name);
    };
  }

  /**
   * Runs all saves in parallel and waits at most `timeoutMs`. A save that
   * fails or does not respond stops neither the others nor the caller: the
   * update starts anyway. Returns the names that did not complete.
   */
  async flushAll(timeoutMs: number): Promise<string[]> {
    const pending = new Set(this.flushers.keys());
    const runs = [...this.flushers.entries()].map(async ([name, flusher]) => {
      try {
        await flusher();
        pending.delete(name);
      } catch { /* stays among the not completed */ }
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); });
    await Promise.race([Promise.all(runs), timeout]);
    if (timer) clearTimeout(timer);
    return [...pending];
  }
}
