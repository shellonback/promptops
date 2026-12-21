import { Injectable, Injector, inject, signal } from '@angular/core';
import { ClaudeHookService } from '../services/claude-hook.service';
import { BuiltinPluginsService } from '../../plugins/builtin-plugins.service';
import { FloorPlanService } from '../floor-plan/floor-plan.service';
import { SubAgentService } from '../services/sub-agent.service';

export type AutomationKind = 'daily' | 'weekdays' | 'weekly' | 'interval';
export interface AutomationSchedule { kind: AutomationKind; time: string; weekday: number; minutes: number }

export interface Automation {
  id: string;
  name: string;
  prompt: string;
  /** Session that hosts the launched agent. */
  sessionId: string;
  sessionName: string;
  /** Absent = the session's provider. */
  provider?: string | null;
  schedule: AutomationSchedule;
  enabled: boolean;
  createdAt?: number;
  nextRunAt?: number | null;
  lastRunAt?: number | null;
}

export type AutomationRunStatus = 'started' | 'done' | 'skipped' | 'error' | 'missed';
export interface AutomationRun {
  id: string;
  automationId: string;
  automationName: string;
  scheduledFor: number;
  at: number;
  status: AutomationRunStatus;
  detail: string;
  agentId?: string | null;
  manual: boolean;
  /** Recap at the end of the run: the agent's last message. */
  summary?: string;
  finishedAt?: number | null;
}

/** Automation requested by an agent via MCP (`promptops_automation_create`). `direct` = the user already picked "Create it now" in the terminal; otherwise they confirm it in the panel. */
export interface AutomationProposal { requestId: string; direct?: boolean; sessionId: string; name: string; prompt: string; schedule: AutomationSchedule }

interface AutomationStore { automations?: Automation[]; runs?: AutomationRun[] }
interface DuePayload { automation?: Automation; scheduledFor?: number; manual?: boolean }

export const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/** "Daily at 18:00", "Mondays at 09:00", "Every 30 min". */
export function describeSchedule(s: AutomationSchedule): string {
  switch (s.kind) {
    case 'daily': return `Daily at ${s.time}`;
    case 'weekdays': return `Weekdays at ${s.time}`;
    case 'weekly': return `${WEEKDAYS[s.weekday] ?? 'Monday'}s at ${s.time}`;
    default: return s.minutes % 60 === 0 ? `Every ${s.minutes / 60} h` : `Every ${s.minutes} min`;
  }
}

/** First meaningful line of the recap, without markdown, for lists and toasts. */
export function recapLine(summary: string | undefined, max = 160): string {
  const line = (summary ?? '').split('\n').map((l) => l.replace(/^[#>*\-\s]+/, '').replace(/[*_`]/g, '').trim()).find((l) => l.length > 0) ?? '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** Why an automation cannot start right now on this session, or null if it can. */
export function skipReason(session: { standby: boolean; status: string } | undefined): string | null {
  if (!session) return 'The session is not open in the app';
  if (session.standby || session.status === 'standby') return 'The session is in standby';
  if (session.status === 'off') return 'The session is stopped';
  return null;
}

/**
 * Built-in "Automations" plugin: a prompt that starts on its own at a set time, as an agent of a session.
 * The clock and the registry live in Rust (commands/automations.rs), which emits `automation:due`;
 * here the agent starts through the usual spawn (same checks as a manual spawn) and the outcome is reported.
 * Tauri only: without the bridge the panel stays empty and nothing starts.
 */
@Injectable({ providedIn: 'root' })
export class AutomationsService {
  private floor = inject(FloorPlanService);
  private subAgents = inject(SubAgentService);
  private builtins = inject(BuiltinPluginsService);
  private injector = inject(Injector);

  readonly mode = signal<'off' | 'full'>('off');
  readonly automations = signal<Automation[]>([]);
  readonly runs = signal<AutomationRun[]>([]);
  readonly available = signal(false);
  /** An agent's proposal waiting for Create or Cancel in the panel. */
  readonly proposal = signal<AutomationProposal | null>(null);
  /** Finished runs whose recap the user has not seen yet (badge in the sidebar). */
  readonly unseen = signal(0);

  private started = false;
  /** Launches in progress, per automation: a second due run while the first is starting is skipped. */
  private launching = new Set<string>();

  private get api(): any { return (window as any).promptops; }

  init(): void {
    const api = this.api;
    if (this.started || !api?.onAutomationDue || !api?.automationsList) return;
    this.started = true;
    this.available.set(true);
    api.onAutomationDue((_e: unknown, payload: DuePayload) => { void this.fire(payload); });
    api.onAutomationChanged?.(() => { void this.reload(); });
    api.onSubAgentTurnDone?.((_e: unknown, data: any) => { void this.onAgentStop(data); });
    api.onCtlAutomationCreate?.((_e: unknown, request: AutomationProposal) => { this.propose(request); });
    void this.reload();
  }

  open(): void { this.mode.set('full'); this.unseen.set(0); void this.reload().then(() => this.relinkAll()); }

  /**
   * A session's local id can change when the app restores it on a new start: the automation
   * would stay bound to an id that no longer exists ("session not open"). If the saved id is gone and exactly one
   * open session has the same name, the automation is relinked to that one and saved.
   */
  private async relink(automation: Automation): Promise<Automation> {
    const sessions = this.floor.snapshot().sessions;
    if (!automation.sessionName || sessions.some((s) => s.id === automation.sessionId)) return automation;
    const same = sessions.filter((s) => s.name === automation.sessionName);
    if (same.length !== 1) return automation;
    const fixed = { ...automation, sessionId: same[0].id };
    try { await this.save(fixed); } catch { /* retried on the next run */ }
    return fixed;
  }

  private async relinkAll(): Promise<void> {
    for (const a of this.automations()) await this.relink(a);
  }

  /** End of an agent's turn: if an automation launched it, the run closes with the recap and the user is notified. */
  private async onAgentStop(data: any): Promise<void> {
    if (!data?.agentId || !this.api.automationsFinishRun) return;
    const who = String(data.agentId);
    const run = this.runs().find((r) => r.status === 'started' && !!r.agentId && (who === r.agentId || who.endsWith(r.agentId)));
    if (!run?.agentId) return;
    const summary = String(data.lastMessage ?? '').trim();
    try { this.apply(await this.api.automationsFinishRun(run.agentId, summary)); } catch { return; }
    if (this.mode() !== 'full') this.unseen.update((n) => n + 1);
    this.injector.get(ClaudeHookService).notify({
      type: 'automation-done', sessionId: String(data.parentSessionId ?? ''), workspace: '', timestamp: new Date().toISOString(),
      title: `Automation finished: ${run.automationName}`, message: recapLine(summary, 220) || 'The agent finished its run.',
      notificationType: 'automation-done', subAgentId: run.agentId,
    });
  }
  close(): void { this.resolveProposal({ created: false, canceled: true, reason: 'The user closed the Automations panel: nothing was scheduled.' }); this.mode.set('off'); }

  /** An agent asks for an automation: created right away if the user picked that in the terminal, otherwise the panel opens with the form filled in. */
  private propose(request: AutomationProposal): void {
    if (!request?.requestId) return;
    const refuse = (error: string, code: string) => { void this.api.ctlAutomationReply?.(request.requestId, { error, code }); };
    if (!this.builtins.isOn('automations')) return refuse('The Automations plugin is off: the user can turn it on in Plugins.', 'plugin_off');
    if (request.direct) { void this.createDirect(request); return; }
    if (this.proposal()) return refuse('Another proposed automation is waiting for the user.', 'busy');
    if (!this.floor.snapshot().sessions.some((s) => s.id === request.sessionId)) return refuse('The session is not open in the app.', 'session_not_found');
    this.proposal.set(request);
    this.open();
  }

  /** Creation confirmed in the terminal: saved without changing view, and the user gets a notification. */
  private async createDirect(request: AutomationProposal): Promise<void> {
    const reply = (result: Record<string, unknown>) => { void this.api.ctlAutomationReply?.(request.requestId, result); };
    const session = this.floor.snapshot().sessions.find((s) => s.id === request.sessionId);
    if (!session) return reply({ error: 'The session is not open in the app.', code: 'session_not_found' });
    let made: Automation | undefined;
    try {
      const store: AutomationStore = await this.api.automationsSave({
        id: '', name: request.name, prompt: request.prompt, sessionId: session.id, sessionName: session.name,
        provider: null, enabled: true, schedule: request.schedule,
      });
      this.apply(store);
      // The registry appends: the last one is the one just created.
      made = store?.automations?.at(-1);
    } catch (err: any) {
      return reply({ error: String(err?.message || err || 'Could not save the automation.'), code: 'automation_failed' });
    }
    const name = made?.name ?? request.name;
    const schedule = describeSchedule(request.schedule);
    reply({ created: true, id: made?.id ?? null, name, session: session.name, schedule,
      nextRunAt: made?.nextRunAt ? new Date(made.nextRunAt).toISOString() : null, note: 'It runs only while PromptOps is open and the session is awake.' });
    this.injector.get(ClaudeHookService).notify({
      type: 'automation-created', sessionId: session.id, workspace: '', timestamp: new Date().toISOString(),
      title: `Automation created: ${name}`, message: `${schedule}. Edit or pause it in Automations.`, notificationType: 'automation-created',
    });
  }

  /** Outcome of the pending proposal (if any), sent to the agent that made it. */
  resolveProposal(result: Record<string, unknown>): void {
    const pending = this.proposal();
    if (!pending) return;
    this.proposal.set(null);
    void this.api.ctlAutomationReply?.(pending.requestId, result);
  }
  toggle(): void { if (this.mode() === 'full') this.close(); else this.open(); }

  async reload(): Promise<void> {
    if (!this.available()) return;
    try { this.apply(await this.api.automationsList()); } catch { /* the last state read stays */ }
  }

  async save(automation: Automation): Promise<void> {
    this.apply(await this.api.automationsSave(automation));
  }

  async remove(id: string): Promise<void> {
    this.apply(await this.api.automationsDelete(id));
  }

  async setEnabled(automation: Automation, enabled: boolean): Promise<void> {
    await this.save({ ...automation, enabled });
  }

  async runNow(id: string): Promise<void> {
    await this.api.automationsRunNow(id);
  }

  private apply(store: AutomationStore | null | undefined): void {
    this.automations.set(store?.automations ?? []);
    this.runs.set(store?.runs ?? []);
  }

  private async fire(payload: DuePayload): Promise<void> {
    const automation = payload?.automation;
    if (!automation?.id) return;
    const base = { automationId: automation.id, automationName: automation.name, scheduledFor: payload.scheduledFor ?? Date.now(), manual: !!payload.manual };
    if (this.launching.has(automation.id)) {
      await this.record({ ...base, status: 'skipped', detail: 'The previous run was still starting' });
      return;
    }
    this.launching.add(automation.id);
    try {
      if (!this.builtins.isOn('automations')) {
        await this.record({ ...base, status: 'skipped', detail: 'The Automations plugin is off' });
        return;
      }
      const linked = await this.relink(automation);
      const session = this.floor.snapshot().sessions.find((s) => s.id === linked.sessionId);
      const reason = skipReason(session);
      if (reason) {
        await this.record({ ...base, status: 'skipped', detail: reason });
        return;
      }
      const agent = await this.subAgents.spawnCustom(
        linked.sessionId, 'custom', automation.name, automation.prompt, (automation.provider || undefined) as any,
      );
      if (agent) await this.record({ ...base, status: 'started', detail: '', agentId: agent.id });
      else await this.record({ ...base, status: 'skipped', detail: 'The launch was not confirmed' });
    } catch (err: any) {
      await this.record({ ...base, status: 'error', detail: String(err?.message || err || 'Agent spawn failed') });
    } finally {
      this.launching.delete(automation.id);
    }
  }

  private async record(run: Partial<AutomationRun>): Promise<void> {
    try { this.apply(await this.api.automationsRecordRun(run)); } catch { /* the history is non-essential */ }
  }
}
