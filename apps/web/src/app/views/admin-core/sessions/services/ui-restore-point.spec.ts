import { SessionSummary } from '../../../../../store/sessions/session.state';
import {
  buildRestorePoint,
  collectStorage,
  pickRestoreTarget,
  restoreFingerprint,
  restoreNotices,
  shouldReattachAfterUpdate,
  UiRestoreBoot,
  UiRestoreSource,
} from './ui-restore-point';

function session(id: string, name: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return { id, name, status: 'idle', ...extra } as SessionSummary;
}

function fakeStorage(entries: Record<string, string>): Pick<Storage, 'length' | 'key' | 'getItem'> {
  const keys = Object.keys(entries);
  return { length: keys.length, key: (i) => keys[i] ?? null, getItem: (k) => entries[k] ?? null };
}

const source: UiRestoreSource = {
  activeSession: { dbId: 'db-7', name: 'api', workspaceId: 'w1', awake: true },
  subAgents: { expanded: true, focusedRole: 'reviewer' },
  awakeSessionDbIds: ['db-9', 'db-7'],
};

describe('ui-restore-point', () => {
  describe('collectStorage', () => {
    it('copies only layout and sidebar keys', () => {
      const got = collectStorage(fakeStorage({
        promptops_workspace_expanded: '{"w1":true}',
        'promptops_sidebar_folders_local_v1:1:std': '[]',
        'po.saPanelTab': 'agents',
        promptops_layout_db7: 'code',
        authToken: 'secret',
        promptops_parked_subagents_db7: 'prompt text',
        promptops_sessions_cache_v1: '[]',
      }));
      expect(Object.keys(got).sort()).toEqual([
        'po.saPanelTab',
        'promptops_layout_db7',
        'promptops_sidebar_folders_local_v1:1:std',
        'promptops_workspace_expanded',
      ]);
    });

    it('returns an empty copy when storage is denied', () => {
      const denied = { get length(): number { throw new Error('denied'); }, key: () => null, getItem: () => null };
      expect(collectStorage(denied)).toEqual({});
    });
  });

  it('fingerprint ignores ordering and changes with content', () => {
    const a = restoreFingerprint(source, { x: '1', y: '2' });
    const b = restoreFingerprint({ ...source, awakeSessionDbIds: ['db-7', 'db-9'] }, { y: '2', x: '1' });
    expect(a).toBe(b);
    expect(restoreFingerprint(source, { x: '1', y: '3' })).not.toBe(a);
    expect(restoreFingerprint({ ...source, subAgents: { expanded: false, focusedRole: null } }, { x: '1', y: '2' })).not.toBe(a);
  });

  it('builds the point with the given counter and reason', () => {
    const point = buildRestorePoint(source, { k: 'v' }, 42, 'update');
    expect(point.seq).toBe(42);
    expect(point.reason).toBe('update');
    expect(point.awakeSessionDbIds).toEqual(['db-7', 'db-9']);
    expect(point.activeSession).toEqual(source.activeSession);
    expect(point.storage).toEqual({ k: 'v' });
  });

  describe('pickRestoreTarget', () => {
    const list = [
      session('live-1', 'api', { dbId: 'db-7', workspaceId: 'w1' }),
      session('live-2', 'web', { dbId: 'db-8', workspaceId: 'w1' }),
      session('live-3', 'api', { dbId: 'db-9', workspaceId: 'w2' }),
    ];

    it('finds the session by backend row even though the local id changed', () => {
      const got = pickRestoreTarget(list, {
        savedId: 'old-local-id', savedName: 'api', snapshotName: 'web',
        point: { dbId: 'db-9', name: 'api', workspaceId: 'w2' },
      });
      expect(got?.id).toBe('live-3');
    });

    it('two sessions with the same name: same workspace wins when the row id is unknown', () => {
      const got = pickRestoreTarget(list, {
        savedId: null, savedName: 'api', snapshotName: null,
        point: { name: 'api', workspaceId: 'w2' },
      });
      expect(got?.id).toBe('live-3');
    });

    it('point left behind (names differ): localStorage wins', () => {
      const got = pickRestoreTarget(list, {
        savedId: null, savedName: 'web', snapshotName: null,
        point: { dbId: 'db-7', name: 'api' },
      });
      expect(got?.id).toBe('live-2');
    });

    it('falls back to the saved id, then the saved name, then the backend snapshot', () => {
      expect(pickRestoreTarget(list, { savedId: 'live-2', savedName: 'api', point: null, snapshotName: null })?.id).toBe('live-2');
      expect(pickRestoreTarget(list, { savedId: 'gone', savedName: 'web', point: null, snapshotName: 'api' })?.id).toBe('live-2');
      expect(pickRestoreTarget(list, { savedId: null, savedName: null, point: null, snapshotName: 'web' })?.id).toBe('live-2');
    });

    it('uses the point name when localStorage was wiped', () => {
      const got = pickRestoreTarget(list, { savedId: null, savedName: null, snapshotName: 'web', point: { name: 'api', workspaceId: 'w1' } });
      expect(got?.id).toBe('live-1');
    });

    it('returns undefined when the session no longer exists', () => {
      const got = pickRestoreTarget(list, {
        savedId: 'gone', savedName: 'deleted', snapshotName: 'deleted',
        point: { dbId: 'db-404', name: 'deleted' },
      });
      expect(got).toBeUndefined();
    });

    it('stays fast and correct with 500 sessions', () => {
      const many = Array.from({ length: 500 }, (_, i) => session(`live-${i}`, `s${i % 50}`, { dbId: `db-${i}`, workspaceId: `w${i % 7}` }));
      const got = pickRestoreTarget(many, { savedId: null, savedName: 's49', snapshotName: null, point: { dbId: 'db-499', name: 's49' } });
      expect(got?.id).toBe('live-499');
    });
  });

  describe('shouldReattachAfterUpdate', () => {
    const boot = (reason: string, awake: boolean): UiRestoreBoot => ({
      status: 'ok',
      point: { seq: 1, reason, activeSession: { dbId: 'db-7', name: 'api', awake } },
    });
    const parked = session('live-1', 'api', { dbId: 'db-7', standbyAt: '2026-12-13T10:00:00Z' });

    it('reattaches the session that was open and awake before the update', () => {
      expect(shouldReattachAfterUpdate(boot('update', true), parked)).toBeTrue();
    });

    it('does nothing after a normal restart, for a parked session, another session or no point', () => {
      expect(shouldReattachAfterUpdate(boot('change', true), parked)).toBeFalse();
      expect(shouldReattachAfterUpdate(boot('exit', true), parked)).toBeFalse();
      expect(shouldReattachAfterUpdate(boot('update', false), parked)).toBeFalse();
      expect(shouldReattachAfterUpdate(boot('update', true), session('live-2', 'web', { dbId: 'db-8', standbyAt: 'x' }))).toBeFalse();
      expect(shouldReattachAfterUpdate(boot('update', true), session('live-1', 'api', { dbId: 'db-7' }))).toBeFalse();
      expect(shouldReattachAfterUpdate(null, parked)).toBeFalse();
      expect(shouldReattachAfterUpdate({ status: 'newer', point: null }, parked)).toBeFalse();
    });
  });

  describe('restoreNotices', () => {
    it('is empty when everything came back', () => {
      expect(restoreNotices({ status: 'ok', point: { seq: 1 } }, { state: 'ok', received: 3, restored: 3 }, null)).toEqual([]);
      expect(restoreNotices({ status: 'missing', point: null }, { state: 'skipped' }, null)).toEqual([]);
      expect(restoreNotices({ status: 'corrupt-backup', point: { seq: 1 } }, { state: 'ok' }, null)).toEqual([]);
      expect(restoreNotices(null, null, null)).toEqual([]);
    });

    it('reports every partial case, never silently', () => {
      const kinds = (n: ReturnType<typeof restoreNotices>) => n.map((x) => x.kind);
      expect(kinds(restoreNotices(null, { state: 'failed', error: 'timeout' }, null))).toEqual(['list-failed']);
      expect(restoreNotices(null, { state: 'partial', skipped: 2 }, null)).toEqual([{ kind: 'partial-list', detail: '2' }]);
      expect(restoreNotices(null, null, 'api')).toEqual([{ kind: 'active-missing', detail: 'api' }]);
      expect(kinds(restoreNotices({ status: 'corrupt', point: null }, null, null))).toEqual(['point-corrupt']);
      expect(kinds(restoreNotices({ status: 'newer', point: null }, null, null))).toEqual(['point-newer']);
      expect(restoreNotices(null, { state: 'ok', missingWorkspaceSessions: ['a', 'b'] }, null)).toEqual([{ kind: 'missing-folders', detail: '2' }]);
    });
  });
});
