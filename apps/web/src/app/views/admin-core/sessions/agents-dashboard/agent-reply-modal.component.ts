import { AfterViewInit, Component, ElementRef, HostListener, NgZone, OnDestroy, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { attachUnicode11 } from '../../../../core/helper/xterm-renderer';
import { buildTerminalOptions, watchTerminalAppearance } from '@core/helper/terminal-appearance';
import { AgentsDashboardService, AwayAgent, STATUS_LABEL } from './agents-dashboard.service';
import { SessionService } from '../services/session.service';
import { SubAgentService } from '../services/sub-agent.service';
import { PtyDimsRegistry } from '../services/pty-dims-registry.service';
import { PROVIDER_LOGO } from '../provider-logos';

/** Focus In/Out that xterm emits when the TUI asks for them: in the mirror they do not go to the PTY. */
const FOCUS_REPORT = /\x1b\[[IO]/g;
const QUICK_KEYS: { label: string; title: string; seq: string }[] = [
  { label: '1', title: 'Option 1', seq: '1' },
  { label: '2', title: 'Option 2', seq: '2' },
  { label: '3', title: 'Option 3', seq: '3' },
  { label: '↑', title: 'Arrow up', seq: '\x1b[A' },
  { label: '↓', title: 'Arrow down', seq: '\x1b[B' },
  { label: '⏎', title: 'Enter', seq: '\r' },
  { label: 'Esc', title: 'Escape', seq: '\x1b' },
];

/**
 * Agents Dashboard → quick reply: a live mirror of the agent's terminal (same PTY), with direct keyboard
 * input, quick keys for dialogs and a message field. While the modal is open the PTY takes the modal's
 * size; on close it goes back to the grid of the pane. You stay in the dashboard.
 */
@Component({
  selector: 'app-agent-reply-modal',
  standalone: true,
  template: `
    @if (agent(); as a) {
      <div class="arm-backdrop" (mousedown)="onBackdrop($event)">
        <div class="arm" role="dialog" aria-modal="true" [attr.aria-label]="'Reply to ' + title()">
          <header class="arm-head">
            <span class="arm-dot" [class]="'arm-dot d-' + a.status" aria-hidden="true"></span>
            @if (logo(); as src) { <img [src]="src" alt="" width="16" height="16"> }
            <div class="arm-title">
              <strong>{{ title() }}</strong>
              <small>{{ statusLabel() }} · {{ a.workspace }}@if (!a.isMain) { · {{ a.session }} }</small>
            </div>
            <div class="arm-nav">
              <button type="button" class="arm-btn" (click)="step(-1)" [disabled]="!canStep()" title="Previous agent (⌥↑)" aria-label="Previous agent"><i class="ti ti-chevron-up" aria-hidden="true"></i></button>
              <span class="arm-pos">{{ position() }}</span>
              <button type="button" class="arm-btn" (click)="step(1)" [disabled]="!canStep()" title="Next agent (⌥↓)" aria-label="Next agent"><i class="ti ti-chevron-down" aria-hidden="true"></i></button>
              <button type="button" class="arm-btn wide" (click)="nextWaiting()" [disabled]="!hasOtherWaiting()" title="Next agent that needs you (⌥N)"><i class="ti ti-bell-ringing" aria-hidden="true"></i><span>Next waiting</span></button>
              <button type="button" class="arm-btn wide" (click)="goTo()" title="Open the session on this terminal"><i class="ti ti-terminal-2" aria-hidden="true"></i><span>Go to terminal</span></button>
              <button type="button" class="arm-btn" (click)="close()" title="Close (⌥Esc, or Esc outside the terminal)" aria-label="Close"><i class="ti ti-x" aria-hidden="true"></i></button>
            </div>
          </header>

          <div class="arm-term-wrap" (mousedown)="focusTerm()">
            <div class="arm-term" #term></div>
            @if (unavailable()) {
              <div class="arm-empty"><i class="ti ti-plug-off" aria-hidden="true"></i>This terminal is not running here. Use Go to terminal.</div>
            }
          </div>

          <footer class="arm-foot">
            <div class="arm-keys" role="group" aria-label="Quick keys">
              @for (k of quickKeys; track k.label) {
                <button type="button" class="arm-key" [title]="k.title" (click)="send(k.seq)">{{ k.label }}</button>
              }
            </div>
            <form class="arm-msg" (submit)="$event.preventDefault(); submit()">
              <input #msg type="text" placeholder="› message to the agent · ⏎ send · empty field: ↑↓ ⏎ 1-9 go to the agent" aria-label="Message to the agent"
                     [value]="draft()" (input)="draft.set($any($event.target).value)" (keydown)="onMsgKey($event)">
              <button type="submit" class="arm-send" [disabled]="!draft().trim()"><i class="ti ti-send" aria-hidden="true"></i><span>Send</span></button>
            </form>
          </footer>
        </div>
      </div>
    }
  `,
  styles: [`
    :host { --arm-accent: var(--po-accent, #6366F1); --arm-border: var(--po-border-subtle, rgba(128,128,128,.25));
      --arm-text: var(--po-text-primary, #e6edf3); --arm-muted: var(--po-text-secondary, #9da5b4);
      --arm-hover: color-mix(in srgb, var(--arm-text) 12%, transparent); --arm-mono: var(--po-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); }
    .arm-backdrop { position: fixed; inset: 0; z-index: 1200; display: grid; place-items: center; padding: 24px;
      background: var(--po-overlay-bg, rgba(0,0,0,.5)); }
    .arm { width: min(1120px, 100%); height: min(780px, 100%); display: flex; flex-direction: column; min-height: 0; font-size: 0.75rem;
      border-radius: 6px; border: 1px solid var(--arm-border); background: var(--po-bg-0, #0d1117); color: var(--arm-text);
      box-shadow: 0 24px 70px rgba(0,0,0,.45); overflow: hidden; }
    /* title bar like Brief */
    .arm-head { display: flex; align-items: center; gap: 8px; min-height: 34px; padding: 4px 8px 4px 10px; flex-wrap: wrap;
      background: var(--po-bg-1, #161b22); border-bottom: 1px solid var(--arm-border); }
    .arm-head img { border-radius: 3px; width: 14px; height: 14px; }
    .arm-title { display: flex; align-items: baseline; gap: 10px; min-width: 0; flex: 1 1 200px; }
    .arm-title strong { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .arm-title small { font-family: var(--arm-mono); font-size: 0.66rem; color: var(--arm-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; text-transform: lowercase; }
    .arm-dot { width: 7px; height: 7px; border-radius: 1px; flex: none; }
    .d-waiting { background: var(--po-warning, #d29922); } .d-error { background: var(--po-error, #f85149); }
    .d-idle { background: var(--arm-accent); } .d-working { background: var(--po-success, #3fb950); animation: arm-pulse 1.6s var(--po-blink-easing, steps(4)) infinite; }
    @keyframes arm-pulse { 50% { opacity: .35; } }
    .arm-nav { display: flex; align-items: center; gap: 2px; }
    .arm-pos { font-family: var(--arm-mono); font-size: 0.66rem; color: var(--arm-muted); font-variant-numeric: tabular-nums; min-width: 34px; text-align: center; }
    .arm-btn { height: 22px; min-width: 22px; padding: 0 6px; border-radius: 3px; border: 0; background: transparent; color: var(--arm-muted);
      display: inline-flex; align-items: center; justify-content: center; gap: 5px; font: inherit; cursor: pointer; white-space: nowrap; }
    .arm-btn.wide { background: color-mix(in srgb, var(--arm-text) 8%, transparent); color: var(--arm-text); margin-left: 4px; }
    .arm-btn:hover:not(:disabled) { background: var(--arm-hover); color: var(--arm-text); }
    .arm-btn:disabled { opacity: .35; cursor: default; }
    /* the terminal always has fixed dark colors, in both themes */
    .arm-term-wrap { position: relative; flex: 1; min-height: 0; overflow: hidden; padding: 6px 8px; background: #0d1117; }
    .arm-term { height: 100%; }
    .arm-empty { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; gap: 8px;
      font-family: var(--arm-mono); font-size: 0.72rem; color: rgba(230,237,243,.7); }
    .arm-foot { display: flex; align-items: center; gap: 8px; padding: 6px 8px; flex-wrap: wrap;
      background: var(--po-bg-1, #161b22); border-top: 1px solid var(--arm-border); }
    .arm-keys { display: flex; gap: 0; flex-wrap: wrap; border: 1px solid var(--arm-border); border-radius: 3px; overflow: hidden; }
    .arm-key { min-width: 26px; height: 22px; padding: 0 7px; border: 0; background: transparent; color: var(--arm-text);
      font: 600 0.68rem var(--arm-mono); cursor: pointer; }
    .arm-key + .arm-key { border-left: 1px solid var(--arm-border); }
    .arm-key:hover { background: color-mix(in srgb, var(--arm-accent) 22%, transparent); }
    .arm-msg { flex: 1 1 260px; display: flex; gap: 6px; min-width: 0; margin: 0; }
    .arm-msg input { flex: 1; min-width: 0; height: 24px; padding: 0 8px; border-radius: 3px; border: 1px solid var(--arm-border);
      background: var(--po-bg-0, #0d1117); color: var(--arm-text); font: 0.74rem var(--arm-mono); outline: 0; }
    .arm-msg input::placeholder { color: var(--arm-muted); }
    .arm-msg input:focus { border-color: var(--arm-accent); }
    .arm-send { height: 24px; padding: 0 10px; border-radius: 2px; border: 0; background: var(--arm-accent);
      color: var(--po-accent-on, #fff); display: inline-flex; align-items: center; gap: 5px; font: inherit; font-weight: 600; cursor: pointer; flex: none; }
    .arm-send:hover:not(:disabled) { filter: brightness(1.1); }
    .arm-send:disabled { opacity: .45; cursor: default; }
    @media (max-width: 760px) {
      .arm-backdrop { padding: 8px; }
      .arm-btn.wide span, .arm-send span, .arm-title small { display: none; }
    }
  `],
})
export class AgentReplyModalComponent implements AfterViewInit, OnDestroy {
  readonly wa = inject(AgentsDashboardService);
  private sessions = inject(SessionService);
  private subAgents = inject(SubAgentService);
  private dims = inject(PtyDimsRegistry);
  private zone = inject(NgZone);
  readonly quickKeys = QUICK_KEYS;

  private termRef = viewChild<ElementRef<HTMLElement>>('term');
  private msgRef = viewChild<ElementRef<HTMLInputElement>>('msg');

  /**
   * The open agent, with its status refreshed from the snapshot. If it disappears for a moment (status change
   * after a reply, standby) the last known snapshot stays: the modal does not close under the user's hands.
   */
  private lastKnown: AwayAgent | null = null;
  readonly agent = computed<AwayAgent | null>(() => {
    const key = this.wa.replyKey();
    if (!key) return null;
    const live = this.wa.agents().find((a) => a.key === key) ?? null;
    if (live) this.lastKnown = live;
    return live ?? (this.lastKnown?.key === key ? this.lastKnown : null);
  });
  readonly draft = signal('');
  readonly unavailable = signal(false);

  readonly title = computed(() => { const a = this.agent(); return a ? (a.isMain ? a.session : a.name) : ''; });
  readonly statusLabel = computed(() => { const a = this.agent(); return a ? STATUS_LABEL[a.status] : ''; });
  readonly logo = computed(() => { const a = this.agent(); return a ? PROVIDER_LOGO[a.provider] ?? null : null; });
  private readonly order = computed(() => this.wa.navOrder());
  readonly canStep = computed(() => this.order().length > 1);
  readonly position = computed(() => {
    const o = this.order();
    const i = o.findIndex((a) => a.key === this.wa.replyKey());
    return i < 0 ? '' : `${i + 1}/${o.length}`;
  });
  readonly hasOtherWaiting = computed(() => this.wa.agents().some((a) => a.status === 'waiting' && a.key !== this.wa.replyKey()));

  private xterm: Terminal | null = null;
  private unsubOutput: (() => void) | null = null;
  private unwatchAppearance: (() => void) | null = null;
  /** Agent attached right now: in-flight chunks from another one are dropped. */
  private attached: { key: string; kind: 'session' | 'sub'; id: string } | null = null;
  private attachSeq = 0;
  private fit: FitAddon | null = null;
  private resizeObs: ResizeObserver | null = null;
  private fitTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * PTY grid before opening (the one of the pane in the agents grid, often narrow).
   * It is restored on close or on agent change: the pane redraws as it was left.
   */
  private ptyOrigin: { kind: 'session' | 'sub'; id: string; cols: number; rows: number } | null = null;
  private ptySent: { cols: number; rows: number } | null = null;

  constructor() {
    // Agent change (open, arrows, Next waiting): re-attach the mirror to the new PTY.
    effect(() => {
      const key = this.wa.replyKey();
      const a = untracked(() => this.agent());
      untracked(() => {
        if (!key || !a) { this.detach(); return; }
        // The terminal is created inside @if: it attaches after the render.
        if (this.attached?.key !== key) setTimeout(() => { if (this.wa.replyKey() === key && this.attached?.key !== key) void this.attach(a); }, 0);
      });
    });
  }

  ngAfterViewInit(): void {
    const a = this.agent();
    if (a && this.attached?.key !== a.key) void this.attach(a);
  }

  ngOnDestroy(): void {
    this.detach();
  }

  @HostListener('document:keydown', ['$event'])
  onKey(e: KeyboardEvent): void {
    if (!this.wa.replyKey()) return;
    const inTerm = !!(e.target as HTMLElement | null)?.closest('.arm-term');
    if (e.altKey && !e.metaKey && !e.ctrlKey) {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.close(); return; }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); e.stopPropagation(); this.step(e.key === 'ArrowDown' ? 1 : -1); return; }
      if (e.code === 'KeyN') { e.preventDefault(); e.stopPropagation(); this.nextWaiting(); return; }
    }
    // Esc inside the terminal belongs to the agent (it cancels a dialog); outside it closes the modal.
    if (e.key === 'Escape' && !inTerm) { e.preventDefault(); e.stopPropagation(); this.close(); }
  }

  onBackdrop(e: MouseEvent): void {
    if (e.target === e.currentTarget) this.close();
  }

  onMsgKey(e: KeyboardEvent): void {
    // Empty field: arrows, Enter and Esc go to the agent, so dialogs can be answered without clicking the terminal.
    if (this.draft()) return;
    const map: Record<string, string> = { ArrowUp: '\x1b[A', ArrowDown: '\x1b[B', Enter: '\r' };
    if (map[e.key] && !e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey) { e.preventDefault(); this.send(map[e.key]); }
    else if (/^[1-9]$/.test(e.key) && !e.altKey && !e.metaKey && !e.ctrlKey) { e.preventDefault(); this.send(e.key); }
  }

  close(): void {
    this.wa.closeReply();
    this.draft.set('');
  }

  goTo(): void {
    const a = this.agent();
    if (!a) return;
    this.close();
    this.wa.goTo(a);
  }

  step(dir: 1 | -1): void {
    const o = this.order();
    if (o.length < 2) return;
    const i = o.findIndex((a) => a.key === this.wa.replyKey());
    const next = o[((i < 0 ? 0 : i + dir) + o.length) % o.length];
    this.wa.openReply(next);
  }

  nextWaiting(): void {
    const all = this.wa.agents();
    const i = all.findIndex((a) => a.key === this.wa.replyKey());
    const rest = [...all.slice(i + 1), ...all.slice(0, Math.max(0, i))];
    const next = rest.find((a) => a.status === 'waiting');
    if (next) this.wa.openReply(next);
  }

  focusTerm(): void {
    setTimeout(() => this.xterm?.focus(), 0);
  }

  send(seq: string): void {
    const t = this.attached;
    if (!t || !seq) return;
    this.wa.markInteracted(t.key);
    if (t.kind === 'session') void this.sessions.writeSession(t.id, seq);
    else void this.subAgents.writeToSubAgent(t.id, seq);
  }

  /** Pasted text (bracketed paste) and then Enter, like a prompt typed in the terminal. */
  submit(): void {
    const text = this.draft().replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trim();
    if (!text) return;
    this.send(`\x1b[200~${text}\x1b[201~`);
    setTimeout(() => this.send('\r'), 120);
    this.draft.set('');
    this.msgRef()?.nativeElement.focus();
  }

  private async attach(a: AwayAgent): Promise<void> {
    const host = this.termRef()?.nativeElement;
    if (!host) return;
    const seq = ++this.attachSeq;
    this.detach();
    const kind: 'session' | 'sub' = a.isMain ? 'session' : 'sub';
    const id = a.isMain ? a.sessionId : a.paneId.slice(3);
    this.attached = { key: a.key, kind, id };
    this.unavailable.set(false);

    // The replay is written at the PTY grid (only then does a TUI redraw correctly), then PTY and xterm switch to the modal's size.
    const known = this.dims.get(kind === 'session' ? `session:${id}` : `sa:${id}`);
    const term = new Terminal({ ...buildTerminalOptions(), cols: known?.cols ?? 120, rows: known?.rows ?? 36, scrollback: 3000, cursorBlink: false });
    attachUnicode11(term);
    const fit = new FitAddon();
    term.loadAddon(fit);
    this.xterm = term;
    this.fit = fit;
    this.zone.runOutsideAngular(() => term.open(host));
    this.unwatchAppearance = watchTerminalAppearance(term, () => this.scheduleFit());
    term.onData((data) => {
      const clean = data.replace(FOCUS_REPORT, '');
      if (clean) this.send(clean);
    });

    // Subscribe BEFORE the replay: chunks in between are not lost (the bridge dedupes by offset).
    const queued: { text: string; end?: number }[] = [];
    let replayed = false;
    let replayEnd = 0;
    const push = (text: string, end?: number) => {
      if (!replayed) { queued.push({ text, end }); return; }
      term.write(text);
    };
    this.unsubOutput = kind === 'session'
      ? this.sessions.onSessionOutput((ev) => { if (ev.sessionId === id && this.attached?.id === id) push(ev.data, ev.endOffset); })
      : this.subAgents.onSubAgentOutput((ev) => { if (ev.subAgentId === id && this.attached?.id === id) push(ev.data, ev.endOffset); }, id);

    let data = '';
    let cols: number | undefined;
    let rows: number | undefined;
    let ok = true;
    try {
      if (kind === 'session') {
        const r = await this.sessions.getSessionBuffer(id);
        ok = r.ok; data = r.data; cols = r.cols; rows = r.rows; replayEnd = r.endOffset ?? 0;
      } else {
        const r = await this.subAgents.getReplay(id);
        data = r.data; cols = r.cols; rows = r.rows; replayEnd = r.endOffset ?? 0;
      }
    } catch { ok = false; }
    if (seq !== this.attachSeq || this.xterm !== term) return;
    if (cols && rows && (cols !== term.cols || rows !== term.rows)) term.resize(cols, rows);
    if (!ok) this.unavailable.set(true);
    term.write(data, () => {
      replayed = true;
      // Chunks already inside the replay (offset) are not rewritten.
      for (const q of queued) if (!replayEnd || q.end === undefined || q.end > replayEnd) term.write(q.text);
      queued.length = 0;
      term.scrollToBottom();
      if (!ok || seq !== this.attachSeq || this.xterm !== term) return;
      // Starting grid of the PTY: the one from the replay (the truth), otherwise the last known. Without either, leave it alone.
      const oc = cols ?? known?.cols;
      const or = rows ?? known?.rows;
      if (!oc || !or) return;
      this.ptyOrigin = { kind, id, cols: oc, rows: or };
      this.ptySent = { cols: oc, rows: or };
      this.fitToModal();
      this.zone.runOutsideAngular(() => {
        this.resizeObs = new ResizeObserver(() => this.scheduleFit());
        this.resizeObs.observe(host);
      });
    });
    this.focusTerm();
  }

  private scheduleFit(): void {
    if (this.fitTimer !== null) clearTimeout(this.fitTimer);
    this.fitTimer = setTimeout(() => { this.fitTimer = null; this.fitToModal(); }, 120);
  }

  /** xterm at the modal's size and the PTY aligned: the TUI gets SIGWINCH and redraws wide. */
  private fitToModal(): void {
    const term = this.xterm;
    const fit = this.fit;
    const origin = this.ptyOrigin;
    if (!term || !fit || !origin) return;
    const host = this.termRef()?.nativeElement;
    if (!host || host.offsetWidth === 0 || host.offsetHeight === 0) return;
    const d = fit.proposeDimensions();
    if (!d || !Number.isFinite(d.cols) || !Number.isFinite(d.rows) || d.cols < 20 || d.rows < 5) return;
    const cols = Math.floor(d.cols);
    const rows = Math.floor(d.rows);
    if (cols !== term.cols || rows !== term.rows) term.resize(cols, rows);
    if (this.ptySent?.cols === cols && this.ptySent?.rows === rows) return;
    this.ptySent = { cols, rows };
    this.resizePty(origin.kind, origin.id, cols, rows);
    term.scrollToBottom();
  }

  private resizePty(kind: 'session' | 'sub', id: string, cols: number, rows: number): void {
    // The registry always holds the real PTY grid: whoever remounts the pane replays correctly.
    this.dims.set(kind === 'session' ? `session:${id}` : `sa:${id}`, cols, rows);
    const p = kind === 'session' ? this.sessions.resizeSession(id, cols, rows) : this.subAgents.resizeSubAgent(id, cols, rows);
    void Promise.resolve(p).catch(() => { /* PTY closed or in standby: nothing to do */ });
  }

  private detach(): void {
    if (this.fitTimer !== null) { clearTimeout(this.fitTimer); this.fitTimer = null; }
    this.resizeObs?.disconnect();
    this.resizeObs = null;
    const origin = this.ptyOrigin;
    const sent = this.ptySent;
    if (origin && sent && (sent.cols !== origin.cols || sent.rows !== origin.rows)) {
      this.resizePty(origin.kind, origin.id, origin.cols, origin.rows);
    }
    this.ptyOrigin = null;
    this.ptySent = null;
    this.fit = null;
    this.unsubOutput?.();
    this.unsubOutput = null;
    this.unwatchAppearance?.();
    this.unwatchAppearance = null;
    this.xterm?.dispose();
    this.xterm = null;
    this.attached = null;
  }
}
