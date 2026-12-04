import { ComponentFixture, TestBed } from '@angular/core/testing';
import { TranslateModule } from '@ngx-translate/core';
import { AgentChatComponent, formatElapsed } from './agent-chat.component';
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
    (window as any).promptops = { ...((window as any).promptops ?? {}), clipboardWrite: (t: string) => { written.push(t); return Promise.resolve({ ok: true }); } };
    copy.click();
    await fixture.whenStable();
    await Promise.resolve();
    expect(written).toEqual(['const a = 1;']);
    delete (window as any).promptops.clipboardWrite;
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
});
