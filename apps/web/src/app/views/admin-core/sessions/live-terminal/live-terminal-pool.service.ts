import { ComponentRef, Injectable, NgZone, OnDestroy, inject } from '@angular/core';

/** Recently left sessions whose terminals stay ready. */
export const MAX_PARKED_SESSIONS = 3;
/** Overall cap: every terminal keeps its scrollback in memory. */
export const MAX_PARKED_TERMINALS = 10;
export const PARKED_TTL_MS = 10 * 60_000;
/** A session switch parks what leaves BEFORE taking back what enters: trim afterwards. */
export const TRIM_DELAY_MS = 500;

/** Terminal that can be put aside and taken back without rebuilding it. */
export interface ParkableTerminal {
  /** false = it was not ready (never shown, replay running…): destroy it as usual. */
  park(): boolean;
  /** false = some output was lost (process restarted, too many bytes): rebuild it. */
  unpark(): boolean;
  /** Gives up the WebGL context held while parked. */
  releaseGpu(): void;
  /** First content on screen. */
  onPainted: (() => void) | null;
  /** It can no longer be recovered while parked: no point in keeping it. */
  onStale: (() => void) | null;
}

interface Parked { session: string; ref: ComponentRef<ParkableTerminal>; at: number }

/**
 * Terminals of the last used sessions, kept alive off screen.
 *
 * Going back to a session rebuilt every xterm from scratch (~650 ms of work with
 * four terminals). Only terminals that were really shown get in here: those of
 * agents never opened do not exist. While parked they do not draw and do not
 * parse the output (they queue it); only the last session left keeps its WebGL
 * contexts.
 */
@Injectable({ providedIn: 'root' })
export class LiveTerminalPool implements OnDestroy {
  private readonly zone = inject(NgZone);
  /** In parking order: the first one is the oldest. */
  private readonly parked = new Map<string, Parked>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private trimTimer: ReturnType<typeof setTimeout> | null = null;

  get size(): number { return this.parked.size; }

  take(key: string): ComponentRef<ParkableTerminal> | null {
    const hit = this.parked.get(key);
    if (!hit) return null;
    this.parked.delete(key);
    hit.ref.instance.onStale = null;
    return hit.ref;
  }

  put(key: string, session: string, ref: ComponentRef<ParkableTerminal>): void {
    // Same terminal shown in two places: one is enough.
    if (this.parked.has(key) || !ref.instance.park()) { ref.destroy(); return; }
    ref.instance.onStale = () => this.drop(key);
    this.parked.set(key, { session, ref, at: Date.now() });
    this.scheduleTrim();
    this.scheduleExpiry();
  }

  drop(key: string): void {
    const hit = this.parked.get(key);
    if (!hit) return;
    this.parked.delete(key);
    hit.ref.instance.onStale = null;
    hit.ref.destroy();
  }

  ngOnDestroy(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.trimTimer) clearTimeout(this.trimTimer);
    for (const key of [...this.parked.keys()]) this.drop(key);
  }

  private scheduleTrim(): void {
    if (this.trimTimer) clearTimeout(this.trimTimer);
    this.zone.runOutsideAngular(() => {
      this.trimTimer = setTimeout(() => { this.trimTimer = null; this.trim(); }, TRIM_DELAY_MS);
    });
  }

  private trim(): void {
    const recent = new Set<string>();
    for (const p of [...this.parked.values()].reverse()) {
      if (recent.size < MAX_PARKED_SESSIONS) recent.add(p.session);
    }
    for (const [key, p] of [...this.parked]) if (!recent.has(p.session)) this.drop(key);
    for (const key of [...this.parked.keys()]) {
      if (this.parked.size <= MAX_PARKED_TERMINALS) break;
      this.drop(key);
    }
    // Graphics stay ready only for the last session left.
    const [last] = recent;
    for (const p of this.parked.values()) if (p.session !== last) p.ref.instance.releaseGpu();
  }

  private scheduleExpiry(): void {
    if (this.timer) return;
    this.zone.runOutsideAngular(() => {
      this.timer = setTimeout(() => {
        this.timer = null;
        const limit = Date.now() - PARKED_TTL_MS;
        for (const [key, p] of [...this.parked]) if (p.at <= limit) this.drop(key);
        if (this.parked.size) this.scheduleExpiry();
      }, 60_000);
    });
  }
}
