import {
  applyStablePaneOrder,
  MAIN_PANE_KEY,
  paneStableKey,
  readLayoutMode,
  readPaneOrderMap,
  stableOrderOf,
  withPaneOrder,
} from './pane-order-keys';

const pane = (id: string, role: string, title: string) => ({ id, role, title });
const isMain = (p: { id: string }) => p.id.startsWith('main');
const store = (entries: Record<string, string>) => ({ getItem: (k: string) => entries[k] ?? null });

describe('pane-order-keys', () => {
  it('uses role|title for agents and a fixed key for the main pane', () => {
    expect(paneStableKey(pane('a1', 'dev', 'API'), false)).toBe('dev|API');
    expect(paneStableKey(pane('main:1', 'lead', 'x'), true)).toBe(MAIN_PANE_KEY);
  });

  it('restores the saved order after a restart, when every runtime id has changed', () => {
    const before = [pane('main:old', 'lead', 'm'), pane('a1', 'dev', 'API'), pane('a2', 'qa', 'Tests'), pane('a3', 'doc', 'Docs')];
    const dragged = [before[2], before[0], before[3], before[1]];
    const saved = stableOrderOf(dragged, isMain);
    const after = [pane('main:new', 'lead', 'm'), pane('b9', 'dev', 'API'), pane('b7', 'doc', 'Docs'), pane('b8', 'qa', 'Tests')];
    expect(applyStablePaneOrder(after, saved, isMain).map((p) => p.id)).toEqual(['b8', 'main:new', 'b7', 'b9']);
  });

  it('keeps twins (same role and title) in their saved slots and puts new panes last', () => {
    const saved = ['dev|API', 'qa|T', 'dev|API'];
    const roster = [pane('n', 'new', 'N'), pane('x', 'dev', 'API'), pane('y', 'dev', 'API'), pane('q', 'qa', 'T')];
    expect(applyStablePaneOrder(roster, saved, isMain).map((p) => p.id)).toEqual(['x', 'q', 'y', 'n']);
  });

  it('leaves the roster alone without a saved order or with a single pane', () => {
    const roster = [pane('a', 'dev', 'A'), pane('b', 'qa', 'B')];
    expect(applyStablePaneOrder(roster, undefined, isMain)).toBe(roster);
    expect(applyStablePaneOrder(roster, [], isMain)).toBe(roster);
    const one = [pane('a', 'dev', 'A')];
    expect(applyStablePaneOrder(one, ['qa|B', 'dev|A'], isMain)).toBe(one);
  });

  it('reads a damaged map as empty instead of throwing', () => {
    expect(readPaneOrderMap(store({ k: '{broken' }), 'k')).toEqual({});
    expect(readPaneOrderMap(store({ k: '[1,2]' }), 'k')).toEqual({});
    expect(readPaneOrderMap(store({}), 'k')).toEqual({});
    expect(readPaneOrderMap(store({ k: '{"a":["x"],"b":"no","c":[1]}' }), 'k')).toEqual({ a: ['x'] });
    expect(readPaneOrderMap({ getItem: () => { throw new Error('denied'); } }, 'k')).toEqual({});
  });

  it('caps the number of remembered sessions, dropping the oldest', () => {
    let map: Record<string, string[]> = {};
    for (let i = 0; i < 450; i++) map = withPaneOrder(map, `db-${i}`, ['a']);
    map = withPaneOrder(map, 'db-100', ['b']); // reused = recent again
    const keys = Object.keys(map);
    expect(keys.length).toBe(400);
    expect(map['db-49']).toBeUndefined();
    expect(map['db-100']).toEqual(['b']);
    expect(keys[keys.length - 1]).toBe('db-100');
  });

  it('reads the layout by backend row first, then by the legacy local id', () => {
    const s = store({ promptops_layout_db7: 'code', promptops_layout_local1: 'standard', promptops_layout_local2: 'bogus' });
    expect(readLayoutMode(s, { id: 'local1', dbId: 'db7' })).toBe('code');
    expect(readLayoutMode(s, { id: 'local1' })).toBe('standard');
    expect(readLayoutMode(s, { id: 'local2', dbId: 'db-none' })).toBeNull();
    expect(readLayoutMode({ getItem: () => { throw new Error('denied'); } }, { id: 'x' })).toBeNull();
  });
});
