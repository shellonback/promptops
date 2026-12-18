import { Injectable, OnDestroy, inject, signal } from '@angular/core';
import { SessionService } from '../sessions/services/session.service';

/**
 * Pending agent questions for the `sessions:questions` permission (docs/plugins/html-panel-contract.md).
 *
 * They come from the Tauri `hook:event` event (commands/hook.rs `dispatch_hook_event`): sub-agent
 * hooks never get here, so these are main agents only. Only the minimum the permission promises
 * is kept: header, question text and options. Never paths, cwd or tool inputs
 * (of a permission request only the tool name remains).
 */
export interface PluginQuestionOption { label: string; description: string }
export interface PluginQuestion {
  id: string;
  sessionId: string;
  agentId: 'main';
  kind: 'question' | 'permission';
  header: string;
  question: string;
  options: PluginQuestionOption[];
  multiSelect: boolean;
  since: string;
}
export type PluginQuestionsState = Record<string, PluginQuestion[]>;

/** Shape of the `hook:event` event (only the fields we read). */
export interface QuestionHookEvent {
  type?: unknown;
  sessionId?: unknown;
  timestamp?: unknown;
  hookEvent?: unknown;
  toolName?: unknown;
  toolInput?: unknown;
  notificationType?: unknown;
  message?: unknown;
}

export const QUESTION_LIMITS = {
  perSession: 20,
  optionsPerQuestion: 12,
  header: 60,
  question: 1000,
  label: 300,
  description: 500,
  tool: 80,
  sessionId: 200,
} as const;

const ASK_TOOL = 'AskUserQuestion';

/** Clean text: no control characters (except newline and tab), trimmed, capped in length. */
export function cleanText(v: unknown, max: number): string {
  if (typeof v !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function isoOr(v: unknown, fallback: string): string {
  if (typeof v === 'string' && v.length <= 40) {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return new Date(t).toISOString();
  }
  return fallback;
}

/** Tool name of a permission request: from Claude's message ("…permission to use Bash"), otherwise from the last PreToolUse. */
function permissionTool(message: unknown, lastTool: string | undefined): string {
  const m = typeof message === 'string' ? /permission to use ([A-Za-z0-9_.:-]{1,80})/.exec(message) : null;
  return cleanText(m?.[1] ?? lastTool ?? '', QUESTION_LIMITS.tool);
}

function questionsFrom(input: unknown): Omit<PluginQuestion, 'id' | 'sessionId' | 'since'>[] {
  const list = input && typeof input === 'object' ? (input as { questions?: unknown }).questions : null;
  if (!Array.isArray(list)) return [];
  const out: Omit<PluginQuestion, 'id' | 'sessionId' | 'since'>[] = [];
  for (const raw of list.slice(0, QUESTION_LIMITS.perSession)) {
    if (!raw || typeof raw !== 'object') continue;
    const q = raw as { question?: unknown; header?: unknown; options?: unknown; multiSelect?: unknown };
    const question = cleanText(q.question, QUESTION_LIMITS.question);
    if (!question) continue;
    const options: PluginQuestionOption[] = [];
    if (Array.isArray(q.options)) {
      for (const o of q.options.slice(0, QUESTION_LIMITS.optionsPerQuestion)) {
        if (!o || typeof o !== 'object') continue;
        const label = cleanText((o as { label?: unknown }).label, QUESTION_LIMITS.label);
        if (!label) continue;
        options.push({ label, description: cleanText((o as { description?: unknown }).description, QUESTION_LIMITS.description) });
      }
    }
    out.push({ agentId: 'main', kind: 'question', header: cleanText(q.header, QUESTION_LIMITS.header), question, options, multiSelect: q.multiSelect === true });
  }
  return out;
}

/**
 * Applies a hook event to the state. Pure: returns the SAME object when nothing changes,
 * so listeners do not recompute for nothing. `nextId` generates unique ids; `lastTool` remembers,
 * per session, only the NAME of the last tool called (used to name the permission request).
 */
export function applyQuestionEvent(
  state: PluginQuestionsState,
  ev: QuestionHookEvent,
  ctx: { now: string; nextId: () => string; lastTool: Map<string, string> },
): PluginQuestionsState {
  if (!ev || typeof ev !== 'object') return state;
  const sessionId = typeof ev.sessionId === 'string' ? ev.sessionId : '';
  if (!sessionId || sessionId.length > QUESTION_LIMITS.sessionId) return state;
  const current = state[sessionId] ?? [];
  const put = (list: PluginQuestion[]): PluginQuestionsState => {
    if (list === current || (list.length === 0 && current.length === 0)) return state;
    const next = { ...state };
    if (list.length) next[sessionId] = list.slice(-QUESTION_LIMITS.perSession);
    else delete next[sessionId];
    return next;
  };
  const since = isoOr(ev.timestamp, ctx.now);
  const tool = typeof ev.toolName === 'string' ? ev.toolName : '';

  switch (ev.type) {
    case 'tool-use': {
      if (ev.hookEvent === 'PreToolUse') {
        if (tool) ctx.lastTool.set(sessionId, tool.slice(0, QUESTION_LIMITS.tool));
        // A new tool means the previous permission request was answered.
        let list = current.filter((q) => q.kind !== 'permission');
        if (tool === ASK_TOOL) {
          const asked = questionsFrom(ev.toolInput).map((q) => ({ ...q, id: ctx.nextId(), sessionId, since }));
          list = [...list.filter((q) => q.kind !== 'question'), ...asked];
        }
        return put(list.length === current.length && list.every((q, i) => q === current[i]) ? current : list);
      }
      if (ev.hookEvent === 'PostToolUse') {
        // The tool started: the permission was granted. If it is AskUserQuestion, the user answered.
        const list = current.filter((q) => q.kind !== 'permission' && !(tool === ASK_TOOL && q.kind === 'question'));
        return put(list.length === current.length ? current : list);
      }
      return state;
    }
    case 'notification': {
      if (ev.notificationType !== 'permission_prompt') return state;
      const name = permissionTool(ev.message, ctx.lastTool.get(sessionId));
      const entry: PluginQuestion = {
        id: ctx.nextId(), sessionId, agentId: 'main', kind: 'permission', header: 'Permission',
        question: name ? `Permission to use ${name}` : 'Permission requested', options: [], multiSelect: false, since,
      };
      return put([...current.filter((q) => q.kind !== 'permission'), entry]);
    }
    case 'stop':
    case 'session-end':
      ctx.lastTool.delete(sessionId);
      return put([]);
    case 'generic':
      return ev.hookEvent === 'UserPromptSubmit' ? put([]) : state;
    default:
      return state;
  }
}

@Injectable({ providedIn: 'root' })
export class PluginQuestionsService implements OnDestroy {
  private sessions = inject(SessionService);
  private unlisten: (() => void) | null = null;
  private seq = 0;
  private lastTool = new Map<string, string>();

  /** Pending questions by local session id (the same ids as the `workspace` snapshot). */
  readonly bySession = signal<PluginQuestionsState>({});

  init(): void {
    if (this.unlisten) return;
    this.unlisten = this.sessions.onHookEvent((data: QuestionHookEvent) => this.handle(data));
  }

  handle(ev: QuestionHookEvent): void {
    const prev = this.bySession();
    const next = applyQuestionEvent(prev, ev, { now: new Date().toISOString(), nextId: () => `q${++this.seq}`, lastTool: this.lastTool });
    if (next !== prev) this.bySession.set(next);
  }

  /** Flat list, only for the allowed sessions (the user's, and Claude Code ones). */
  listFor(allowed: (sessionId: string) => boolean): PluginQuestion[] {
    const all = this.bySession();
    return Object.keys(all).filter(allowed).flatMap((id) => all[id]);
  }

  ngOnDestroy(): void {
    this.unlisten?.();
    this.unlisten = null;
  }
}
