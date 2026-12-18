import { PluginQuestionsState, QUESTION_LIMITS, QuestionHookEvent, applyQuestionEvent, cleanText } from './plugin-questions.service';

/** Payload come li emette `dispatch_hook_event` (desktop-app-v2/src-tauri/src/commands/hook.rs). */
const askPayload = (sessionId = 'sess-1'): QuestionHookEvent => ({
  type: 'tool-use',
  sessionId,
  workspace: '/Users/me/repo',
  cwd: '/Users/me/repo',
  timestamp: '2026-12-07T10:00:00.000Z',
  hookEvent: 'PreToolUse',
  toolName: 'AskUserQuestion',
  toolInput: {
    questions: [
      {
        question: 'Which database should we use?',
        header: 'Database',
        multiSelect: false,
        options: [
          { label: 'Postgres', description: 'Relational, battle tested' },
          { label: 'SQLite', description: 'Single file' },
        ],
      },
      { question: 'Which features?', header: 'Features', multiSelect: true, options: [{ label: 'Auth', description: '' }, { label: 'Billing' }] },
    ],
  },
} as QuestionHookEvent);

describe('applyQuestionEvent (sessions:questions)', () => {
  let n: number;
  let lastTool: Map<string, string>;
  const ctx = () => ({ now: '2026-12-07T11:00:00.000Z', nextId: () => `q${++n}`, lastTool });
  const apply = (s: PluginQuestionsState, ev: QuestionHookEvent) => applyQuestionEvent(s, ev, ctx());

  beforeEach(() => {
    n = 0;
    lastTool = new Map();
  });

  it('turns an AskUserQuestion PreToolUse into one entry per question, without paths or tool input', () => {
    const s = apply({}, askPayload());
    expect(s['sess-1'].length).toBe(2);
    const [a, b] = s['sess-1'];
    expect(a).toEqual({
      id: 'q1', sessionId: 'sess-1', agentId: 'main', kind: 'question', header: 'Database', question: 'Which database should we use?',
      options: [{ label: 'Postgres', description: 'Relational, battle tested' }, { label: 'SQLite', description: 'Single file' }],
      multiSelect: false, since: '2026-12-07T10:00:00.000Z',
    });
    expect(b.multiSelect).toBeTrue();
    expect(b.options[1]).toEqual({ label: 'Billing', description: '' });
    expect(JSON.stringify(s)).not.toContain('/Users/me');
  });

  it('clears questions on PostToolUse of AskUserQuestion, Stop, SessionEnd and UserPromptSubmit', () => {
    const asked = apply({}, askPayload());
    expect(apply(asked, { type: 'tool-use', sessionId: 'sess-1', hookEvent: 'PostToolUse', toolName: 'AskUserQuestion' })['sess-1']).toBeUndefined();
    expect(apply(asked, { type: 'stop', sessionId: 'sess-1' })['sess-1']).toBeUndefined();
    expect(apply(asked, { type: 'session-end', sessionId: 'sess-1' })['sess-1']).toBeUndefined();
    expect(apply(asked, { type: 'generic', sessionId: 'sess-1', hookEvent: 'UserPromptSubmit' })['sess-1']).toBeUndefined();
    // Another tool finishing does not touch the questions.
    expect(apply(asked, { type: 'tool-use', sessionId: 'sess-1', hookEvent: 'PostToolUse', toolName: 'Read' })).toBe(asked);
    // Different sessions stay separate.
    const two = apply(asked, askPayload('sess-2'));
    expect(apply(two, { type: 'stop', sessionId: 'sess-1' })['sess-2'].length).toBe(2);
  });

  it('records a permission request with the tool name only', () => {
    let s = apply({}, { type: 'tool-use', sessionId: 's', hookEvent: 'PreToolUse', toolName: 'Bash', toolInput: { command: 'rm -rf /secret' } });
    expect(s).toEqual({});
    s = apply(s, { type: 'notification', sessionId: 's', notificationType: 'permission_prompt', message: 'Claude needs your permission to use Bash' });
    expect(s['s'].length).toBe(1);
    expect(s['s'][0]).toEqual(jasmine.objectContaining({ kind: 'permission', question: 'Permission to use Bash', options: [], multiSelect: false }));
    expect(JSON.stringify(s)).not.toContain('rm -rf');
    // With no name in the message the last tool called is used.
    const t = apply({}, { type: 'notification', sessionId: 's', notificationType: 'permission_prompt', message: 'Needs approval' });
    expect(t['s'][0].question).toBe('Permission to use Bash');
    // The tool starts (PostToolUse) or another one arrives: the request is closed.
    expect(apply(s, { type: 'tool-use', sessionId: 's', hookEvent: 'PostToolUse', toolName: 'Bash' })['s']).toBeUndefined();
    expect(apply(s, { type: 'tool-use', sessionId: 's', hookEvent: 'PreToolUse', toolName: 'Edit' })['s']).toBeUndefined();
    // idle_prompt is not a question.
    expect(apply({}, { type: 'notification', sessionId: 's', notificationType: 'idle_prompt', message: 'Claude is waiting' })).toEqual({});
  });

  it('caps strings, options and entries per session, and ignores junk', () => {
    const many = Array.from({ length: 30 }, (_, i) => ({
      question: 'Q'.repeat(5000) + i, header: 'H'.repeat(200), multiSelect: 'yes',
      options: Array.from({ length: 40 }, (_, j) => ({ label: 'L'.repeat(1000) + j, description: 'D'.repeat(2000) })),
    }));
    const s = apply({}, { ...askPayload(), toolInput: { questions: many } });
    const list = s['sess-1'];
    expect(list.length).toBe(QUESTION_LIMITS.perSession);
    expect(list[0].question.length).toBe(QUESTION_LIMITS.question);
    expect(list[0].header.length).toBe(QUESTION_LIMITS.header);
    expect(list[0].multiSelect).toBeFalse();
    expect(list[0].options.length).toBe(QUESTION_LIMITS.optionsPerQuestion);
    expect(list[0].options[0].label.length).toBe(QUESTION_LIMITS.label);
    expect(list[0].options[0].description.length).toBe(QUESTION_LIMITS.description);

    // Many requests in a row never exceed the cap.
    let t: PluginQuestionsState = {};
    for (let i = 0; i < 5; i++) t = apply(t, { ...askPayload(), toolInput: { questions: many } });
    expect(t['sess-1'].length).toBe(QUESTION_LIMITS.perSession);

    const empty: PluginQuestionsState = {};
    expect(apply(empty, { ...askPayload(), toolInput: { questions: 'nope' } })).toBe(empty);
    expect(apply(empty, { ...askPayload(), sessionId: '' })).toBe(empty);
    expect(apply(empty, { ...askPayload(), sessionId: 7 })).toBe(empty);
    expect(apply(empty, null as unknown as QuestionHookEvent)).toBe(empty);
    expect(apply(empty, { ...askPayload(), toolInput: { questions: [{ header: 'no text' }, null, 3] } })).toBe(empty);
    expect(apply(empty, { ...askPayload(), timestamp: 'not a date' })['sess-1'][0].since).toBe('2026-12-07T11:00:00.000Z');
  });

  it('strips control characters', () => {
    expect(cleanText('a\u0000b\u001bc\nd', 50)).toBe('abc\nd');
    expect(cleanText(42, 10)).toBe('');
  });
});
