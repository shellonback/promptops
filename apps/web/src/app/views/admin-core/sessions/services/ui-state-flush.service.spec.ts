import { fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import { UiStateFlushService } from './ui-state-flush.service';

describe('UiStateFlushService', () => {
  let svc: UiStateFlushService;
  beforeEach(() => { svc = new UiStateFlushService(); });

  it('runs every registered save and reports nothing pending', async () => {
    const done: string[] = [];
    svc.register('a', () => { done.push('a'); });
    svc.register('b', async () => { done.push('b'); });
    expect(await svc.flushAll(1000)).toEqual([]);
    expect(done.sort()).toEqual(['a', 'b']);
  });

  it('a failing save does not stop the others', async () => {
    let ran = false;
    svc.register('bad', () => Promise.reject(new Error('offline')));
    svc.register('throws', () => { throw new Error('boom'); });
    svc.register('good', () => { ran = true; });
    const pending = await svc.flushAll(1000);
    expect(ran).toBeTrue();
    expect(pending.sort()).toEqual(['bad', 'throws']);
  });

  it('gives up after the timeout instead of blocking the update', fakeAsync(() => {
    let finished = false;
    svc.register('slow', () => new Promise(() => { /* never */ }));
    svc.register('fast', () => { finished = true; });
    let result: string[] | null = null;
    void svc.flushAll(4000).then((r) => { result = r; });
    tick(3999);
    expect(result).toBeNull();
    tick(1);
    flushMicrotasks();
    expect(finished).toBeTrue();
    expect(result as unknown as string[]).toEqual(['slow']);
  }));

  it('unregister removes only its own save', async () => {
    let calls = 0;
    const off = svc.register('a', () => { calls++; });
    svc.register('a', () => { calls += 10; });
    off(); // stale registration: it must not remove the new one
    await svc.flushAll(100);
    expect(calls).toBe(10);
  });

  it('with nothing registered resolves immediately', async () => {
    expect(await svc.flushAll(5000)).toEqual([]);
  });
});
