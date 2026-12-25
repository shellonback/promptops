import { Injectable, NgZone, inject, signal } from '@angular/core';
import { TERMINAL_PREFS_EVENT } from '@core/helper/terminal-appearance';
import { ChatEvent, ChatTimeline, PermissionDecision } from '../agent-chat/chat-timeline';

interface ChatSnapshot {
  subAgentId: string;
  provider: string;
  events: ChatEvent[];
  lastSeq: number;
  turnActive: boolean;
  turnElapsedMs: number;
  autoMode?: boolean;
}

interface ChatEnvelope {
  subAgentId: string;
  seq: number;
  event: ChatEvent;
}

interface Result {
  ok: boolean;
  error?: string;
}

/** Providers with a chat adapter in the desktop app (`agent_chat::adapter_for`). */
const CHAT_PROVIDERS = new Set(['claude-code-cli']);

/**
 * Chat view of an agent, as an alternative to its terminal (desktop app only,
 * behind Settings → Terminal → "Chat view for agents", on by default).
 *
 * The desktop app owns the conversation and the event log; this service keeps
 * one `ChatTimeline` per agent in chat view and feeds it. Live events are
 * queued and applied once per animation frame, so a burst of tokens costs one
 * signal write per message per frame.
 */
@Injectable({ providedIn: 'root' })
export class AgentChatService {
  private readonly zone = inject(NgZone);

  /** The setting is on and the desktop app supports it. */
  readonly enabled = signal(false);
  /** Agents currently in chat view. */
  readonly chatIds = signal<ReadonlySet<string>>(new Set());
  /** Agents in the middle of a chat ⇄ terminal switch. */
  readonly switching = signal<ReadonlySet<string>>(new Set());
  readonly lastError = signal<{ subAgentId: string; message: string } | null>(null);

  /** Messages written while a turn runs: sent one by one as the agent frees up. */
  readonly queues = signal<ReadonlyMap<string, readonly string[]>>(new Map());
  /** Unsent text per agent: survives a remount and a chat ⇄ terminal switch. */
  private readonly drafts = new Map<string, string>();
  private readonly timelines = new Map<string, ChatTimeline>();
  private readonly lastSeq = new Map<string, number>();
  private readonly queue = new Map<string, ChatEvent[]>();
  private frame: number | null = null;
  private wired = false;

  private get api(): any {
    return (window as any).promptops?.agentChat;
  }

  constructor() {
    this.readSetting();
    window.addEventListener(TERMINAL_PREFS_EVENT, () => this.readSetting());
  }

  private readSetting(): void {
    // On by default: preferences not loaded yet must not hide the switch, only an explicit `false` does.
    const on = !!(window as any).__TAURI__ && !!this.api && (window as any).__PO_UI_PREFS__?.agent_chat_view !== false;
    this.enabled.set(on);
    // Even with the setting off: an agent resumed in chat must go back to the terminal.
    if ((window as any).__TAURI__ && this.api) this.wire();
  }

  /** Subscribe to the desktop app once, the first time the setting is on. */
  private wire(): void {
    if (this.wired) return;
    this.wired = true;
    this.api.onEvent((_e: unknown, env: ChatEnvelope) => this.onEnvelope(env));
    this.api.onMode((_e: unknown, mode: { subAgentId: string; chat: boolean }) => {
      this.zone.run(() => this.onMode(mode.subAgentId, mode.chat));
    });
    // Agents already in chat view (webview reload, second window).
    void Promise.resolve(this.api.active()).then((ids: string[]) => {
      for (const id of ids ?? []) this.onMode(id, true);
    });
  }

  /** The desktop app reopens in chat the agents that were in chat: with the setting off they go back to the terminal. */
  private onMode(subAgentId: string, chat: boolean): void {
    if (chat && (window as any).__PO_UI_PREFS__?.agent_chat_view === false) {
      void this.api.close(subAgentId);
      return;
    }
    this.setChat(subAgentId, chat);
  }

  supports(provider: string | undefined | null): boolean {
    return !!provider && CHAT_PROVIDERS.has(provider);
  }

  isChat(subAgentId: string): boolean {
    return this.chatIds().has(subAgentId);
  }

  isSwitching(subAgentId: string): boolean {
    return this.switching().has(subAgentId);
  }

  timeline(subAgentId: string): ChatTimeline {
    let t = this.timelines.get(subAgentId);
    if (!t) {
      t = new ChatTimeline();
      this.timelines.set(subAgentId, t);
    }
    return t;
  }

  /** Terminal → chat. The agent CLI leaves the terminal; the conversation continues here. */
  async openChat(subAgentId: string): Promise<boolean> {
    if (this.isSwitching(subAgentId)) return false;
    this.mark(this.switching, subAgentId, true);
    try {
      const res = await this.api.open(subAgentId);
      if (!res?.ok) return this.fail(subAgentId, res?.error);
      this.loadSnapshot(res.snapshot);
      this.setChat(subAgentId, true);
      return true;
    } finally {
      this.mark(this.switching, subAgentId, false);
    }
  }

  /** Chat → terminal. The agent CLI restarts in the terminal on the same conversation. */
  async openTerminal(subAgentId: string): Promise<boolean> {
    if (this.isSwitching(subAgentId)) return false;
    this.mark(this.switching, subAgentId, true);
    try {
      const res: Result = await this.api.close(subAgentId);
      if (!res?.ok) return this.fail(subAgentId, res?.error);
      this.setChat(subAgentId, false);
      return true;
    } finally {
      this.mark(this.switching, subAgentId, false);
    }
  }

  draft(subAgentId: string): string {
    return this.drafts.get(subAgentId) ?? '';
  }

  setDraft(subAgentId: string, text: string): void {
    if (text) this.drafts.set(subAgentId, text);
    else this.drafts.delete(subAgentId);
  }

  queued(subAgentId: string): readonly string[] {
    return this.queues().get(subAgentId) ?? [];
  }

  enqueue(subAgentId: string, text: string): void {
    this.setQueue(subAgentId, [...this.queued(subAgentId), text]);
  }

  /** Take a queued message out (to drop it, or to edit it back in the composer). */
  unqueue(subAgentId: string, index: number): string | null {
    const list = [...this.queued(subAgentId)];
    const [taken] = list.splice(index, 1);
    this.setQueue(subAgentId, list);
    return taken ?? null;
  }

  private setQueue(subAgentId: string, list: string[]): void {
    this.queues.update((m) => {
      const next = new Map(m);
      if (list.length) next.set(subAgentId, list);
      else next.delete(subAgentId);
      return next;
    });
  }

  /** The agent is free: the oldest queued message goes out. */
  private drainQueue(subAgentId: string): void {
    if (!this.isChat(subAgentId) || this.timeline(subAgentId).turnActive()) return;
    const next = this.queued(subAgentId)[0];
    if (next === undefined) return;
    this.unqueue(subAgentId, 0);
    void this.send(subAgentId, next).then((ok) => {
      // Not sent: back to the front of the queue instead of losing it.
      if (!ok) this.setQueue(subAgentId, [next, ...this.queued(subAgentId)]);
    });
  }

  /** Re-read the log from the desktop app (a chat component mounting late). */
  async hydrate(subAgentId: string): Promise<void> {
    const snapshot: ChatSnapshot | null = await this.api?.snapshot(subAgentId);
    if (snapshot) this.loadSnapshot(snapshot);
  }

  async send(subAgentId: string, text: string): Promise<boolean> {
    const res: Result = await this.api.send(subAgentId, text);
    return res?.ok ? true : this.fail(subAgentId, res?.error);
  }

  async answerPermission(subAgentId: string, requestId: string, decision: PermissionDecision): Promise<boolean> {
    const res: Result = await this.api.permission(subAgentId, requestId, decision);
    return res?.ok ? true : this.fail(subAgentId, res?.error);
  }

  /** The desktop app answers with an `auto_mode` event: the timeline follows it. */
  async setAutoMode(subAgentId: string, on: boolean): Promise<boolean> {
    const res: Result = await this.api.autoMode(subAgentId, on);
    return res?.ok ? true : this.fail(subAgentId, res?.error);
  }

  async stop(subAgentId: string): Promise<void> {
    await this.api.interrupt(subAgentId);
  }

  private loadSnapshot(snapshot: ChatSnapshot): void {
    const id = snapshot.subAgentId;
    this.queue.delete(id);
    this.lastSeq.set(id, snapshot.lastSeq);
    this.timeline(id).reset(snapshot.events ?? [], snapshot.turnActive, snapshot.turnElapsedMs);
    this.timeline(id).autoMode.set(snapshot.autoMode ?? null);
  }

  private onEnvelope(env: ChatEnvelope): void {
    // Already contained in the snapshot we loaded.
    if (env.seq <= (this.lastSeq.get(env.subAgentId) ?? 0)) return;
    this.lastSeq.set(env.subAgentId, env.seq);
    const pending = this.queue.get(env.subAgentId);
    if (pending) pending.push(env.event);
    else this.queue.set(env.subAgentId, [env.event]);
    this.frame ??= requestAnimationFrame(() => this.flush());
  }

  /** One frame of events → one write per signal. */
  private flush(): void {
    this.frame = null;
    const batches = [...this.queue];
    this.queue.clear();
    this.zone.run(() => {
      for (const [id, events] of batches) {
        this.timeline(id).apply(events);
        if (events.some((e) => e.kind === 'turn_end' && e.status === 'done')) this.drainQueue(id);
      }
    });
  }

  private setChat(subAgentId: string, chat: boolean): void {
    this.mark(this.chatIds, subAgentId, chat);
    if (!chat) {
      this.timelines.delete(subAgentId);
      this.setQueue(subAgentId, []);
      this.lastSeq.delete(subAgentId);
      this.queue.delete(subAgentId);
    }
  }

  private mark(target: { update(fn: (s: ReadonlySet<string>) => ReadonlySet<string>): void }, id: string, on: boolean): void {
    target.update((set) => {
      if (set.has(id) === on) return set;
      const next = new Set(set);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  private fail(subAgentId: string, error?: string): false {
    const message = String(error ?? '').replace(/^Error:\s*/, '');
    this.lastError.set({ subAgentId, message });
    setTimeout(() => {
      if (this.lastError()?.message === message) this.lastError.set(null);
    }, 6000);
    return false;
  }
}
