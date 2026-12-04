import { describeSchedule, skipReason } from './automations.service';

describe('automations helpers', () => {
  it('describes each kind of schedule', () => {
    expect(describeSchedule({ kind: 'daily', time: '18:00', weekday: 0, minutes: 0 })).toBe('Daily at 18:00');
    expect(describeSchedule({ kind: 'weekdays', time: '09:00', weekday: 0, minutes: 0 })).toBe('Weekdays at 09:00');
    expect(describeSchedule({ kind: 'weekly', time: '09:00', weekday: 0, minutes: 0 })).toBe('Mondays at 09:00');
    expect(describeSchedule({ kind: 'interval', time: '', weekday: 0, minutes: 30 })).toBe('Every 30 min');
    expect(describeSchedule({ kind: 'interval', time: '', weekday: 0, minutes: 120 })).toBe('Every 2 h');
  });

  it('skips a run when the session cannot host an agent', () => {
    expect(skipReason(undefined)).toContain('not open');
    expect(skipReason({ standby: true, status: 'idle' })).toContain('standby');
    expect(skipReason({ standby: false, status: 'off' })).toContain('stopped');
    expect(skipReason({ standby: false, status: 'idle' })).toBeNull();
    expect(skipReason({ standby: false, status: 'working' })).toBeNull();
  });
});
