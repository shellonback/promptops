import { ComponentRef } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { LiveTerminalPool, MAX_PARKED_SESSIONS, MAX_PARKED_TERMINALS, ParkableTerminal, PARKED_TTL_MS, TRIM_DELAY_MS } from './live-terminal-pool.service';
import { MAX_PARKED_OUTPUT, ParkedOutput } from './parked-output';

function fake(ok = true) {
  const instance: ParkableTerminal = { park: () => ok, unpark: () => true, releaseGpu: jasmine.createSpy('releaseGpu'), onPainted: null, onStale: null };
  return { instance, destroy: jasmine.createSpy('destroy') } as unknown as ComponentRef<ParkableTerminal> & { destroy: jasmine.Spy };
}

describe('LiveTerminalPool', () => {
  let pool: LiveTerminalPool;
  beforeEach(() => { jasmine.clock().install(); jasmine.clock().mockDate(new Date(0)); pool = TestBed.inject(LiveTerminalPool); });
  afterEach(() => { pool.ngOnDestroy(); jasmine.clock().uninstall(); });

  it('gives back the same terminal once', () => {
    const t = fake();
    pool.put('sa:1', 's1', t);
    expect(pool.take('sa:1')).toBe(t);
    expect(pool.take('sa:1')).toBeNull();
    expect(t.destroy).not.toHaveBeenCalled();
  });

  it('destroys a terminal that is not ready and a duplicate', () => {
    const notReady = fake(false), first = fake(), twin = fake();
    pool.put('sa:1', 's1', notReady);
    pool.put('sa:2', 's1', first);
    pool.put('sa:2', 's1', twin);
    expect(notReady.destroy).toHaveBeenCalled();
    expect(twin.destroy).toHaveBeenCalled();
    expect(pool.take('sa:2')).toBe(first);
  });

  it('keeps only the most recent sessions', () => {
    const refs = Array.from({ length: MAX_PARKED_SESSIONS + 1 }, () => fake());
    refs.forEach((r, i) => pool.put(`session:${i}`, `${i}`, r));
    jasmine.clock().tick(TRIM_DELAY_MS);
    expect(refs[0].destroy).toHaveBeenCalled();
    expect(pool.size).toBe(MAX_PARKED_SESSIONS);
  });

  it('does not throw away the session being reopened by the same switch', () => {
    const refs = Array.from({ length: MAX_PARKED_SESSIONS }, () => fake());
    refs.forEach((r, i) => { pool.put(`session:${i}`, `${i}`, r); jasmine.clock().tick(TRIM_DELAY_MS); });
    const wasReleased = (refs[2].instance.releaseGpu as jasmine.Spy).calls.count();
    pool.put('session:x', 'x', fake());
    expect((refs[2].instance.releaseGpu as jasmine.Spy).calls.count()).toBe(wasReleased);
    expect(pool.take('session:0')).toBe(refs[0]);
    jasmine.clock().tick(TRIM_DELAY_MS);
    expect(pool.size).toBe(MAX_PARKED_SESSIONS);
  });

  it('keeps the graphics ready only for the last session left', () => {
    const a = fake(), b1 = fake(), b2 = fake();
    pool.put('session:a', 'a', a);
    expect(a.instance.releaseGpu).not.toHaveBeenCalled();
    pool.put('session:b', 'b', b1);
    pool.put('sa:b', 'b', b2);
    jasmine.clock().tick(TRIM_DELAY_MS);
    expect(a.instance.releaseGpu).toHaveBeenCalled();
    expect(b1.instance.releaseGpu).not.toHaveBeenCalled();
    expect(b2.instance.releaseGpu).not.toHaveBeenCalled();
  });

  it('never goes over the total', () => {
    for (let i = 0; i < MAX_PARKED_TERMINALS + 5; i++) pool.put(`sa:${i}`, 's1', fake());
    jasmine.clock().tick(TRIM_DELAY_MS);
    expect(pool.size).toBe(MAX_PARKED_TERMINALS);
    expect(pool.take('sa:0')).toBeNull();
  });

  it('drops stale terminals at once and old ones after a while', () => {
    const stale = fake(), old = fake();
    pool.put('sa:1', 's1', stale);
    stale.instance.onStale!();
    expect(stale.destroy).toHaveBeenCalled();
    pool.put('sa:2', 's1', old);
    jasmine.clock().tick(PARKED_TTL_MS + 60_000);
    expect(old.destroy).toHaveBeenCalled();
  });
});

describe('ParkedOutput', () => {
  it('keeps contiguous output in order', () => {
    const p = new ParkedOutput();
    expect(p.push('ab', 10, 10)).toBeTrue();
    expect(p.push('c', 12, 12)).toBeTrue();
    expect(p.take()).toBe('abc');
  });

  it('gives up on a gap, a restarted process, missing offsets and too much output', () => {
    for (const [start, expected] of [[20, 10], [0, 10], [undefined, 10], [5, null]] as const) {
      const p = new ParkedOutput();
      expect(p.push('x', start, expected)).toBeFalse();
      expect(p.stale).toBeTrue();
      expect(p.take()).toBe('');
    }
    expect(new ParkedOutput().push('x'.repeat(MAX_PARKED_OUTPUT + 1), 0, 0)).toBeFalse();
  });
});
