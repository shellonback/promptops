import { guardKey, judge, SlayerReading } from './token-slayer';

const reading = (over: Partial<SlayerReading> = {}): SlayerReading =>
  ({ footer: '', inputEmpty: true, contextTokens: null, contextWindow: null, ...over });

describe('Token Slayer — guardKey', () => {
  it('is shared by the sessions of a workspace and survives a restart', () => {
    const workspace = { path: '/work/app' };
    expect(guardKey({ id: 'a', workspaceId: 'w1', workspace })).toBe(guardKey({ id: 'b', workspaceId: 'w1', workspace }));
    expect(guardKey({ id: 'a', workspace })).toBe('/work/app');
    expect(guardKey({ id: 'local', dbId: 'db' })).toBe('db');
  });
});

describe('Token Slayer — judge', () => {
  it('compacts on its own above the threshold', () => {
    expect(judge(reading({ contextTokens: 210_000, contextWindow: 258_400 }), 70))
      .toEqual({ pct: 81, command: '/compact', auto: true });
    expect(judge(reading({ contextTokens: 100_000, contextWindow: 1_000_000 }), 70).command).toBeNull();
  });

  it('never sends over a draft or when the input is not on screen', () => {
    const full = { contextTokens: 900_000, contextWindow: 1_000_000 };
    expect(judge(reading({ ...full, inputEmpty: false }), 70)).toEqual({ pct: 90, command: '/compact', auto: false });
    expect(judge(reading({ ...full, inputEmpty: null }), 70).auto).toBeFalse();
  });

  it('follows the advice of the CLI and prefers its number', () => {
    expect(judge(reading({ footer: 'Context low (91% context used) · Run /compact', contextTokens: 10, contextWindow: 1000 }), 95))
      .toEqual({ pct: 91, command: '/compact', auto: true });
    expect(judge(reading({ footer: '12% context left' }), 80)).toEqual({ pct: 88, command: '/compact', auto: true });
  });

  it('only suggests when the tip is not backed by a reading', () => {
    expect(judge(reading({ footer: 'you can Run /compact later' }), 70)).toEqual({ pct: null, command: '/compact', auto: false });
    expect(judge(reading({ footer: 'Run /compact', contextTokens: 10_000, contextWindow: 1_000_000 }), 70).auto).toBeFalse();
  });

  it('never clears on its own', () => {
    expect(judge(reading({ footer: 'new task? /clear to save 120k tokens' }), 70))
      .toEqual({ pct: null, command: '/clear', auto: false });
  });
});
