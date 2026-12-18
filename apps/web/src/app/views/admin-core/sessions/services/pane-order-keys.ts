/**
 * Pane order (drag & drop) saved with stable keys.
 *
 * The legacy shape (`promptops_sa_pane_order`) was `{ localSessionId: [agentId…] }`:
 * the local session id is new on every launch and the agent ids on every
 * respawn, so the order was never found again after a restart. Here the session
 * is the stored row (dbId) and the agent is `role|title`, as for the bench,
 * locks and agent order (sub-agent.service.ts).
 */
export const PANE_ORDER_V2_KEY = 'promptops_sa_pane_order_v2';
export const PANE_ORDER_LEGACY_KEY = 'promptops_sa_pane_order';
/** Key of the main/lead tile. */
export const MAIN_PANE_KEY = '@main';
const MAX_SESSIONS = 400;

export interface PaneLike {
  id: string;
  role?: string | null;
  title?: string | null;
}

export type PaneOrderMap = Record<string, string[]>;

export function paneStableKey(pane: PaneLike, isMain: boolean): string {
  return isMain ? MAIN_PANE_KEY : `${pane.role ?? ''}|${pane.title ?? ''}`;
}

export function readPaneOrderMap(storage: Pick<Storage, 'getItem'>, key: string): PaneOrderMap {
  try {
    const value = JSON.parse(storage.getItem(key) || '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const out: PaneOrderMap = {};
    for (const [k, v] of Object.entries(value)) {
      if (Array.isArray(v) && v.every((x) => typeof x === 'string')) out[k] = v as string[];
    }
    return out;
  } catch {
    return {};
  }
}

/** Stable order of the current roster, to be saved. */
export function stableOrderOf<T extends PaneLike>(roster: T[], isMain: (pane: T) => boolean): string[] {
  return roster.map((p) => paneStableKey(p, isMain(p)));
}

/**
 * Applies a stable order to the roster. Two panes with the same key (same
 * role and title) take the saved positions in the order they appear;
 * unknown panes go to the end in arrival order.
 */
export function applyStablePaneOrder<T extends PaneLike>(
  roster: T[],
  order: string[] | undefined,
  isMain: (pane: T) => boolean,
): T[] {
  if (!order?.length || roster.length < 2) return roster;
  const slots = new Map<string, number[]>();
  order.forEach((key, i) => {
    const list = slots.get(key);
    if (list) list.push(i); else slots.set(key, [i]);
  });
  return roster
    .map((pane, i) => {
      const free = slots.get(paneStableKey(pane, isMain(pane)));
      const slot = free?.shift();
      return { pane, k: slot ?? order.length + i };
    })
    .sort((a, b) => a.k - b.k)
    .map((x) => x.pane);
}

/** Adds the order of a session; past the cap the oldest sessions are dropped. */
export function withPaneOrder(map: PaneOrderMap, sessionKey: string, order: string[]): PaneOrderMap {
  const next: PaneOrderMap = { ...map };
  delete next[sessionKey];
  next[sessionKey] = order; // last = most recent
  const keys = Object.keys(next);
  for (const old of keys.slice(0, Math.max(0, keys.length - MAX_SESSIONS))) delete next[old];
  return next;
}

/** Layout key (standard/code) of a session: per stored row. */
export function layoutModeKey(sessionKey: string): string {
  return `promptops_layout_${sessionKey}`;
}

/**
 * Saved layout: the stable key (dbId) first, then the legacy one by local id
 * (valid only within the same launch). Old keys are not deleted.
 */
export function readLayoutMode(
  storage: Pick<Storage, 'getItem'>,
  session: { id: string; dbId?: string | null },
): 'code' | 'standard' | null {
  for (const key of [session.dbId, session.id]) {
    if (!key) continue;
    let value: string | null = null;
    try { value = storage.getItem(layoutModeKey(key)); } catch { /* storage denied */ }
    if (value === 'code' || value === 'standard') return value;
  }
  return null;
}
