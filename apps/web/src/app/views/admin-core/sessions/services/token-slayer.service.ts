import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { Store } from '@ngrx/store';
import { TranslateService } from '@ngx-translate/core';
import { getSessions } from '../../../../../store/sessions/session.selectors';
import { isDetachedWindow, sessionWindowId } from '../../../../detached/detached-window';
import { BuiltinPluginsService } from '../../plugins/builtin-plugins.service';
import { AgentActionNoticeService } from './agent-action-notice.service';
import { AgentChatService } from './agent-chat.service';
import { GoalLoopService } from './goal-loop.service';
import { SessionService } from './session.service';
import { SubAgentService } from './sub-agent.service';
import { SLAYER_DEFAULT_THRESHOLD, SLAYER_PROVIDERS, SLAYER_THRESHOLDS, SlayerReading, SlayerVerdict, guardKey, judge } from './token-slayer';

const PREFS_KEY = 'po.tokenSlayer';
/** Lets the CLI draw its tips and write its log after the turn ends. */
const SETTLE_MS = 2500;
const BUSY = ['running', 'in_progress', 'waiting_input'];
const ALIVE = [...BUSY, 'idle', 'completed'];
const MAIN_PANE_ID = '__main__';

interface Target { key: string; sessionId: string; subAgentId?: string; status: string; provider: string }

/**
 * Built-in plugin Token Slayer (Claude Code and Codex). When a turn ends it
 * reads the advice the CLI shows and how full the context is. In the
 * workspaces switched on from the bottom bar it sends /compact by itself, to
 * every agent there; elsewhere it offers the command on the terminal toolbar.
 */
@Injectable({ providedIn: 'root' })
export class TokenSlayerService {
  private builtins = inject(BuiltinPluginsService);
  private sessions = inject(SessionService);
  private subAgents = inject(SubAgentService);
  private goals = inject(GoalLoopService);
  private chat = inject(AgentChatService);
  private notices = inject(AgentActionNoticeService);
  private translate = inject(TranslateService);
  private sessionList = toSignal(inject(Store).select(getSessions), { initialValue: [] });

  /** Workspaces under watch (see guardKey). Off until the person switches one on. */
  private readonly guarded = signal<ReadonlySet<string>>(new Set());
  readonly threshold = signal<number>(SLAYER_DEFAULT_THRESHOLD);
  readonly verdicts = signal<Record<string, SlayerVerdict>>({});
  readonly available = computed(() => this.builtins.isOn('token-slayer') && !!this.api?.readTokenSlayer);

  private statuses = new Map<string, string>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Already compacted and not yet seen below the threshold: no second /compact in a row. */
  private spent = new Set<string>();
  private started = false;

  private targets = computed<Target[]>(() => {
    if (!this.available()) return [];
    const agents = new Map([...this.subAgents.allSubAgents(), ...this.subAgents.activeSubAgents()].map((a) => [a.id, a]));
    return [
      ...this.sessionList().filter((s) => !s.standbyAt)
        .map((s) => ({ key: s.id, sessionId: s.id, status: s.status as string, provider: s.provider as string })),
      ...[...agents.values()].filter((a) => a.id !== MAIN_PANE_ID && a.executionMode !== 'worker')
        .map((a) => ({ key: a.id, sessionId: a.parentSessionId, subAgentId: a.id, status: a.status as string, provider: a.provider as string })),
    ].filter((t) => SLAYER_PROVIDERS.includes(t.provider));
  });

  private watcher = effect(() => {
    const targets = this.targets();
    untracked(() => this.onTargets(targets));
  });

  constructor() {
    try {
      const saved = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') as { guarded?: unknown; threshold?: unknown };
      if (Array.isArray(saved.guarded)) this.guarded.set(new Set(saved.guarded.filter((k): k is string => typeof k === 'string')));
      if ((SLAYER_THRESHOLDS as readonly unknown[]).includes(saved.threshold)) this.threshold.set(saved.threshold as number);
    } catch { /* defaults */ }
  }

  private get api(): { readTokenSlayer?: (sessionId: string, subAgentId?: string) => Promise<SlayerReading | null> } | undefined {
    return (window as unknown as { promptops?: any }).promptops;
  }

  /** Main window only: a second reader would send the command twice. */
  init(): void { this.started = !isDetachedWindow() && !sessionWindowId(); }

  supports(provider?: string): boolean {
    return this.available() && !!provider && SLAYER_PROVIDERS.includes(provider);
  }

  isGuarding(sessionId: string): boolean {
    const key = this.keyOf(sessionId);
    return !!key && this.guarded().has(key);
  }

  /** Agents under watch in the workspace of `sessionId`, across its sessions. */
  watchedCount(sessionId: string): number {
    return this.isGuarding(sessionId) ? this.inWorkspaceOf(sessionId).length : 0;
  }

  /** Switches the whole workspace. On = agents already idle are checked right away. */
  toggleGuard(sessionId: string): void {
    const key = this.keyOf(sessionId);
    if (!key) return;
    const next = new Set(this.guarded());
    if (!next.delete(key)) next.add(key);
    this.guarded.set(next);
    this.persist();
    if (next.has(key)) for (const t of this.inWorkspaceOf(sessionId)) if (!BUSY.includes(t.status)) this.schedule(t, 0);
  }

  private keyOf(sessionId: string): string | null {
    const session = this.sessionList().find((s) => s.id === sessionId);
    return session ? guardKey(session) : null;
  }

  private inWorkspaceOf(sessionId: string): Target[] {
    const key = this.keyOf(sessionId);
    return this.targets().filter((t) => this.keyOf(t.sessionId) === key && ALIVE.includes(t.status));
  }

  setThreshold(threshold: number): void { this.threshold.set(threshold); this.persist(); }

  /** Toolbar click: runs the command on offer, otherwise switches the workspace. */
  async click(sessionId: string, subAgentId?: string): Promise<void> {
    const command = this.verdicts()[subAgentId ?? sessionId]?.command;
    if (command === '/compact') await this.compact(sessionId, subAgentId);
    // The conversation goes away with /clear: it is typed, the person presses Enter.
    else if (command === '/clear') await this.write(sessionId, subAgentId, command);
    else this.toggleGuard(sessionId);
  }

  private onTargets(targets: Target[]): void {
    if (!this.started) return;
    const live = new Set(targets.map((t) => t.key));
    for (const key of [...this.statuses.keys()]) if (!live.has(key)) this.forget(key);
    for (const t of targets) {
      const before = this.statuses.get(t.key);
      this.statuses.set(t.key, t.status);
      if (BUSY.includes(t.status)) this.cancel(t.key);
      else if (before && BUSY.includes(before) && (t.status === 'idle' || t.status === 'completed')) this.schedule(t);
    }
  }

  private schedule(t: Target, delayMs = SETTLE_MS): void {
    this.cancel(t.key);
    this.timers.set(t.key, setTimeout(() => { this.timers.delete(t.key); void this.check(t); }, delayMs));
  }

  private async check(t: Target): Promise<void> {
    if (t.subAgentId && this.chat.isChat(t.subAgentId)) return;
    const reading = await this.api?.readTokenSlayer?.(t.sessionId, t.subAgentId).catch(() => null);
    // A new turn may have started while reading.
    if (!reading || BUSY.includes(this.statuses.get(t.key) ?? 'in_progress')) return;
    const verdict = judge(reading, this.threshold());
    this.verdicts.update((all) => ({ ...all, [t.key]: verdict }));
    if (verdict.command !== '/compact') { this.spent.delete(t.key); return; }
    if (!verdict.auto || !this.isGuarding(t.sessionId) || this.spent.has(t.key) || this.goalRunning(t)) return;
    if (!await this.compact(t.sessionId, t.subAgentId)) return;
    const label = this.translate.instant('TOKEN_SLAYER.Sent', { pct: verdict.pct });
    this.notices.show(t.subAgentId ?? `main:${t.sessionId}`, label, () => undefined);
  }

  private async compact(sessionId: string, subAgentId?: string): Promise<boolean> {
    const key = subAgentId ?? sessionId;
    // Codex drops an Enter that comes too close to the text: it reads both as one paste.
    const provider = this.targets().find((t) => t.key === key)?.provider;
    if (!await this.sessions.compactSession(sessionId, subAgentId, provider === 'codex' ? 500 : undefined)) return false;
    this.spent.add(key);
    this.verdicts.update(({ [key]: _, ...rest }) => rest);
    return true;
  }

  private async write(sessionId: string, subAgentId: string | undefined, text: string): Promise<void> {
    if (subAgentId) await this.subAgents.writeToSubAgent(subAgentId, text);
    else await this.sessions.writeSession(sessionId, text, { countPrompt: false });
  }

  /** The goal loop writes the next prompt itself as soon as the turn ends. */
  private goalRunning(t: Target): boolean {
    return ['running', 'evaluating'].includes(this.goals.stateOf(t.key)?.phase ?? '');
  }

  private cancel(key: string): void {
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
  }

  private forget(key: string): void {
    this.cancel(key);
    this.statuses.delete(key);
    this.spent.delete(key);
    this.verdicts.update(({ [key]: _, ...rest }) => rest);
  }

  private persist(): void {
    try { localStorage.setItem(PREFS_KEY, JSON.stringify({ guarded: [...this.guarded()], threshold: this.threshold() })); } catch { /* in memory */ }
  }
}
