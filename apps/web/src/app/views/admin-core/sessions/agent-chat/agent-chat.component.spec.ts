import { ComponentFixture, TestBed } from '@angular/core/testing';
import { TranslateModule } from '@ngx-translate/core';
import { AgentChatComponent, CHAT_WINDOW, chatWindowStart, formatElapsed } from './agent-chat.component';
import { AgentChatService } from '../services/agent-chat.service';
import { ChatTimeline } from './chat-timeline';
import { SessionAssetsService } from '../services/session-assets.service';
import { VoiceAgentService } from '@/app/components/voice-agent/voice-agent.service';
import { signal } from '@angular/core';

class FakeChatService {
  readonly tl = new ChatTimeline();
  readonly queues = signal<ReadonlyMap<string, readonly string[]>>(new Map());
  private saved = '';
  draft = () => this.saved;
  setDraft = (_id: string, text: string) => (this.saved = text);
  enqueue = jasmine.createSpy('enqueue').and.callFake((id: string, text: string) => this.queues.set(new Map([[id, [...(this.queues().get(id) ?? []), text]]])));
  unqueue = jasmine.createSpy('unqueue').and.callFake((id: string, i: number) => {
    const list = [...(this.queues().get(id) ?? [])];
    const [taken] = list.splice(i, 1);
    this.queues.set(new Map([[id, list]]));
    return taken ?? null;
  });
  readonly lastError = signal<{ subAgentId: string; message: string } | null>(null);
  timeline = () => this.tl;
  hydrate = jasmine.createSpy('hydrate').and.resolveTo();
  send = jasmine.createSpy('send').and.resolveTo(true);
  setAutoMode = jasmine.createSpy('setAutoMode').and.resolveTo(true);
  stop = jasmine.createSpy('stop').and.resolveTo();
  answerPermission = jasmine.createSpy('answerPermission').and.resolveTo(true);
}

describe('AgentChatComponent', () => {
  let fixture: ComponentFixture<AgentChatComponent>;
  let svc: FakeChatService;
  const el = () => fixture.nativeElement as HTMLElement;

  beforeEach(async () => {
    svc = new FakeChatService();
    await TestBed.configureTestingModule({
      imports: [AgentChatComponent, TranslateModule.forRoot()],
      providers: [
        { provide: AgentChatService, useValue: svc },
        { provide: SessionAssetsService, useValue: { uploadFiles: async () => [], agentPathsInline: () => '' } },
        { provide: VoiceAgentService, useValue: { captureAndTranscribe: async () => ({ ok: false }), stopCapture: () => {} } },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(AgentChatComponent);
    fixture.componentInstance.subAgentId = 'sa1';
    fixture.detectChanges();
  });

  afterEach(() => fixture.destroy());

  it('formats elapsed time', () => {
    expect(formatElapsed(900)).toBe('0s');
    expect(formatElapsed(42_000)).toBe('42s');
    expect(formatElapsed(187_000)).toBe('3m 07s');
  });

  it('shows the auto mode switch only when the app reports it, and flips it', () => {
    expect(el().querySelector('.ac-auto')).toBeNull();
    svc.tl.apply([{ kind: 'auto_mode', on: true }]);
    fixture.detectChanges();
    const button = el().querySelector<HTMLButtonElement>('.ac-auto')!;
    expect(button.getAttribute('aria-pressed')).toBe('true');
    button.click();
    expect(svc.setAutoMode).toHaveBeenCalledWith('sa1', false);
    svc.tl.apply([{ kind: 'auto_mode', on: false }]);
    fixture.detectChanges();
    expect(button.getAttribute('aria-pressed')).toBe('false');
  });

  it('asks for the log when it mounts empty', () => {
    expect(svc.hydrate).toHaveBeenCalledWith('sa1');
    expect(el().querySelector('.ac-empty')).not.toBeNull();
  });

  it('streams into the same message element', () => {
    svc.tl.apply([{ kind: 'user', id: 'u1', text: 'hello' }, { kind: 'turn_start' }, { kind: 'text_delta', messageId: 'm:0', delta: 'One' }]);
    fixture.detectChanges();
    const first = el().querySelector('app-agent-chat-message');
    const user = el().querySelector('.ac-user-bubble');
    expect(first?.textContent).toContain('One');

    svc.tl.apply([{ kind: 'text_delta', messageId: 'm:0', delta: ' two **three**' }]);
    fixture.detectChanges();
    expect(el().querySelector('app-agent-chat-message')).toBe(first);
    expect(el().querySelector('.ac-user-bubble')).toBe(user);
    expect(first?.querySelector('strong')?.textContent).toBe('three');
    expect(el().querySelector('.ac-working')).not.toBeNull();
  });

  it('keeps links openable and code copyable after sanitizing', async () => {
    svc.tl.apply([{ kind: 'turn_start' }, { kind: 'text_delta', messageId: 'm:0', delta: 'See [doc](https://example.com/a)\n\n```ts\nconst a = 1;\n```' }]);
    fixture.detectChanges();
    const link = el().querySelector('app-agent-chat-message a') as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('https://example.com/a');
    expect(link.target).toBe('_blank');
    const copy = el().querySelector('app-agent-chat-message .md-copy') as HTMLElement;
    expect(copy.getAttribute('role')).toBe('button');
    expect(copy.getAttribute('tabindex')).toBe('0');

    const written: string[] = [];
    const bridge = (window as any).promptops;
    (window as any).promptops = { ...(bridge ?? {}), clipboardWrite: (t: string) => { written.push(t); return Promise.resolve({ ok: true }); } };
    copy.click();
    await fixture.whenStable();
    await Promise.resolve();
    expect(written).toEqual(['const a = 1;']);
    // Put back as it was: a leftover empty bridge makes other specs believe they run in the desktop app.
    if (bridge === undefined) delete (window as any).promptops;
    else (window as any).promptops = bridge;
  });

  it('sends on Enter, not on Shift+Enter, and clears the draft', async () => {
    const input = el().querySelector('.ac-input') as HTMLTextAreaElement;
    input.value = 'do this';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true }));
    expect(svc.send).not.toHaveBeenCalled();

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await new Promise((r) => setTimeout(r));
    expect(svc.send).toHaveBeenCalledOnceWith('sa1', 'do this');
    fixture.detectChanges();
    expect((el().querySelector('.ac-input') as HTMLTextAreaElement).value).toBe('');
  });

  it('shows stop instead of send while a turn runs, and stop interrupts it', () => {
    svc.tl.apply([{ kind: 'turn_start' }]);
    fixture.detectChanges();
    const stop = el().querySelector('.ac-stop') as HTMLButtonElement;
    expect(stop).not.toBeNull();
    stop.click();
    expect(svc.stop).toHaveBeenCalledWith('sa1');
  });

  it('shows a permission card and sends the user decision, never one of its own', async () => {
    svc.tl.apply([
      { kind: 'turn_start' },
      { kind: 'permission_request', requestId: 'r1', toolName: 'Write', title: 'hello.txt', input: { file_path: '/w/hello.txt' }, canAlways: true },
    ]);
    fixture.detectChanges();
    expect(svc.answerPermission).not.toHaveBeenCalled();
    const buttons = el().querySelectorAll<HTMLButtonElement>('.ac-permission-actions .ac-btn');
    expect(buttons.length).toBe(3);
    expect(el().querySelector('.ac-permission-detail')?.textContent).toContain('/w/hello.txt');

    buttons[2].click(); // Deny
    await new Promise((r) => setTimeout(r));
    expect(svc.answerPermission).toHaveBeenCalledOnceWith('sa1', 'r1', 'deny');

    svc.tl.apply([{ kind: 'permission_resolved', requestId: 'r1', decision: 'deny' }]);
    fixture.detectChanges();
    expect(el().querySelector('.ac-permission-actions')).toBeNull();
    expect(el().querySelector('.ac-permission-outcome')?.getAttribute('data-decision')).toBe('deny');
  });

  it('expands a tool output on demand', () => {
    svc.tl.apply([
      { kind: 'tool_start', toolId: 't1', name: 'Bash' },
      { kind: 'tool_input', toolId: 't1', input: { command: 'ls' } },
      { kind: 'tool_end', toolId: 't1', isError: false, output: 'file.txt' },
    ]);
    fixture.detectChanges();
    expect(el().querySelector('.ac-tool-output')).toBeNull();
    (el().querySelector('.ac-tool-row') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(el().querySelector('.ac-tool-output')?.textContent).toBe('file.txt');
  });

  it('queues a message written while a turn runs, and lets the user edit or drop it', async () => {
    svc.tl.apply([{ kind: 'turn_start' }]);
    fixture.detectChanges();
    const input = el().querySelector('.ac-input') as HTMLTextAreaElement;
    input.value = 'then do this too';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await new Promise((r) => setTimeout(r));
    fixture.detectChanges();

    expect(svc.send).not.toHaveBeenCalled();
    expect(svc.enqueue).toHaveBeenCalledOnceWith('sa1', 'then do this too');
    expect(el().querySelector('.ac-queued-text')?.textContent).toBe('then do this too');
    expect(input.value).toBe('');

    (el().querySelectorAll('.ac-queued .ac-icon-btn')[0] as HTMLButtonElement).click(); // edit
    fixture.detectChanges();
    expect(input.value).toBe('then do this too');
    expect(el().querySelector('.ac-queued')).toBeNull();
  });

  it('keeps the draft across a remount', () => {
    const input = el().querySelector('.ac-input') as HTMLTextAreaElement;
    input.value = 'draft';
    input.dispatchEvent(new Event('input'));
    fixture.destroy();
    fixture = TestBed.createComponent(AgentChatComponent);
    fixture.componentInstance.subAgentId = 'sa1';
    fixture.detectChanges();
    expect((el().querySelector('.ac-input') as HTMLTextAreaElement).value).toBe('draft');
  });

  it('keeps following the output unless the user scrolls up', () => {
    const scroller = el().querySelector('.ac-scroll') as HTMLElement;
    const pinned = () => el().querySelector('.ac-jump') === null;
    // A late scroll event far from the bottom, not caused by the user: still pinned.
    scroller.dispatchEvent(new Event('scroll'));
    fixture.detectChanges();
    expect(pinned()).toBeTrue();

    scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -40 }));
    fixture.detectChanges();
    expect(pinned()).toBeFalse();

    (el().querySelector('.ac-jump') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(pinned()).toBeTrue();
  });

  describe('long conversations', () => {
    const rows = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, i) => ({ kind: 'user' as const, id: `u${from + i}`, text: `line ${from + i}` }));
    const shown = () => Array.from(el().querySelectorAll('.ac-user-bubble')).map((e) => e.textContent);
    const settle = async () => { fixture.detectChanges(); await new Promise((r) => setTimeout(r, 60)); fixture.detectChanges(); };
    const setup = async (count: number) => {
      const box = el();
      box.style.height = '300px';
      (box.querySelector('.agent-chat') as HTMLElement).style.height = '300px';
      svc.tl.reset(rows(0, count), false);
      await settle();
      return box.querySelector('.ac-scroll') as HTMLElement;
    };
    const readBack = async (scroller: HTMLElement, top: number) => {
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -40 }));
      scroller.scrollTop = top;
      scroller.dispatchEvent(new Event('scroll')); // the browser delivers its own late when the tab is throttled
      await settle();
    };

    it('picks the first row to draw', () => {
      expect(chatWindowStart(10, null, true)).toBe(0);
      expect(chatWindowStart(500, null, true)).toBe(500 - CHAT_WINDOW);
      expect(chatWindowStart(501, 420, true)).toBe(420);
      expect(chatWindowStart(600, 420, true)).toBe(600 - CHAT_WINDOW);
      expect(chatWindowStart(600, 420, false)).toBe(420);
      expect(chatWindowStart(3, 420, true)).toBe(0);
    });

    it('draws only the latest rows and stays at the bottom', async () => {
      const scroller = await setup(400);
      expect(shown().length).toBe(CHAT_WINDOW);
      expect(shown().at(-1)).toBe('line 399');
      const gap = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
      for (let i = 0; i < 40 && gap() >= 2; i++) await settle(); // the size observer runs with the next frame
      expect(gap()).toBeLessThan(2);
    });

    it('brings back every earlier row, in order, without moving the text on screen', async () => {
      const scroller = await setup(400);
      const row = el().querySelectorAll('.ac-user-bubble')[5] as HTMLElement;
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -40 }));
      scroller.scrollTop = 200;
      const before = row.getBoundingClientRect().top;
      scroller.dispatchEvent(new Event('scroll'));
      await settle();
      expect(shown().length).toBeGreaterThan(CHAT_WINDOW);
      expect(Math.abs(row.getBoundingClientRect().top - before)).toBeLessThan(2);
      for (let i = 0; i < 12 && shown().length < 400; i++) await readBack(scroller, 0);
      expect(shown()).toEqual(rows(0, 400).map((r) => r.text));
    });

    it('takes nothing away while the user reads back, and trims once back at the bottom', async () => {
      const scroller = await setup(400);
      await readBack(scroller, 200);
      const first = shown()[0];
      svc.tl.apply(rows(400, 700));
      await settle();
      expect(shown()[0]).toBe(first);
      (el().querySelector('.ac-jump') as HTMLButtonElement).click();
      await settle();
      expect(shown().length).toBe(CHAT_WINDOW);
      expect(shown().at(-1)).toBe('line 699');
    });

    it('never drops a request still waiting for the user', async () => {
      await setup(10);
      svc.tl.apply([
        { kind: 'turn_start' },
        { kind: 'permission_request', requestId: 'r9', toolName: 'Write', title: 'x', input: {}, canAlways: false },
        ...rows(10, 400),
      ]);
      await settle();
      expect(el().querySelector('.ac-permission-actions')).not.toBeNull();
    });
  });
});
