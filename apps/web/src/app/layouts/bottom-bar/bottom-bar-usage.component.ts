import { ChangeDetectionStrategy, Component, CUSTOM_ELEMENTS_SCHEMA, ElementRef, computed, inject, input, output, signal, viewChild } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { Router } from '@angular/router';
import { Store } from '@ngrx/store';
import { TranslateModule } from '@ngx-translate/core';
import { getActiveSession } from '@/store/sessions/session.selectors';
import { getAllProviderUsage } from '@/store/token-efficiency/token-efficiency.selectors';
import { probeProviderUsage } from '@/store/token-efficiency/token-efficiency.actions';
import { ProviderUsageSnapshot, SessionTokenStats } from '@/store/token-efficiency/token-efficiency.state';
import { EscCloseDirective } from '@/app/common/esc-close.directive';
import { PROVIDER_LOGOS } from '../../views/admin-core/sessions/services/spawn-providers.const';
import { PROVIDER_LABELS } from '../../views/admin-core/sessions/services/provider-limit.service';

const DISPLAY_KEY = 'po-usage-display';
const MODE_KEY = 'po-usage-mode';
/** A reading older than this is shown dimmed: the quota has moved since. */
const STALE_MS = 30 * 60 * 1000;
const WARN_PCT = 80;
const HIGH_PCT = 90;

type Tone = 'ok' | 'warn' | 'high';

export interface UsageWindow {
  /** i18n key (session / week) or the label the provider's CLI printed. */
  label: string;
  translate: boolean;
  used: number;
  tone: Tone;
  resets: string;
}

export interface UsageRow {
  provider: string;
  label: string;
  logo: string;
  account: string;
  windows: UsageWindow[];
  /** Highest consumption among the windows: drives the order (worst first). */
  worst: number;
  stale: boolean;
  age: string;
}

function tone(used: number): Tone {
  return used >= HIGH_PCT ? 'high' : used >= WARN_PCT ? 'warn' : 'ok';
}

function clampPct(n: unknown): number {
  const v = Number(n);
  return Number.isFinite(v) ? Math.max(0, Math.min(100, Math.round(v))) : 0;
}

/** "<1m", "12m", "3h", "2d": short and language-neutral. */
export function shortAge(ms: number): string {
  const min = Math.floor(ms / 60_000);
  if (min < 1) return '<1m';
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

/**
 * One row per provider from the per-session snapshots: usage is an account
 * quota, so the newest reading of each provider wins. Providers without a
 * quota window (activity metrics only) are left out.
 */
export function buildUsageRows(usage: Record<string, ProviderUsageSnapshot>, now: number): UsageRow[] {
  const newest = new Map<string, ProviderUsageSnapshot>();
  for (const snap of Object.values(usage ?? {})) {
    if (!snap?.provider) continue;
    const prev = newest.get(snap.provider);
    if (!prev || Date.parse(snap.timestamp) > Date.parse(prev.timestamp)) newest.set(snap.provider, snap);
  }
  const rows: UsageRow[] = [];
  for (const snap of newest.values()) {
    const windows: UsageWindow[] = [];
    const push = (label: string, translate: boolean, pct: unknown, resets: string | undefined) => {
      const used = clampPct(pct);
      windows.push({ label, translate, used, tone: tone(used), resets: resets ?? '' });
    };
    if (snap.sessionPercent > 0 || snap.sessionResets) push('BOTTOM_BAR.USAGE.Session', true, snap.sessionPercent, snap.sessionResets);
    if (snap.weeklyPercent > 0 || snap.weeklyResets) push('BOTTOM_BAR.USAGE.Week', true, snap.weeklyPercent, snap.weeklyResets);
    if (snap.modelWeeklyLabel && snap.modelWeeklyPercent !== undefined) {
      push(snap.modelWeeklyLabel, false, snap.modelWeeklyPercent, snap.modelWeeklyResets);
    }
    // Providers whose CLI prints other buckets only (no session/week pair).
    if (windows.length === 0) {
      for (const s of snap.sections ?? []) push(s.label, false, s.percentUsed, s.resetsLabel);
    }
    if (windows.length === 0) continue;
    const ts = Date.parse(snap.timestamp);
    const ageMs = Number.isFinite(ts) ? Math.max(0, now - ts) : 0;
    rows.push({
      provider: snap.provider,
      label: PROVIDER_LABELS[snap.provider] ?? snap.provider,
      logo: PROVIDER_LOGOS[snap.provider] ?? PROVIDER_LOGOS['generic-shell'],
      account: snap.accountName ?? '',
      windows,
      worst: Math.max(...windows.map((w) => w.used)),
      stale: ageMs > STALE_MS,
      age: shortAge(ageMs),
    });
  }
  return rows.sort((a, b) => b.worst - a.worst || a.label.localeCompare(b.label));
}

/**
 * Bottom-bar usage area: one chip per provider (logo + session · week), worst
 * first, and a panel with the bars, the resets and — for the provider of the
 * active session — the token efficiency of that session.
 */
@Component({
  selector: 'app-bottom-bar-usage',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [TranslateModule, EscCloseDirective],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  template: `
    @if (rows().length > 0 || stats()) {
      <div class="usage-area">
        <button #btn type="button" class="usage-btn" [class.open]="open()" (click)="toggle()"
                aria-haspopup="dialog" [attr.aria-expanded]="open()" [attr.aria-label]="'BOTTOM_BAR.USAGE.Title' | translate">
          <span class="usage-unit">{{ (remaining() ? 'BOTTOM_BAR.USAGE.Left' : 'BOTTOM_BAR.USAGE.Used') | translate }}</span>
          @for (row of chips(); track row.provider) {
            <span class="usage-chip" [title]="chipTitle(row)">
              <img [src]="row.logo" width="12" height="12" alt="" />
              @if (detailed()) {
                <span class="mini-bar" aria-hidden="true">
                  <span class="mini-fill" [class.warn]="headline(row).tone === 'warn'" [class.high]="headline(row).tone === 'high'"
                        [style.width.%]="shown(headline(row).used)"></span>
                </span>
              }
              @for (w of chipWindows(row); track $index; let last = $last) {
                <span class="usage-num">{{ shown(w.used) }}<span class="usage-pct">%</span></span>
                @if (!last) { <span class="usage-sep" aria-hidden="true">·</span> }
              }
              @if (row.stale) {
                <iconify-icon class="usage-stale" icon="lucide:triangle-alert" width="11"></iconify-icon>
              }
            </span>
          }
          @if (overflow() > 0) { <span class="usage-more">+{{ overflow() }}</span> }
          @if (rows().length === 0) { <span class="usage-more">--</span> }
        </button>
        @if (active()?.id) {
          <button type="button" class="usage-refresh" [class.spin]="spinning()" (click)="refresh()"
                  [title]="'BOTTOM_BAR.USAGE.Refresh' | translate" [attr.aria-label]="'BOTTOM_BAR.USAGE.Refresh' | translate">
            <iconify-icon icon="lucide:refresh-cw" width="11"></iconify-icon>
          </button>
        }
      </div>
    }

    @if (open()) {
      <div class="usage-backdrop" (click)="open.set(false)"></div>
      <div class="usage-panel" [style.left.px]="panelLeft()" role="dialog" [attr.aria-label]="'BOTTOM_BAR.USAGE.Title' | translate" appEscClose (escClose)="open.set(false)">
        <div class="up-head">
          <span class="up-title">{{ 'BOTTOM_BAR.USAGE.Title' | translate }}</span>
          <span class="up-dim">· {{ 'BOTTOM_BAR.USAGE.All providers' | translate }}</span>
          <span class="up-spacer"></span>
          <div class="up-seg" role="group">
            <button type="button" [class.on]="detailed()" (click)="setDetailed(true)">{{ 'BOTTOM_BAR.USAGE.Detailed' | translate }}</button>
            <button type="button" [class.on]="!detailed()" (click)="setDetailed(false)">{{ 'BOTTOM_BAR.USAGE.Compact' | translate }}</button>
          </div>
          <div class="up-seg" role="group">
            <button type="button" [class.on]="!remaining()" (click)="setRemaining(false)">{{ 'BOTTOM_BAR.USAGE.Used' | translate }}</button>
            <button type="button" [class.on]="remaining()" (click)="setRemaining(true)">{{ 'BOTTOM_BAR.USAGE.Left' | translate }}</button>
          </div>
        </div>

        <div class="up-body">
          @for (row of rows(); track row.provider) {
            <section class="up-row" [class.stale]="row.stale">
              <span class="up-icon-box"><img [src]="row.logo" width="14" height="14" alt="" /></span>
              <div class="up-main">
                <div class="up-line">
                  <span class="up-name">{{ row.label }}</span>
                  @if (row.account) { <span class="up-dim up-clip">· {{ row.account }}</span> }
                  <span class="up-spacer"></span>
                  @if (row.stale) { <iconify-icon class="usage-stale" icon="lucide:triangle-alert" width="11"></iconify-icon> }
                  <span class="up-dim up-clip">{{ soonestReset(row) || ('BOTTOM_BAR.USAGE.Updated' | translate: { time: row.age }) }}</span>
                </div>
                <div class="up-metrics">
                  @for (w of (detailed() ? row.windows : [headline(row)]); track $index) {
                    <span class="up-metric" [title]="w.resets">
                      <span class="up-metric-label">{{ w.translate ? (w.label | translate) : w.label }}</span>
                      <span class="up-mbar" role="progressbar" aria-valuemin="0" aria-valuemax="100" [attr.aria-valuenow]="w.used">
                        <span class="up-mfill" [class.warn]="w.tone === 'warn'" [class.high]="w.tone === 'high'" [style.width.%]="shown(w.used)"></span>
                      </span>
                      <span class="up-mpct" [class.warn]="w.tone === 'warn'" [class.high]="w.tone === 'high'">{{ shown(w.used) }}%</span>
                    </span>
                  }
                </div>
                @if (row.provider === active()?.provider && stats(); as st) {
                  <div class="up-eff">
                    <span class="up-dim">{{ 'BOTTOM_BAR.USAGE.This session' | translate }}</span>
                    <span class="up-mono">{{ fmtNum(st.tokensUsed) }} tok</span>
                    @if (efficiencyNote(st); as note) { <span class="up-mono good">{{ note }}</span> }
                  </div>
                }
              </div>
            </section>
          } @empty {
            <p class="up-empty">{{ 'BOTTOM_BAR.USAGE.Empty' | translate }}</p>
          }
          @if (!activeHasRow()) {
            @if (stats(); as st) {
              <div class="up-eff standalone">
                <span class="up-dim">{{ 'BOTTOM_BAR.USAGE.This session' | translate }}</span>
                <span class="up-mono">{{ fmtNum(st.tokensUsed) }} tok</span>
                @if (efficiencyNote(st); as note) { <span class="up-mono good">{{ note }}</span> }
              </div>
            }
          }
        </div>

        <div class="up-foot">
          @if (stats()) {
            <button type="button" class="up-foot-btn" (click)="openReport()">{{ 'BOTTOM_BAR.USAGE.Efficiency report' | translate }}</button>
          }
          <button type="button" class="up-foot-btn" (click)="manageAccounts()">{{ 'BOTTOM_BAR.USAGE.Manage accounts' | translate }}</button>
        </div>
      </div>
    }
  `,
  styles: `
    /* A real box: the bar gives its first child the content-area offset
       (sidebar + mic dock), which display:contents would swallow. */
    :host { display: inline-flex; align-items: center; align-self: stretch; flex: none; }
    .usage-area { display: inline-flex; align-items: center; height: 100%; }
    .usage-btn {
      display: inline-flex; align-items: center; gap: 14px; height: 100%;
      padding: 0 var(--po-space-2) 0 var(--po-space-3); border: 0; background: transparent; cursor: pointer;
      color: var(--po-text-secondary); font: inherit; font-size: 11px; white-space: nowrap;
      transition: background var(--po-duration-fast) var(--po-ease-out);
    }
    .usage-btn:hover, .usage-btn.open { background: var(--po-bg-2); }
    .usage-unit, .usage-sep, .usage-more { color: var(--po-text-tertiary); }
    .usage-chip { display: inline-flex; align-items: center; gap: 6px; }
    .usage-chip img { flex: none; border-radius: 2px; }
    .usage-num { font-variant-numeric: tabular-nums; color: var(--po-text-primary); }
    .usage-pct { font-size: 0.82em; opacity: 0.7; margin-left: 1px; }
    .usage-stale { color: var(--promptops-warning, #d97706); flex: none; }
    /* In the bar the meter stays neutral (color lives in the panel); only a
       window past the thresholds tints its own fill. */
    .mini-bar { width: 48px; height: 6px; border-radius: 3px; background: var(--po-bg-3, var(--po-bg-2)); overflow: hidden; flex: none; }
    .mini-fill { display: block; height: 100%; border-radius: 3px; background: var(--po-text-tertiary); opacity: 0.7; }
    .mini-fill.warn { background: var(--promptops-warning, #d97706); opacity: 1; }
    .mini-fill.high { background: var(--promptops-danger, #dc2626); opacity: 1; }
    .usage-refresh {
      display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; margin-right: var(--po-space-2);
      border: 0; border-radius: 5px; background: transparent; color: var(--po-text-tertiary); cursor: pointer;
    }
    .usage-refresh:hover { background: var(--po-bg-2); color: var(--po-text-primary); }
    .usage-refresh.spin iconify-icon { animation: usage-spin 0.9s linear infinite; }
    @keyframes usage-spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .usage-refresh.spin iconify-icon { animation: none; } }

    .usage-backdrop { position: fixed; inset: 0; z-index: 1002; }
    .usage-panel {
      position: fixed; bottom: calc(var(--po-bottombar-h) + 6px); z-index: 1003;
      width: min(440px, calc(100vw - 24px));
      max-height: min(70vh, 560px); display: flex; flex-direction: column;
      background: var(--po-bg-1); color: var(--po-text-primary);
      border: 1px solid var(--po-border-strong, var(--po-border-subtle)); border-radius: 10px;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.28); font-size: 12px;
    }
    .up-head {
      display: flex; align-items: center; gap: 6px; flex: none;
      padding: 8px 10px 8px 12px; border-bottom: 1px solid var(--po-border-subtle);
    }
    .up-title, .up-name { font-weight: var(--po-weight-semibold); }
    .up-dim { color: var(--po-text-secondary); }
    .up-clip { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
    .up-spacer { flex: 1; }
    .up-seg { display: inline-flex; padding: 2px; border-radius: 6px; background: var(--po-bg-2); }
    .up-seg button {
      border: 0; background: transparent; color: var(--po-text-secondary); font: inherit; font-size: 11px;
      padding: 2px 7px; border-radius: 4px; cursor: pointer;
    }
    .up-seg button.on { background: var(--po-bg-0); color: var(--po-text-primary); box-shadow: 0 0 0 1px var(--po-border-subtle); }
    .up-body { overflow-y: auto; padding: 4px 6px; }
    .up-row { display: flex; gap: 10px; padding: 8px 6px; border-radius: 8px; }
    .up-row:hover { background: var(--po-bg-2); }
    .up-icon-box {
      flex: none; width: 20px; height: 20px; display: inline-flex; align-items: center; justify-content: center;
      border-radius: 5px; background: var(--po-bg-2); border: 1px solid var(--po-border-subtle);
    }
    .up-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 5px; }
    .up-line { display: flex; align-items: center; gap: 5px; min-width: 0; line-height: 20px; }
    .up-name { flex: none; }
    .up-metrics { display: flex; flex-wrap: wrap; gap: 4px 14px; }
    .up-row.stale .up-metrics { opacity: 0.6; }
    .up-metric { display: inline-flex; align-items: center; gap: 6px; }
    .up-metric-label { font-size: 10px; color: var(--po-text-secondary); max-width: 130px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .up-mbar { width: 28px; height: 5px; border-radius: 3px; background: var(--po-bg-3, var(--po-border-subtle)); overflow: hidden; flex: none; }
    .up-mfill { display: block; height: 100%; border-radius: 3px; background: var(--promptops-success, #16a34a); }
    .up-mfill.warn { background: var(--promptops-warning, #d97706); }
    .up-mfill.high { background: var(--promptops-danger, #dc2626); }
    .up-mpct, .up-mono { font-variant-numeric: tabular-nums; font-size: 11px; }
    .up-mpct.warn { color: var(--promptops-warning, #d97706); }
    .up-mpct.high { color: var(--promptops-danger, #dc2626); }
    .up-eff { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 11px; }
    .up-eff.standalone { padding: 8px 6px; }
    .up-mono.good { color: var(--promptops-success, #16a34a); }
    .up-empty { margin: 10px 6px; color: var(--po-text-secondary); }
    .up-foot { flex: none; display: flex; flex-direction: column; padding: 4px 6px 6px; border-top: 1px solid var(--po-border-subtle); }
    .up-foot-btn {
      text-align: left; border: 0; background: transparent; color: var(--po-text-primary); font: inherit;
      padding: 6px; border-radius: 6px; cursor: pointer;
    }
    .up-foot-btn:hover { background: var(--po-bg-2); }
  `,
})
export class BottomBarUsageComponent {
  private store = inject(Store);
  private router = inject(Router);

  /** Token stats of the active session (null outside a session). */
  readonly stats = input<SessionTokenStats | null>(null);
  /** Chips that fit in the bar; the rest collapse into "+N". */
  readonly maxChips = input(4);
  readonly openEfficiency = output<void>();

  private usage = toSignal(this.store.select(getAllProviderUsage), { initialValue: {} as Record<string, ProviderUsageSnapshot> });
  readonly active = toSignal(this.store.select(getActiveSession), { initialValue: null });

  readonly open = signal(false);
  private btn = viewChild<ElementRef<HTMLElement>>('btn');
  /** Panel x: under the button, kept inside the window. */
  readonly panelLeft = signal(12);
  readonly remaining = signal(readRemaining());
  /** Detailed: mini meter + session and week in the bar, every window in the panel. Compact: the headline window only. */
  readonly detailed = signal(readDetailed());
  readonly spinning = signal(false);
  /** Bumped on open so ages and staleness are computed against "now". */
  private clock = signal(Date.now());

  readonly rows = computed(() => buildUsageRows(this.usage(), this.clock()));
  readonly chips = computed(() => this.rows().slice(0, this.maxChips()));
  readonly overflow = computed(() => Math.max(0, this.rows().length - this.maxChips()));
  readonly activeHasRow = computed(() => {
    const provider = this.active()?.provider;
    return !!provider && this.rows().some((r) => r.provider === provider);
  });

  toggle(): void {
    this.clock.set(Date.now());
    const rect = this.btn()?.nativeElement.getBoundingClientRect();
    if (rect) {
      const width = Math.min(420, window.innerWidth - 24);
      this.panelLeft.set(Math.max(12, Math.min(rect.left, window.innerWidth - width - 12)));
    }
    this.open.update((v) => !v);
  }

  setRemaining(on: boolean): void {
    this.remaining.set(on);
    try { localStorage.setItem(DISPLAY_KEY, on ? 'left' : 'used'); } catch { /* storage off */ }
  }

  setDetailed(on: boolean): void {
    this.detailed.set(on);
    try { localStorage.setItem(MODE_KEY, on ? 'detailed' : 'compact'); } catch { /* storage off */ }
  }

  /** The window that matters most: the most consumed one. */
  headline(row: UsageRow): UsageWindow {
    return row.windows.reduce((a, b) => (b.used > a.used ? b : a), row.windows[0]);
  }

  chipWindows(row: UsageRow): UsageWindow[] {
    return this.detailed() ? row.windows.slice(0, 2) : [this.headline(row)];
  }

  soonestReset(row: UsageRow): string {
    return row.windows.find((w) => w.resets)?.resets ?? '';
  }

  manageAccounts(): void {
    this.open.set(false);
    void this.router.navigate(['/admin/provider-accounts']);
  }

  /** Number to print: consumed, or what is left when the user prefers that. */
  shown(used: number): number {
    return this.remaining() ? 100 - used : used;
  }

  refresh(): void {
    const session = this.active();
    if (!session?.id) return;
    this.store.dispatch(probeProviderUsage({ sessionId: session.id, ...(session.provider ? { provider: session.provider } : {}) }));
    this.clock.set(Date.now());
    this.spinning.set(true);
    setTimeout(() => this.spinning.set(false), 1800);
  }

  openReport(): void {
    this.open.set(false);
    this.openEfficiency.emit();
  }

  chipTitle(row: UsageRow): string {
    const parts = row.windows.map((w) => `${w.translate ? w.label.split('.').pop() : w.label} ${w.used}%${w.resets ? ` (${w.resets})` : ''}`);
    return `${row.label}${row.account ? ` · ${row.account}` : ''}: ${parts.join(' · ')} — ${row.age}`;
  }

  /** "cache 83%" when there is no measured saving, else "-12k · 4.2%". */
  efficiencyNote(st: SessionTokenStats): string {
    if (st.savingsAvailable === false) {
      const hit = st.cacheHitPercentage ?? 0;
      return hit > 0 ? `cache ${hit.toFixed(0)}%` : '';
    }
    return st.tokensSaved > 0 ? `-${this.fmtNum(st.tokensSaved)} · ${st.efficiencyPercentage.toFixed(1)}%` : '';
  }

  fmtNum(n: number): string {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
    return String(Math.round(n));
  }
}

function readDetailed(): boolean {
  try { return localStorage.getItem(MODE_KEY) !== 'compact'; } catch { return true; }
}

function readRemaining(): boolean {
  try { return localStorage.getItem(DISPLAY_KEY) === 'left'; } catch { return false; }
}
