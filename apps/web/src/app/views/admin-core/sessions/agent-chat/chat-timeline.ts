import { signal, WritableSignal } from '@angular/core';

/** Normalized events from the desktop app (`agent_chat.rs` → `ChatEvent`). */
export type ChatEvent =
  | { kind: 'session_init'; providerSessionId: string; model?: string | null }
  | { kind: 'user'; id: string; text: string }
  | { kind: 'turn_start' }
  | { kind: 'text_delta'; messageId: string; delta: string }
  | { kind: 'thinking'; messageId: string }
  | { kind: 'tool_start'; toolId: string; name: string }
  | { kind: 'tool_input'; toolId: string; input: unknown }
  | { kind: 'tool_end'; toolId: string; isError: boolean; output: string }
  | {
      kind: 'permission_request';
      requestId: string;
      toolId?: string | null;
      toolName: string;
      title: string;
      input: unknown;
      canAlways: boolean;
    }
  | { kind: 'permission_resolved'; requestId: string; decision: PermissionDecision }
  | { kind: 'auto_mode'; on: boolean }
  | { kind: 'turn_end'; status: TurnStatus; durationMs: number; error?: string | null }
  | { kind: 'exited'; code?: number | null; stderr: string };

export type PermissionDecision = 'allow' | 'allow_always' | 'auto' | 'deny' | 'canceled';
export type TurnStatus = 'done' | 'error' | 'interrupted';

export interface ToolState {
  name: string;
  /** One-line summary of the input (file path, command, pattern…). */
  detail: string;
  status: 'running' | 'done' | 'error';
  output: string;
}

export interface PermissionState {
  requestId: string;
  toolName: string;
  title: string;
  detail: string;
  canAlways: boolean;
  /** null = waiting for the user. */
  decision: PermissionDecision | null;
}

export type ChatItem =
  | { id: string; kind: 'user'; text: string }
  | { id: string; kind: 'assistant'; text: WritableSignal<string> }
  | { id: string; kind: 'tool'; tool: WritableSignal<ToolState> }
  | { id: string; kind: 'permission'; permission: WritableSignal<PermissionState> }
  | { id: string; kind: 'turn'; status: TurnStatus; durationMs: number; error: string | null };

/** An agent born from Spawn receives the prompt preceded by the instructions of
*  its mode (subagent_modes.rs): the chat shows only what the user wrote. */
export function withoutPreamble(text: string): string {
  return text.replace(/^You are a specialized sub-agent running inside PromptOps Manager[\s\S]*?\n---\n\s*/, '') || text;
}

/** An absolute path keeps its last three segments: the row is one line. */
function shortPath(value: string): string {
  if (!/^(\/|[A-Za-z]:\\)[^\s]*$/.test(value)) return value;
  const parts = value.split(/[\\/]/).filter(Boolean);
  return parts.length > 3 ? `…/${parts.slice(-3).join('/')}` : value;
}

/** The one field worth showing in a compact tool row. */
export function toolDetail(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const obj = input as Record<string, unknown>;
  for (const key of ['command', 'file_path', 'path', 'pattern', 'query', 'url', 'description', 'prompt', 'skill']) {
    const v = obj[key];
    if (typeof v === 'string' && v.trim()) return shortPath(v.trim().split('\n')[0]).slice(0, 240);
  }
  return '';
}

/**
 * The chat of one agent as a list of items.
 *
 * Streaming rule: the `items` signal changes only when the STRUCTURE changes
 * (a new message, tool or card). Text, tool status and permission outcome live
 * in per-item signals, so a token re-renders one message and nothing else.
 * `apply` takes a whole batch (one animation frame of events) and writes each
 * signal at most once.
 */
export class ChatTimeline {
  readonly items = signal<ChatItem[]>([]);
  readonly turnActive = signal(false);
  /** performance.now() at turn start, for the "Working for Ns" timer. */
  readonly turnStartedAt = signal<number | null>(null);
  readonly thinking = signal(false);
  /** The provider process is gone (it restarts on the next message). */
  readonly exited = signal(false);
  readonly pendingPermissions = signal(0);
  /** Auto mode of the agent; null = the desktop app does not report it. */
  readonly autoMode = signal<boolean | null>(null);

  private list: ChatItem[] = [];
  private readonly assistants = new Map<string, WritableSignal<string>>();
  private readonly tools = new Map<string, WritableSignal<ToolState>>();
  private readonly permissions = new Map<string, WritableSignal<PermissionState>>();
  private seq = 0;

  /** Replace everything with a snapshot (mount, re-mount, reconnect). */
  reset(events: ChatEvent[], turnActive: boolean, turnElapsedMs = 0): void {
    this.list = [];
    this.assistants.clear();
    this.tools.clear();
    this.permissions.clear();
    this.exited.set(false);
    this.thinking.set(false);
    this.items.set([]);
    this.pendingPermissions.set(0);
    // Set first: a live turn must not have its open tools and cards settled.
    this.turnActive.set(turnActive);
    this.apply(events);
    this.turnActive.set(turnActive);
    this.turnStartedAt.set(turnActive ? performance.now() - turnElapsedMs : null);
    if (!turnActive) this.settle();
  }

  apply(events: ChatEvent[]): void {
    if (!events.length) return;
    let structural = false;
    const text = new Map<string, string>();
    const toolPatch = new Map<string, Partial<ToolState>>();
    const push = (item: ChatItem) => {
      this.list.push(item);
      structural = true;
    };

    for (const ev of events) {
      switch (ev.kind) {
        case 'user':
          push({ id: ev.id || `u${++this.seq}`, kind: 'user', text: withoutPreamble(ev.text) });
          break;
        case 'turn_start':
          this.turnActive.set(true);
          this.turnStartedAt.set(performance.now());
          this.exited.set(false);
          break;
        case 'thinking':
          this.thinking.set(true);
          break;
        case 'text_delta': {
          this.thinking.set(false);
          if (!this.assistants.has(ev.messageId)) {
            const sig = signal('');
            this.assistants.set(ev.messageId, sig);
            push({ id: `a:${ev.messageId}`, kind: 'assistant', text: sig });
          }
          text.set(ev.messageId, (text.get(ev.messageId) ?? '') + ev.delta);
          break;
        }
        case 'tool_start': {
          this.thinking.set(false);
          if (this.tools.has(ev.toolId)) break;
          const sig = signal<ToolState>({ name: ev.name, detail: '', status: 'running', output: '' });
          this.tools.set(ev.toolId, sig);
          push({ id: `t:${ev.toolId}`, kind: 'tool', tool: sig });
          break;
        }
        case 'tool_input':
          toolPatch.set(ev.toolId, { ...toolPatch.get(ev.toolId), detail: toolDetail(ev.input) });
          break;
        case 'tool_end':
          toolPatch.set(ev.toolId, {
            ...toolPatch.get(ev.toolId),
            status: ev.isError ? 'error' : 'done',
            output: ev.output,
          });
          break;
        case 'permission_request': {
          if (this.permissions.has(ev.requestId)) break;
          const sig = signal<PermissionState>({
            requestId: ev.requestId,
            toolName: ev.toolName,
            title: ev.title,
            detail: toolDetail(ev.input),
            canAlways: ev.canAlways,
            decision: null,
          });
          this.permissions.set(ev.requestId, sig);
          push({ id: `p:${ev.requestId}`, kind: 'permission', permission: sig });
          break;
        }
        case 'permission_resolved':
          this.permissions.get(ev.requestId)?.update((p) => (p.decision ? p : { ...p, decision: ev.decision }));
          break;
        case 'turn_end':
          this.turnActive.set(false);
          this.turnStartedAt.set(null);
          this.thinking.set(false);
          push({
            id: `e${++this.seq}`,
            kind: 'turn',
            status: ev.status,
            durationMs: ev.durationMs,
            error: ev.error ?? null,
          });
          break;
        case 'exited':
          this.exited.set(true);
          break;
        case 'auto_mode':
          this.autoMode.set(ev.on);
          break;
        case 'session_init':
          break;
      }
    }

    for (const [id, delta] of text) this.assistants.get(id)?.update((t) => t + delta);
    for (const [id, patch] of toolPatch) this.tools.get(id)?.update((t) => ({ ...t, ...patch }));
    if (!this.turnActive()) this.settle();
    if (structural) this.items.set([...this.list]);
    let pending = 0;
    for (const p of this.permissions.values()) if (!p().decision) pending++;
    this.pendingPermissions.set(pending);
  }

  /** No turn is running: nothing can still be "in progress". */
  private settle(): void {
    for (const tool of this.tools.values()) {
      if (tool().status === 'running') tool.update((t) => ({ ...t, status: 'done' }));
    }
    for (const p of this.permissions.values()) {
      if (!p().decision) p.update((v) => ({ ...v, decision: 'canceled' }));
    }
  }
}
