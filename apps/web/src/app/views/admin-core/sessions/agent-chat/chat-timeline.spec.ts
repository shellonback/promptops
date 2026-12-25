import { ChatEvent, ChatTimeline, toolDetail, withoutPreamble } from './chat-timeline';

const delta = (messageId: string, d: string): ChatEvent => ({ kind: 'text_delta', messageId, delta: d });

describe('ChatTimeline', () => {
  it('streams tokens into one message without touching the list', () => {
    const t = new ChatTimeline();
    t.apply([{ kind: 'user', id: 'u1', text: 'hello' }, { kind: 'turn_start' }, delta('m:0', 'Good')]);
    const list = t.items();
    expect(list.map((i) => i.kind)).toEqual(['user', 'assistant']);

    t.apply([delta('m:0', ' mor'), delta('m:0', 'ning')]);
    t.apply([delta('m:0', '!')]);

    // Same array instance: the @for over items() has nothing to re-render.
    expect(t.items()).toBe(list);
    const msg = list[1];
    expect(msg.kind === 'assistant' && msg.text()).toBe('Good morning!');
  });

  it('keeps separate messages for separate content blocks', () => {
    const t = new ChatTimeline();
    t.apply([delta('m:0', 'before'), { kind: 'tool_start', toolId: 't1', name: 'Read' }, delta('m2:0', 'after')]);
    expect(t.items().map((i) => i.id)).toEqual(['a:m:0', 't:t1', 'a:m2:0']);
  });

  it('tracks a tool call from running to done with its one-line detail', () => {
    const t = new ChatTimeline();
    t.apply([{ kind: 'turn_start' }, { kind: 'tool_start', toolId: 't1', name: 'Bash' }]);
    const item = t.items()[0];
    if (item.kind !== 'tool') return fail('expected a tool row');
    expect(item.tool().status).toBe('running');

    t.apply([
      { kind: 'tool_input', toolId: 't1', input: { command: 'ls -la\necho x' } },
      { kind: 'tool_end', toolId: 't1', isError: false, output: 'total 0' },
    ]);
    expect(item.tool()).toEqual({ name: 'Bash', detail: 'ls -la', status: 'done', output: 'total 0' });
  });

  it('marks a failed tool as error', () => {
    const t = new ChatTimeline();
    t.apply([{ kind: 'turn_start' }, { kind: 'tool_start', toolId: 't1', name: 'Bash' }, { kind: 'tool_end', toolId: 't1', isError: true, output: 'boom' }]);
    const item = t.items()[0];
    expect(item.kind === 'tool' && item.tool().status).toBe('error');
  });

  it('keeps a permission request open until the user answers', () => {
    const t = new ChatTimeline();
    t.apply([
      { kind: 'turn_start' },
      { kind: 'permission_request', requestId: 'r1', toolName: 'Write', title: 'hello.txt', input: { file_path: '/w/hello.txt' }, canAlways: true },
    ]);
    const item = t.items()[0];
    if (item.kind !== 'permission') return fail('expected a permission card');
    expect(item.permission().decision).toBeNull();
    expect(item.permission().detail).toBe('/w/hello.txt');
    expect(t.pendingPermissions()).toBe(1);

    t.apply([{ kind: 'permission_resolved', requestId: 'r1', decision: 'deny' }]);
    expect(item.permission().decision).toBe('deny');
    expect(t.pendingPermissions()).toBe(0);
  });

  it('closes the turn: footer row, no tool left running, no card left open', () => {
    const t = new ChatTimeline();
    t.apply([
      { kind: 'turn_start' },
      { kind: 'tool_start', toolId: 't1', name: 'Bash' },
      { kind: 'permission_request', requestId: 'r1', toolName: 'Bash', title: 'rm', input: {}, canAlways: false },
    ]);
    expect(t.turnActive()).toBeTrue();

    t.apply([{ kind: 'turn_end', status: 'interrupted', durationMs: 4200 }]);
    expect(t.turnActive()).toBeFalse();
    const [tool, perm, end] = t.items();
    expect(tool.kind === 'tool' && tool.tool().status).toBe('done');
    expect(perm.kind === 'permission' && perm.permission().decision).toBe('canceled');
    expect(end).toEqual(jasmine.objectContaining({ kind: 'turn', status: 'interrupted', durationMs: 4200 }));
  });

  it('restores a snapshot of a turn still running without settling it', () => {
    const t = new ChatTimeline();
    t.reset(
      [
        { kind: 'user', id: 'u1', text: 'go' },
        delta('m:0', 'ok'),
        { kind: 'tool_start', toolId: 't1', name: 'Bash' },
        { kind: 'permission_request', requestId: 'r1', toolName: 'Bash', title: 'x', input: {}, canAlways: false },
      ],
      true,
      3000,
    );
    expect(t.turnActive()).toBeTrue();
    expect(t.turnStartedAt()).not.toBeNull();
    const [, , tool, perm] = t.items();
    expect(tool.kind === 'tool' && tool.tool().status).toBe('running');
    expect(perm.kind === 'permission' && perm.permission().decision).toBeNull();
  });

  it('restores history of a finished conversation with nothing in progress', () => {
    const t = new ChatTimeline();
    t.reset([{ kind: 'tool_start', toolId: 't1', name: 'Read' }], false);
    const item = t.items()[0];
    expect(item.kind === 'tool' && item.tool().status).toBe('done');
    expect(t.turnActive()).toBeFalse();
  });

  it('picks the most telling field of a tool input', () => {
    expect(toolDetail({ file_path: '/a/b.ts', content: 'x' })).toBe('/a/b.ts');
    expect(toolDetail({ pattern: 'foo' })).toBe('foo');
    expect(toolDetail({ file_path: '/Users/x/projects/bank/api/src/cards.js' })).toBe('…/api/src/cards.js');
    expect(toolDetail({ command: '/usr/bin/env node build.js' })).toBe('/usr/bin/env node build.js');
    expect(toolDetail(null)).toBe('');
  });

  it('shows only what the user wrote when a spawned prompt carries the mode preamble', () => {
    const pre = 'You are a specialized sub-agent running inside PromptOps Manager and executed via Claude Code.\n\nACTIVE MODE: Sprint\n\n---\n';
    expect(withoutPreamble(pre + 'Package it.\n---\nThen stop.')).toBe('Package it.\n---\nThen stop.');
    expect(withoutPreamble('Hello')).toBe('Hello');
  });
});
