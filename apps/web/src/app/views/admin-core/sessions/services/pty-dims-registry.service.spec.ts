import { PtyDimsRegistry } from './pty-dims-registry.service';

const KEY = 'po_pty_dims';
const DAY = Math.floor(Date.now() / 86_400_000);
const stored = () => JSON.parse(localStorage.getItem(KEY) ?? '{}');

describe('PtyDimsRegistry', () => {
  let before: string | null;
  beforeEach(() => { before = localStorage.getItem(KEY); localStorage.removeItem(KEY); });
  afterEach(() => { if (before === null) localStorage.removeItem(KEY); else localStorage.setItem(KEY, before); });

  it('keeps entries written by older versions and survives a reload', () => {
    localStorage.setItem(KEY, JSON.stringify({ 'sa:old': { cols: 100, rows: 30 }, bad: { cols: 1 } }));
    expect(new PtyDimsRegistry().get('sa:old')).toEqual({ cols: 100, rows: 30 });
    expect(stored()['sa:old']).toEqual({ cols: 100, rows: 30, at: DAY });
    expect(new PtyDimsRegistry().get('sa:old')).toEqual({ cols: 100, rows: 30 });
    expect(new PtyDimsRegistry().get('bad')).toBeNull();
  });

  it('writes only when the grid changes', () => {
    const reg = new PtyDimsRegistry();
    reg.set('sa:a', 80, 24);
    const spy = spyOn(Storage.prototype, 'setItem').and.callThrough();
    reg.set('sa:a', 80, 24);
    reg.get('sa:a');
    expect(spy).not.toHaveBeenCalled();
    reg.set('sa:a', 90, 24);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(stored()['sa:a'].cols).toBe(90);
  });

  it('does not erase what another window wrote', () => {
    const main = new PtyDimsRegistry();
    const detached = new PtyDimsRegistry();
    main.set('sa:main', 80, 24);
    detached.set('sa:detached', 120, 40);
    main.set('sa:main', 81, 24);
    expect(Object.keys(stored()).sort()).toEqual(['sa:detached', 'sa:main']);
    detached.remove('sa:detached');
    expect(stored()['sa:main'].cols).toBe(81);
    expect(stored()['sa:detached']).toBeUndefined();
  });

  it('drops only entries unused for a long time, and use renews them', () => {
    localStorage.setItem(KEY, JSON.stringify({
      'sa:gone': { cols: 80, rows: 24, at: DAY - 61 },
      'sa:edge': { cols: 80, rows: 24, at: DAY - 60 },
      'sa:future': { cols: 80, rows: 24, at: DAY + 900 },
    }));
    const reg = new PtyDimsRegistry();
    expect(reg.get('sa:gone')).toBeNull();
    expect(reg.get('sa:edge')).toEqual({ cols: 80, rows: 24 });
    expect(stored()['sa:edge'].at).toBe(DAY);
    expect(stored()['sa:future'].at).toBe(DAY);
    expect(stored()['sa:gone']).toBeUndefined();
  });
});
