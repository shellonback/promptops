import { signal } from '@angular/core';
import { TestBed, fakeAsync, flush, tick } from '@angular/core/testing';
import { Store } from '@ngrx/store';
import { TranslateService } from '@ngx-translate/core';
import { BehaviorSubject } from 'rxjs';
import { BuiltinPluginsService } from '../../plugins/builtin-plugins.service';
import { AgentActionNoticeService } from './agent-action-notice.service';
import { AgentChatService } from './agent-chat.service';
import { GoalLoopService } from './goal-loop.service';
import { SessionService } from './session.service';
import { SubAgentService } from './sub-agent.service';
import { TokenSlayerService } from './token-slayer.service';

const session = (id: string, workspaceId: string, status = 'idle', provider = 'claude-code-cli') => ({ id, workspaceId, status, provider });
const agent = (id: string, parentSessionId: string, status = 'idle', provider = 'codex') => ({ id, parentSessionId, status, provider });

describe('TokenSlayerService', () => {
  let sessions: BehaviorSubject<unknown[]>;
  let agents: ReturnType<typeof signal<unknown[]>>;
  let compactSession: jasmine.Spy;
  let read: jasmine.Spy;
  let slayer: TokenSlayerService;
  const full = { footer: '', inputEmpty: true, contextTokens: 900, contextWindow: 1000 };
  const original = (window as any).promptops;

  const settle = (ms = 0) => { TestBed.flushEffects(); tick(ms); flush(); };
  const compacted = () => compactSession.calls.allArgs().map(([s, a]) => a ?? s).sort();

  beforeEach(() => {
    localStorage.removeItem('po.tokenSlayer');
    sessions = new BehaviorSubject<unknown[]>([session('s1', 'w1'), session('s2', 'w2')]);
    agents = signal<unknown[]>([agent('a1', 's1'), agent('a2', 's2'), agent('g1', 's1', 'idle', 'gemini-cli')]);
    compactSession = jasmine.createSpy().and.resolveTo(true);
    read = jasmine.createSpy().and.resolveTo(full);
    (window as any).promptops = { readTokenSlayer: read };
    TestBed.configureTestingModule({ providers: [
      { provide: Store, useValue: { select: () => sessions } },
      { provide: BuiltinPluginsService, useValue: { isOn: () => true } },
      { provide: SessionService, useValue: { compactSession } },
      { provide: SubAgentService, useValue: { allSubAgents: agents, activeSubAgents: signal([]) } },
      { provide: AgentChatService, useValue: { isChat: () => false } },
      { provide: GoalLoopService, useValue: { stateOf: () => undefined } },
      { provide: AgentActionNoticeService, useValue: { show: () => undefined } },
      { provide: TranslateService, useValue: { instant: (k: string) => k } },
    ] });
    slayer = TestBed.inject(TokenSlayerService);
    slayer.init();
  });

  afterEach(() => { (window as any).promptops = original; localStorage.removeItem('po.tokenSlayer'); });

  it('switching a workspace on compacts its full agents, and only those', fakeAsync(() => {
    settle();
    expect(compactSession).not.toHaveBeenCalled();
    slayer.toggleGuard('s1');
    expect(slayer.watchedCount('s1')).toBe(2);
    expect(slayer.isGuarding('s2')).toBeFalse();
    settle();
    expect(compacted()).toEqual(['a1', 's1']);
  }));

  it('covers agents that join later, at the end of their turn', fakeAsync(() => {
    read.and.resolveTo({ ...full, contextTokens: 10 });
    slayer.toggleGuard('s1'); settle();
    read.and.resolveTo(full);
    agents.update((l) => [...l, agent('a3', 's1', 'in_progress')]); settle();
    expect(compactSession).not.toHaveBeenCalled();
    agents.update((l) => l.map((a: any) => a.id === 'a3' ? { ...a, status: 'idle' } : a)); settle(3000);
    expect(compacted()).toEqual(['a3']);
  }));

  it('does not send twice in a row, nor once switched off', fakeAsync(() => {
    const turn = () => { for (const status of ['in_progress', 'idle']) { sessions.next([session('s1', 'w1', status)]); settle(3000); } };
    agents.set([]);
    slayer.toggleGuard('s1'); settle();
    turn();
    expect(compactSession).toHaveBeenCalledTimes(1);
    read.and.resolveTo({ ...full, contextTokens: 10 }); turn();
    slayer.toggleGuard('s1');
    read.and.resolveTo(full); turn();
    expect(compactSession).toHaveBeenCalledTimes(1);
  }));
});
