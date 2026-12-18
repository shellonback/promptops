import { buildUsageRows, shortAge } from './bottom-bar-usage.component';
import { ProviderUsageSnapshot } from '@/store/token-efficiency/token-efficiency.state';

const NOW = Date.parse('2026-12-16T12:00:00Z');

function snap(over: Partial<ProviderUsageSnapshot>): ProviderUsageSnapshot {
  return {
    sessionId: 's', provider: 'claude-code-cli', model: '', sections: [],
    sessionPercent: 0, sessionResets: '', weeklyPercent: 0, weeklyResets: '',
    extraUsageEnabled: false, timestamp: new Date(NOW - 60_000).toISOString(),
    ...over,
  };
}

describe('buildUsageRows', () => {
  it('keeps the newest reading per provider and orders worst first', () => {
    const rows = buildUsageRows({
      a: snap({ sessionId: 'a', sessionPercent: 10, weeklyPercent: 20, timestamp: new Date(NOW - 3_600_000).toISOString() }),
      b: snap({ sessionId: 'b', sessionPercent: 42, weeklyPercent: 8, sessionResets: 'at 3pm' }),
      c: snap({ sessionId: 'c', provider: 'codex', sessionPercent: 91, weeklyPercent: 30 }),
    }, NOW);
    expect(rows.map((r) => r.provider)).toEqual(['codex', 'claude-code-cli']);
    expect(rows[0].windows[0].tone).toBe('high');
    expect(rows[1].windows.map((w) => w.used)).toEqual([42, 8]);
    expect(rows[1].windows[0].resets).toBe('at 3pm');
    expect(rows[1].stale).toBeFalse();
  });

  it('marks old readings stale and adds the per-model weekly bucket', () => {
    const rows = buildUsageRows({
      a: snap({ sessionPercent: 85, modelWeeklyLabel: 'Current week (Fable)', modelWeeklyPercent: 12, timestamp: new Date(NOW - 2 * 3_600_000).toISOString() }),
    }, NOW);
    expect(rows[0].stale).toBeTrue();
    expect(rows[0].age).toBe('2h');
    expect(rows[0].windows.map((w) => [w.label, w.tone])).toEqual([['BOTTOM_BAR.USAGE.Session', 'warn'], ['Current week (Fable)', 'ok']]);
  });

  it('falls back to the CLI sections and skips providers without any quota window', () => {
    const rows = buildUsageRows({
      a: snap({ provider: 'gemini', sections: [{ label: 'Pro', percentUsed: 130, resetsLabel: '' }] }),
      b: snap({ provider: 'copilot' }),
    }, NOW);
    expect(rows.length).toBe(1);
    expect(rows[0].windows[0].used).toBe(100);
  });

  it('formats short ages', () => {
    expect([10_000, 12 * 60_000, 3 * 3_600_000, 50 * 3_600_000].map(shortAge)).toEqual(['<1m', '12m', '3h', '2d']);
  });
});
