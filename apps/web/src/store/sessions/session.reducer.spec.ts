import { sessionsReducer } from './session.reducer';
import { loadSessionsSuccess, sessionStandbyChanged, sessionStatusChanged } from './session.actions';
import { initialSessionsState, readSessionsCache, SessionSummary, SessionsState, writeSessionsCache } from './session.state';

function session(id: string, name: string, workspaceId: string | null = 'ws-1'): SessionSummary {
  return {
    id,
    name,
    provider: 'generic-shell' as SessionSummary['provider'],
    status: 'idle' as SessionSummary['status'],
    workspaceId,
    createdAt: '2026-01-01T00:00:00Z',
    pendingInteractionCount: 0,
  };
}

function stateWith(sessions: SessionSummary[], activeSessionId: string | null): SessionsState {
  return { ...initialSessionsState, sessions, activeSessionId };
}

describe('sessionsReducer loadSessionsSuccess', () => {
  it('follows the active session when the refreshed list gives it a new id', () => {
    const state = stateWith([session('old-id', 'QA session'), session('other', 'Other')], 'old-id');
    const next = sessionsReducer(state, loadSessionsSuccess({ sessions: [session('new-id', 'QA session'), session('other', 'Other')] }));
    expect(next.activeSessionId).toBe('new-id');
  });

  it('keeps the active id when it is still in the list', () => {
    const state = stateWith([session('a', 'A'), session('b', 'B')], 'b');
    const next = sessionsReducer(state, loadSessionsSuccess({ sessions: [session('a', 'A'), session('b', 'B'), session('c', 'C')] }));
    expect(next.activeSessionId).toBe('b');
  });

  it('prefers the session with the same name in the same workspace', () => {
    const state = stateWith([session('old-id', 'main', 'ws-2')], 'old-id');
    const next = sessionsReducer(state, loadSessionsSuccess({ sessions: [session('x', 'main', 'ws-1'), session('y', 'main', 'ws-2')] }));
    expect(next.activeSessionId).toBe('y');
  });

  it('does not guess between several sessions with the same name elsewhere', () => {
    const state = stateWith([session('old-id', 'main', 'ws-3')], 'old-id');
    const next = sessionsReducer(state, loadSessionsSuccess({ sessions: [session('x', 'main', 'ws-1'), session('y', 'main', 'ws-2')] }));
    expect(next.activeSessionId).toBe('old-id');
  });
});

describe('sessionsReducer loadSessionsSuccess layoutMode', () => {
  it('keeps the layout mode a poll does not carry, and keeps the same array', () => {
    const prev = { ...session('a', 'A'), layoutMode: 'code' as const };
    const state = stateWith([prev], 'a');
    const next = sessionsReducer(state, loadSessionsSuccess({ sessions: [session('a', 'A')] }));
    expect(next.sessions[0].layoutMode).toBe('code');
    expect(next.sessions).toBe(state.sessions);
  });

  it('takes the saved layout from the view state when the store has none', () => {
    const state = stateWith([], null);
    const polled = { ...session('a', 'A'), viewState: { layoutMode: 'code' } as any };
    const next = sessionsReducer(state, loadSessionsSuccess({ sessions: [polled] }));
    expect(next.sessions[0].layoutMode).toBe('code');
  });
});

describe('sessionsReducer loadSessionsSuccess folder relink', () => {
  const bound = (path: string, status: 'configured' | 'invalid_path'): SessionSummary => ({
    ...session('a', 'A'),
    workspace: { path, name: path.split('/').pop()! },
    deviceWorkspace: { id: '', localPath: path, status, updatedAt: '2026-01-01T00:00:00Z' },
  });

  it('takes the new folder after a relink, dropping the invalid path state', () => {
    const state = stateWith([bound('/home/user/old', 'invalid_path')], 'a');
    const next = sessionsReducer(state, loadSessionsSuccess({ sessions: [bound('/home/user/new', 'configured')] }));
    expect(next.sessions[0].workspace?.path).toBe('/home/user/new');
    expect(next.sessions[0].deviceWorkspace?.status).toBe('configured');
  });

  it('keeps the same array when only the validity status differs (same folder)', () => {
    const state = stateWith([bound('/home/user/old', 'invalid_path')], 'a');
    const next = sessionsReducer(state, loadSessionsSuccess({ sessions: [bound('/home/user/old', 'configured')] }));
    expect(next.sessions).toBe(state.sessions);
  });
});

describe('sessionsReducer after the boot restore (sessions:restored → loadSessions only)', () => {
  // At the end of the restore Rust used to ask for clearSessions + loadSessions:
  // list and selection went empty for a moment. Now only the reload arrives.
  it('a reload keeps the list and the selection, with no empty state in between', () => {
    const before = { ...initialSessionsState, hasLoadedOnce: true, activeSessionId: 'old', sessions: [session('old', 'api'), session('x', 'web')] };
    const reloaded = [session('new', 'api'), session('x', 'web'), session('y', 'docs')];
    const state = sessionsReducer(before, loadSessionsSuccess({ sessions: reloaded }));
    expect(state.sessions.length).toBe(3);
    expect(state.activeSessionId).toBe('new');
    expect(state.hasLoadedOnce).toBeTrue();
  });

  it('holds 500 sessions and still follows the open one', () => {
    const many = (prefix: string) => Array.from({ length: 500 }, (_, i) => session(`${prefix}${i}`, `s${i}`));
    const before = { ...initialSessionsState, hasLoadedOnce: true, activeSessionId: 'a321', sessions: many('a') };
    const state = sessionsReducer(before, loadSessionsSuccess({ sessions: many('b') }));
    expect(state.sessions.length).toBe(500);
    expect(state.activeSessionId).toBe('b321');
  });
});

describe('sessionsReducer live updates', () => {
  it('returns the same state when nothing changes, a new one when it does', () => {
    const state = stateWith([session('a', 'A'), session('b', 'B')], 'a');
    expect(sessionsReducer(state, sessionStatusChanged({ sessionId: 'a', status: 'idle' }))).toBe(state);
    expect(sessionsReducer(state, sessionStatusChanged({ sessionId: 'zzz', status: 'running' }))).toBe(state);
    const running = sessionsReducer(state, sessionStatusChanged({ sessionId: 'a', status: 'running' }));
    expect(running.sessions[0].status).toBe('running');
    expect(running.sessions[1]).toBe(state.sessions[1]);

    const parked = sessionsReducer(state, sessionStandbyChanged({ sessionId: 'b', standbyAt: '2026-01-02T00:00:00Z' }));
    expect(parked.sessions[1].standbyAt).toBe('2026-01-02T00:00:00Z');
    expect(sessionsReducer(parked, sessionStandbyChanged({ sessionId: 'b', standbyAt: '2026-01-02T00:00:00Z' }))).toBe(parked);
    expect(sessionsReducer(parked, sessionStandbyChanged({ sessionId: 'b', standbyAt: null })).sessions[1].standbyAt).toBeNull();
  });
});

describe('sessions boot cache', () => {
  const KEYS = ['promptops_sessions_cache_v1', 'promptops_sessions_seen_v1'];
  let saved: (string | null)[];
  beforeEach(() => { saved = KEYS.map((k) => localStorage.getItem(k)); KEYS.forEach((k) => localStorage.removeItem(k)); });
  afterEach(() => KEYS.forEach((k, i) => (saved[i] === null ? localStorage.removeItem(k) : localStorage.setItem(k, saved[i]!))));

  it('is written again only when something it keeps has changed', () => {
    const write = spyOn(Storage.prototype, 'setItem').and.callThrough();
    const writes = () => write.calls.allArgs().filter(([k]) => k === KEYS[0]).length;
    writeSessionsCache([session('a', 'A')]);
    writeSessionsCache([{ ...session('a', 'A'), status: 'running', pendingInteractionCount: 2 }]);
    expect(writes()).toBe(1);
    writeSessionsCache([session('a', 'Rinominata')]);
    expect(writes()).toBe(2);
    expect(readSessionsCache()).toEqual([session('a', 'Rinominata')]);
  });
});
