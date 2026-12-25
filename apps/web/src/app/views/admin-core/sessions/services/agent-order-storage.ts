import { SessionSummary } from '@/store/sessions/session.state';

/** Prefix of a session's agent order (also copied into ui-restore.json). */
export const AGENT_ORDER_KEY_PREFIX = 'promptops_agent_order_v1_';
/** Day each order was last used. Outside the prefixes copied into the restore file. */
export const AGENT_ORDER_USED_KEY = 'promptops_order_last_used';

const DAY_MS = 86_400_000;
const EXPIRE_DAYS = 60;

type OrderStorage = Pick<Storage, 'length' | 'key' | 'getItem' | 'setItem' | 'removeItem'>;

function readUsed(storage: OrderStorage): Record<string, number> {
  try {
    const value = JSON.parse(storage.getItem(AGENT_ORDER_USED_KEY) ?? '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

/** Marks an order as used today. Writes at most once a day per key. */
export function touchAgentOrder(key: string, storage: OrderStorage = localStorage, now = Date.now()): void {
  try {
    const today = Math.floor(now / DAY_MS);
    const used = readUsed(storage);
    if (used[key] === today) return;
    used[key] = today;
    storage.setItem(AGENT_ORDER_USED_KEY, JSON.stringify(used));
  } catch { /* non-fatal */ }
}

/**
 * Removes the orders of sessions that are no longer listed and that nobody has
 * opened for EXPIRE_DAYS. An order without a date (written by an older version)
 * counts from today: when in doubt it stays. Returns how many were removed.
 */
export function pruneAgentOrders(
  sessions: readonly Pick<SessionSummary, 'id' | 'dbId'>[],
  storage: OrderStorage = localStorage,
  now = Date.now(),
): number {
  try {
    const today = Math.floor(now / DAY_MS);
    const keep = new Set(sessions.flatMap((s) => [s.id, s.dbId]).filter((id): id is string => !!id));
    const used = readUsed(storage);
    const next: Record<string, number> = {};
    const expired: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (!key?.startsWith(AGENT_ORDER_KEY_PREFIX)) continue;
      const at = Number.isInteger(used[key]) ? Math.min(used[key], today) : today;
      if (today - at > EXPIRE_DAYS && !keep.has(key.slice(AGENT_ORDER_KEY_PREFIX.length))) expired.push(key);
      else next[key] = at;
    }
    for (const key of expired) storage.removeItem(key);
    if (JSON.stringify(next) !== JSON.stringify(used)) storage.setItem(AGENT_ORDER_USED_KEY, JSON.stringify(next));
    return expired.length;
  } catch {
    return 0;
  }
}

/** Session deleted: nobody needs its order anymore. */
export function purgeAgentOrder(session: Pick<SessionSummary, 'id' | 'dbId'>): void {
  try {
    for (const id of [session.dbId, session.id]) {
      if (id) localStorage.removeItem(AGENT_ORDER_KEY_PREFIX + id);
    }
  } catch { /* non-fatal */ }
}
