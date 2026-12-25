import { of } from 'rxjs';
import { SessionEffects } from './session.effects';
import { SessionSummary } from './session.state';

const bound = (id: string, path: string, status: 'configured' | 'invalid_path' = 'configured') => ({
  id, name: id, status: 'idle', deviceWorkspace: { id: '', localPath: path, status, updatedAt: '' },
}) as unknown as SessionSummary;

describe('SessionEffects validateSessionPaths', () => {
  function setup(current: SessionSummary[], valid: (path: string) => boolean) {
    const checks: string[] = [];
    const marked: string[] = [];
    const host = {
      validPaths: new Map<string, number>(),
      sessionService: { validateWorkspacePath: async (p: string) => { checks.push(p); return { ok: true, valid: valid(p) }; } },
      store: { select: () => of(current), dispatch: (a: any) => marked.push(a.session.id + ':' + a.session.deviceWorkspace.status) },
    };
    const run = () => (SessionEffects.prototype as any).validateSessionPaths.call(host, current) as Promise<void>;
    return { checks, marked, run };
  }

  it('checks each folder once and not again right after', async () => {
    const t = setup([bound('a', '/x'), bound('b', '/x'), bound('c', '/y')], () => true);
    await t.run();
    await t.run();
    expect(t.checks).toEqual(['/x', '/y']);
    expect(t.marked).toEqual([]);
  });

  it('marks every session of a missing folder, only once, and keeps checking it', async () => {
    const t = setup([bound('a', '/gone'), bound('b', '/gone', 'invalid_path'), bound('c', '/y')], (p) => p !== '/gone');
    await t.run();
    expect(t.marked).toEqual(['a:invalid_path']);
    await t.run();
    expect(t.checks.filter((p) => p === '/gone').length).toBe(2);
  });
});
