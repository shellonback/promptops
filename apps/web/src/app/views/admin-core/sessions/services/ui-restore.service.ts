import { readSessionsCache } from '@/store/sessions/session.state';
import { pruneAgentOrders } from './agent-order-storage';
import { Injectable, signal } from '@angular/core';
import { isDetachedWindow } from '../../../../detached/detached-window';
import {
  BootRestoreStatus,
  buildRestorePoint,
  collectStorage,
  restoreFingerprint,
  RestoreNotice,
  restoreNotices,
  UI_RESTORE_SEQ_KEY,
  UiRestoreBoot,
  UiRestorePoint,
  UiRestoreSource,
} from './ui-restore-point';

interface UiRestoreBridge {
  getUiRestoreBoot?: () => UiRestoreBoot | null;
  saveUiRestore?: (point: UiRestorePoint) => Promise<boolean>;
  getBootRestoreStatus?: () => Promise<BootRestoreStatus | null>;
  retryBootRestore?: () => Promise<BootRestoreStatus | null>;
  isSessionLiveInTermd?: (sessionId: string) => Promise<boolean>;
}

const SAVE_DELAY_MS = 300;
/** Many components write the sidebar and layout keys: they are rechecked at intervals. */
const WATCH_INTERVAL_MS = 5000;

/**
 * Restore point of the interface (desktop app). Writes to disk, with fsync,
 * how the app is laid out: open session, agents panel, awake sessions and
 * the localStorage layout keys. On restart (also after an update that kills
 * the process abruptly) the app starts again from there.
 *
 * Only the main window writes. Outside Tauri everything is a no-op.
 */
@Injectable({ providedIn: 'root' })
export class UiRestoreService {
  /** Read once at boot, before any write of this launch. */
  readonly boot: UiRestoreBoot | null = this.bridge()?.getUiRestoreBoot?.() ?? null;

  /** Partial restore notices (empty = everything came back as it was). */
  readonly notices = signal<RestoreNotice[]>([]);

  private source: (() => UiRestoreSource | null) | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private watcher: ReturnType<typeof setInterval> | null = null;
  private lastFingerprint: string | null = null;
  private lastReason: string | null = null;
  private writing: Promise<boolean> = Promise.resolve(false);
  private activeMissing: string | null = null;
  private backendStatus: BootRestoreStatus | null = null;

  private bridge(): UiRestoreBridge | undefined {
    return (window as unknown as { promptops?: UiRestoreBridge }).promptops;
  }

  get enabled(): boolean {
    return !!this.bridge()?.saveUiRestore && this.boot?.status !== 'disabled' && !isDetachedWindow();
  }

  /**
   * The sessions view declares how to read the current state. It must return
   * `null` until the restore has finished: a save made earlier would replace
   * the good state with the empty one of the launch.
   */
  attach(source: () => UiRestoreSource | null): () => void {
    this.source = source;
    if (this.enabled && !this.watcher) {
      // Without a session list there is no telling who is alive: touch nothing.
      const known = readSessionsCache();
      if (known?.length) pruneAgentOrders(known);
      this.watcher = setInterval(() => void this.saveNow('change'), WATCH_INTERVAL_MS);
      window.addEventListener('pagehide', this.onHide);
      document.addEventListener('visibilitychange', this.onHide);
    }
    return () => {
      if (this.source !== source) return;
      this.source = null;
      if (this.timer) clearTimeout(this.timer);
      if (this.watcher) clearInterval(this.watcher);
      this.timer = null;
      this.watcher = null;
      window.removeEventListener('pagehide', this.onHide);
      document.removeEventListener('visibilitychange', this.onHide);
    };
  }

  private readonly onHide = (): void => {
    if (document.visibilityState === 'hidden') void this.saveNow('change');
  };

  /** Something changed: writes shortly (bursts are merged). */
  schedule(): void {
    if (!this.enabled || !this.source) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.saveNow('change');
    }, SAVE_DELAY_MS);
  }

  /**
   * Writes right away. With `change` it skips the write if nothing changed;
   * with `update`/`exit` it always writes (the reason is part of what is saved).
   */
  saveNow(reason: 'change' | 'update' | 'exit'): Promise<boolean> {
    const run = async (): Promise<boolean> => {
      const save = this.bridge()?.saveUiRestore;
      const source = this.source?.();
      if (!this.enabled || !save || !source) return false;
      if (this.timer) { clearTimeout(this.timer); this.timer = null; }
      const storage = collectStorage(localStorage);
      delete storage[UI_RESTORE_SEQ_KEY];
      const fingerprint = restoreFingerprint(source, storage);
      // A file left with reason `update` (an update that was not installed
      // in the end) must be rewritten even with unchanged content.
      if (reason === 'change' && this.lastReason === 'change' && fingerprint === this.lastFingerprint) return false;
      // The counter goes into localStorage BEFORE the file is written: this
      // way the file is never ahead, unless localStorage lost some writes
      // (which is the case where the bridge restores it).
      const seq = this.nextSeq();
      try {
        const ok = await save(buildRestorePoint(source, storage, seq, reason));
        if (ok) {
          this.lastFingerprint = fingerprint;
          this.lastReason = reason;
        }
        return !!ok;
      } catch {
        return false;
      }
    };
    // Queued: two writes never overtake each other.
    this.writing = this.writing.then(run, run);
    return this.writing;
  }

  private nextSeq(): number {
    let seq = Math.max(this.boot?.point?.seq ?? 0, 0);
    try {
      seq = Math.max(seq, parseInt(localStorage.getItem(UI_RESTORE_SEQ_KEY) ?? '0', 10) || 0);
    } catch { /* storage denied */ }
    seq += 1;
    try { localStorage.setItem(UI_RESTORE_SEQ_KEY, String(seq)); } catch { /* storage denied */ }
    return seq;
  }

  /** Are the session terminals still alive (did they survive the restart)? */
  async isLiveInTermd(sessionId: string): Promise<boolean> {
    try {
      return !!(await this.bridge()?.isSessionLiveInTermd?.(sessionId));
    } catch {
      return false;
    }
  }

  /** The session that was open is gone (or came back): updates the notices. */
  setActiveMissing(name: string | null): void {
    this.activeMissing = name;
    this.publishNotices();
  }

  /**
   * Rereads the outcome of the store restore done by Rust and updates the
   * notices. While the restore is in progress (`pending`) it checks again
   * every 2 s, for at most 40 s.
   */
  async refreshBackendStatus(attempt = 0): Promise<void> {
    try {
      this.backendStatus = (await this.bridge()?.getBootRestoreStatus?.()) ?? null;
    } catch {
      this.backendStatus = null;
    }
    this.publishNotices();
    if (this.backendStatus?.state === 'pending' && attempt < 20) {
      setTimeout(() => void this.refreshBackendStatus(attempt + 1), 2000);
    }
  }

  /** "Retry": Rust runs the store restore again (it only adds). */
  async retryBackendRestore(): Promise<void> {
    try {
      const status = await this.bridge()?.retryBootRestore?.();
      if (status) this.backendStatus = status;
    } catch { /* the previous outcome stays */ }
    this.publishNotices();
  }

  dismissNotices(): void {
    if (this.noticeTimer) { clearTimeout(this.noticeTimer); this.noticeTimer = null; }
    const shown = this.notices();
    this.dismissedSig = JSON.stringify(shown);
    // Missing folders stay missing on every launch: seen once is enough.
    const folders = shown.find((n) => n.kind === 'missing-folders');
    if (folders) {
      try { localStorage.setItem(MISSING_FOLDERS_SEEN_KEY, folders.detail ?? ''); } catch { /* storage not available */ }
    }
    this.notices.set([]);
  }

  private noticeTimer: ReturnType<typeof setTimeout> | null = null;
  private dismissedSig: string | null = null;

  private publishNotices(): void {
    let seen: string | null = null;
    try { seen = localStorage.getItem(MISSING_FOLDERS_SEEN_KEY); } catch { /* storage not available */ }
    const next = restoreNotices(this.boot, this.backendStatus, this.activeMissing)
      .filter((n) => !(n.kind === 'missing-folders' && seen !== null && (n.detail ?? '') === seen));
    // Already dismissed (by hand or by itself) and nothing changed: do not show it again.
    if (next.length > 0 && JSON.stringify(next) === this.dismissedSig) return;
    if (this.noticeTimer) { clearTimeout(this.noticeTimer); this.noticeTimer = null; }
    this.notices.set(next);
    if (next.length > 0) {
      this.noticeTimer = setTimeout(() => this.dismissNotices(), NOTICE_AUTO_HIDE_MS);
    }
  }
}

/** The restore notice goes away by itself after this time. */
const NOTICE_AUTO_HIDE_MS = 10_000;
const MISSING_FOLDERS_SEEN_KEY = 'promptops.restoreNotice.missingFoldersSeen';
