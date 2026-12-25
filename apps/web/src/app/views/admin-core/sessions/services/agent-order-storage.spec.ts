import { AGENT_ORDER_KEY_PREFIX as P, AGENT_ORDER_USED_KEY, pruneAgentOrders, touchAgentOrder } from './agent-order-storage';
import { UI_RESTORE_PREFIXES } from './ui-restore-point';

const DAY = 86_400_000;
const NOW = 20_000 * DAY;

class FakeStorage {
  map = new Map<string, string>();
  get length() { return this.map.size; }
  key(i: number) { return [...this.map.keys()][i] ?? null; }
  getItem(k: string) { return this.map.get(k) ?? null; }
  setItem(k: string, v: string) { this.map.set(k, v); }
  removeItem(k: string) { this.map.delete(k); }
}

describe('agent order storage', () => {
  let s: FakeStorage;
  beforeEach(() => { s = new FakeStorage(); });

  it('never drops an order without a date: it starts counting today', () => {
    s.setItem(P + 'old', '["a"]');
    expect(pruneAgentOrders([], s, NOW)).toBe(0);
    expect(pruneAgentOrders([], s, NOW + 60 * DAY)).toBe(0);
    expect(s.getItem(P + 'old')).toBe('["a"]');
    expect(pruneAgentOrders([], s, NOW + 61 * DAY)).toBe(1);
    expect(s.getItem(P + 'old')).toBeNull();
  });

  it('keeps listed sessions forever, by backend or local id, and recently used ones', () => {
    for (const k of ['db', 'local', 'used', 'gone']) s.setItem(P + k, '[]');
    pruneAgentOrders([], s, NOW);
    touchAgentOrder(P + 'used', s, NOW + 50 * DAY);
    expect(pruneAgentOrders([{ id: 'local', dbId: 'db' }], s, NOW + 100 * DAY)).toBe(1);
    expect(s.getItem(P + 'gone')).toBeNull();
    for (const k of ['db', 'local', 'used']) expect(s.getItem(P + k)).toBe('[]');
  });

  it('leaves every other key alone and survives a corrupt index', () => {
    s.setItem('token', 'x');
    s.setItem(P + 'a', '[]');
    s.setItem(AGENT_ORDER_USED_KEY, '{broken');
    expect(pruneAgentOrders([], s, NOW)).toBe(0);
    expect(s.getItem('token')).toBe('x');
    expect(s.getItem(P + 'a')).toBe('[]');
  });

  it('keeps the dates out of the restore file', () => {
    expect(UI_RESTORE_PREFIXES.some((p) => AGENT_ORDER_USED_KEY.startsWith(p))).toBeFalse();
    expect(UI_RESTORE_PREFIXES).toContain(P);
  });
});
