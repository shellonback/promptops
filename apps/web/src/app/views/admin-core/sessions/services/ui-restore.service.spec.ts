import { fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import { UiRestoreService } from './ui-restore.service';
import { UI_RESTORE_SEQ_KEY, UiRestorePoint, UiRestoreSource } from './ui-restore-point';

describe('UiRestoreService', () => {
  const win = window as unknown as { promptops?: unknown };
  let previousBridge: unknown;
  let saved: UiRestorePoint[];
  let saveResult: boolean;
  let source: UiRestoreSource | null;
  let off: (() => void) | null;

  const make = (boot: unknown = { status: 'missing', point: null }): UiRestoreService => {
    win.promptops = {
      getUiRestoreBoot: () => boot,
      saveUiRestore: (point: UiRestorePoint) => { saved.push(point); return Promise.resolve(saveResult); },
      getBootRestoreStatus: () => Promise.resolve({ state: 'failed', error: 'timeout' }),
      retryBootRestore: () => Promise.resolve({ state: 'ok', received: 2, restored: 2 }),
      isSessionLiveInTermd: () => Promise.resolve(true),
    };
    const svc = new UiRestoreService();
    off = svc.attach(() => source);
    return svc;
  };

  beforeEach(() => {
    previousBridge = win.promptops;
    saved = [];
    saveResult = true;
    off = null;
    source = {
      activeSession: { dbId: 'db-7', name: 'api', workspaceId: 'w1', awake: true },
      subAgents: { expanded: true, focusedRole: null },
      awakeSessionDbIds: ['db-7'],
    };
    localStorage.removeItem(UI_RESTORE_SEQ_KEY);
    localStorage.removeItem('promptops_workspace_expanded');
  });

  afterEach(() => {
    off?.();
    win.promptops = previousBridge;
    localStorage.removeItem(UI_RESTORE_SEQ_KEY);
    localStorage.removeItem('promptops_workspace_expanded');
  });

  it('writes nothing until the restore is complete (source is null)', async () => {
    const svc = make();
    source = null;
    expect(await svc.saveNow('update')).toBeFalse();
    expect(saved.length).toBe(0);
    expect(localStorage.getItem(UI_RESTORE_SEQ_KEY)).toBeNull();
  });

  it('saves the state with a growing counter, stored in localStorage before the file', async () => {
    const svc = make({ status: 'ok', point: { seq: 40 } });
    localStorage.setItem('promptops_workspace_expanded', '{"w1":true}');
    expect(await svc.saveNow('change')).toBeTrue();
    expect(saved[0].seq).toBe(41);
    expect(localStorage.getItem(UI_RESTORE_SEQ_KEY)).toBe('41');
    expect(saved[0].activeSession?.dbId).toBe('db-7');
    expect(saved[0].storage?.['promptops_workspace_expanded']).toBe('{"w1":true}');
    expect(saved[0].storage?.[UI_RESTORE_SEQ_KEY]).toBeUndefined();
  });

  it('skips unchanged state, but always writes before an update', async () => {
    const svc = make();
    await svc.saveNow('change');
    expect(await svc.saveNow('change')).toBeFalse();
    expect(saved.length).toBe(1);
    expect(await svc.saveNow('update')).toBeTrue();
    expect(saved[1].reason).toBe('update');
    expect(saved[1].seq).toBe(saved[0].seq + 1);
  });

  it('an update that was not installed: the next save clears the update reason', async () => {
    const svc = make();
    await svc.saveNow('update');
    expect(await svc.saveNow('change')).toBeTrue();
    expect(saved[saved.length - 1].reason).toBe('change');
  });

  it('a failed write is retried at the next save', async () => {
    const svc = make();
    saveResult = false;
    expect(await svc.saveNow('change')).toBeFalse();
    saveResult = true;
    expect(await svc.saveNow('change')).toBeTrue();
    expect(saved.length).toBe(2);
  });

  it('merges bursts of changes into one write', fakeAsync(() => {
    const svc = make();
    svc.schedule();
    tick(200);
    svc.schedule();
    tick(299);
    expect(saved.length).toBe(0);
    tick(1);
    flushMicrotasks();
    expect(saved.length).toBe(1);
    off?.();
    off = null;
  }));

  it('picks up sidebar keys changed by other components on the periodic check', fakeAsync(() => {
    make();
    tick(5000);
    flushMicrotasks();
    expect(saved.length).toBe(1);
    tick(5000);
    flushMicrotasks();
    expect(saved.length).toBe(1);
    localStorage.setItem('promptops_workspace_expanded', '{"w2":false}');
    tick(5000);
    flushMicrotasks();
    expect(saved.length).toBe(2);
    off?.();
    off = null;
  }));

  it('is disabled by the kill switch and without the bridge', async () => {
    const disabled = make({ status: 'disabled', point: null });
    expect(disabled.enabled).toBeFalse();
    expect(await disabled.saveNow('update')).toBeFalse();
    off?.();
    off = null;
    win.promptops = undefined;
    const web = new UiRestoreService();
    expect(web.enabled).toBeFalse();
    expect(web.boot).toBeNull();
    expect(await web.saveNow('update')).toBeFalse();
    expect(await web.isLiveInTermd('x')).toBeFalse();
  });

  it('publishes partial-restore notices and clears them after a successful retry', async () => {
    const svc = make({ status: 'corrupt', point: null });
    await svc.refreshBackendStatus(99);
    svc.setActiveMissing('api');
    expect(svc.notices().map((n) => n.kind)).toEqual(['list-failed', 'active-missing', 'point-corrupt']);
    await svc.retryBackendRestore();
    svc.setActiveMissing(null);
    expect(svc.notices().map((n) => n.kind)).toEqual(['point-corrupt']);
    svc.dismissNotices();
    expect(svc.notices()).toEqual([]);
  });
});
