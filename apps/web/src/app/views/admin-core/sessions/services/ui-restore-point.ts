import { SessionSummary } from '../../../../../store/sessions/session.state';

/**
 * UI restore point (ui-restore.json, written by Rust with fsync): pure
 * functions. The service that uses them is `UiRestoreService`.
 */

/** Increasing counter: kept both in the file and in localStorage (see the bridge). */
export const UI_RESTORE_SEQ_KEY = 'promptops_ui_restore_seq';

/**
 * The only keys copied into the file: layout and sidebar. Same list as
 * `STORAGE_PREFIXES` in commands/ui_restore.rs, which filters them again anyway.
 */
export const UI_RESTORE_PREFIXES: readonly string[] = [
  'promptops_active_session',
  'promptops_workspace_expanded',
  'promptops_workspace_autocollapsed',
  'promptops_folder_expanded',
  'promptops_sidebar_folder',
  'promptops_sa_expanded',
  'promptops_sa_focused_role',
  'promptops_sa_pane_order',
  'promptops_sa_grid_weights',
  'promptops_layout_',
  'promptops_agent_order_v1_',
  'promptops_resize_state',
  'promptops_benched_',
  'promptops_locked_subagents_',
  'promptops_dismissed_mains',
  'po.saPanelTab',
];

export interface UiRestoreActiveSession {
  dbId?: string | null;
  name?: string | null;
  workspaceId?: string | null;
  awake?: boolean;
}

export interface UiRestorePoint {
  version?: number;
  appVersion?: string;
  seq: number;
  savedAt?: string;
  reason?: string;
  activeSession?: UiRestoreActiveSession | null;
  subAgents?: { expanded: boolean; focusedRole: string | null } | null;
  awakeSessionDbIds?: string[];
  storage?: Record<string, string>;
}

/** Outcome of the read at boot (`Loaded` in ui_restore.rs). */
export interface UiRestoreBoot {
  status: 'ok' | 'missing' | 'backup' | 'migrated' | 'newer' | 'corrupt' | 'corrupt-backup' | 'disabled' | string;
  point: UiRestorePoint | null;
  keptAs?: string | null;
  /** Keys put back into localStorage by the bridge during this launch. */
  storageRestored?: number;
}

/** What the sessions view knows about the current state. */
export interface UiRestoreSource {
  activeSession: UiRestoreActiveSession | null;
  subAgents: { expanded: boolean; focusedRole: string | null } | null;
  awakeSessionDbIds: string[];
}

export function collectStorage(storage: Pick<Storage, 'length' | 'key' | 'getItem'>): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (!key || !UI_RESTORE_PREFIXES.some((p) => key.startsWith(p))) continue;
      const value = storage.getItem(key);
      if (typeof value === 'string') out[key] = value;
    }
  } catch { /* storage negato: copia vuota */ }
  return out;
}

/** Fingerprint of the content, without the counter: equal = nothing to rewrite. */
export function restoreFingerprint(source: UiRestoreSource, storage: Record<string, string>): string {
  const keys = Object.keys(storage).sort();
  return JSON.stringify([
    source.activeSession,
    source.subAgents,
    [...source.awakeSessionDbIds].sort(),
    keys.map((k) => [k, storage[k]]),
  ]);
}

export function buildRestorePoint(
  source: UiRestoreSource,
  storage: Record<string, string>,
  seq: number,
  reason: 'change' | 'update' | 'exit',
): UiRestorePoint {
  return {
    seq,
    reason,
    activeSession: source.activeSession,
    subAgents: source.subAgents,
    awakeSessionDbIds: [...source.awakeSessionDbIds].sort(),
    storage,
  };
}

/** Stable reference to a session: the stored row, not the local id (new on every launch). */
export function sessionDbId(session: Pick<SessionSummary, 'id' | 'dbId'>): string {
  return session.dbId ?? session.id;
}

export interface RestoreTarget {
  /** `promptops_active_session`: local id from the last launch (rarely still valid). */
  savedId: string | null;
  /** `promptops_active_session_name`. */
  savedName: string | null;
  /** Active session in the local restore point. */
  point: UiRestoreActiveSession | null;
  /** Name in the store snapshot (last fallback). */
  snapshotName: string | null;
}

/**
 * Session to reopen. Order: stored row (dbId) from the restore point, saved
 * id, saved name (with equal names the same workspace wins), name in the
 * store snapshot.
 *
 * The dbId of the restore point counts only if it describes the same session
 * as localStorage: if the names differ the file fell behind (failed write)
 * and localStorage wins.
 */
export function pickRestoreTarget(sessions: SessionSummary[], target: RestoreTarget): SessionSummary | undefined {
  const { savedId, savedName, point, snapshotName } = target;
  const pointAgrees = !!point?.dbId && (!savedName || !point.name || point.name === savedName);
  if (pointAgrees) {
    const byDbId = sessions.find((s) => s.dbId === point!.dbId || s.id === point!.dbId);
    if (byDbId) return byDbId;
  }
  if (savedId) {
    const byId = sessions.find((s) => s.id === savedId) ?? sessions.find((s) => s.name === savedId);
    if (byId) return byId;
  }
  const byName = (name: string | null | undefined): SessionSummary | undefined => {
    if (!name) return undefined;
    const same = sessions.filter((s) => s.name === name);
    if (same.length <= 1) return same[0];
    const workspaceId = point?.name === name ? point.workspaceId : undefined;
    return (workspaceId ? same.find((s) => s.workspaceId === workspaceId) : undefined) ?? same[0];
  };
  return byName(savedName) ?? byName(pointAgrees ? undefined : point?.name) ?? byName(snapshotName);
}

/**
 * After an update, should the open session be reattached automatically? Only
 * if the restore point says we are restarting from an update, that the session
 * was awake, and it is the very one we land on.
 */
export function shouldReattachAfterUpdate(boot: UiRestoreBoot | null, match: SessionSummary): boolean {
  const point = boot?.point;
  if (!point || point.reason !== 'update' || !point.activeSession?.awake) return false;
  if (!match.standbyAt) return false;
  const active = point.activeSession;
  if (active.dbId) return sessionDbId(match) === active.dbId;
  return !!active.name && active.name === match.name;
}

export type RestoreNoticeKind = 'list-failed' | 'partial-list' | 'active-missing' | 'point-corrupt' | 'point-newer' | 'missing-folders';

export interface RestoreNotice {
  kind: RestoreNoticeKind;
  /** Number or name to show in the text. */
  detail?: string;
}

export interface BootRestoreStatus {
  state: 'pending' | 'ok' | 'failed' | 'partial' | 'skipped' | string;
  received?: number;
  restored?: number;
  skipped?: number;
  error?: string | null;
  missingWorkspaceSessions?: string[];
}

/** Partial-restore notices, most severe first. Empty = everything came back as it was. */
export function restoreNotices(
  boot: UiRestoreBoot | null,
  backend: BootRestoreStatus | null,
  activeMissingName: string | null,
): RestoreNotice[] {
  const out: RestoreNotice[] = [];
  if (backend?.state === 'failed') out.push({ kind: 'list-failed' });
  if (backend?.state === 'partial' && (backend.skipped ?? 0) > 0) {
    out.push({ kind: 'partial-list', detail: String(backend.skipped) });
  }
  if (activeMissingName) out.push({ kind: 'active-missing', detail: activeMissingName });
  // With a valid backup the restore is complete: no notice.
  if (boot?.status === 'corrupt') out.push({ kind: 'point-corrupt' });
  if (boot?.status === 'newer') out.push({ kind: 'point-newer' });
  const missing = backend?.missingWorkspaceSessions ?? [];
  if (missing.length > 0) out.push({ kind: 'missing-folders', detail: String(missing.length) });
  return out;
}
