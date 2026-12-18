import { Component, ElementRef, HostListener, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { toSignal } from '@angular/core/rxjs-interop';
import { Store } from '@ngrx/store';
import { getActiveSessionId, getSessions } from '@/store/sessions/session.selectors';
import { AgentsDashboardService } from '../agents-dashboard/agents-dashboard.service';
import { FloorPlanService } from '../floor-plan/floor-plan.service';
import { SnapshotSession, SnapshotWorkspace } from '../../plugins/plugin-workspace-snapshot';
import { PROVIDER_LABELS } from '../services/provider-limit.service';
import { SessionHostsService, commandHost } from '../services/session-host';
import { LOCAL_MACHINE, UNKNOWN_REMOTE_MACHINE, machineKeyForPath } from '../session-sidebar/machine-tree';
import { SidebarMachineStateService } from '../session-sidebar/sidebar-machine-state.service';
import { SPAWN_PROVIDERS } from '../services/spawn-providers.const';
import { Automation, AutomationKind, AutomationRun, AutomationsService, WEEKDAYS, describeSchedule, recapLine, skipReason } from './automations.service';
import { A11yClickDirective } from '@common/a11y-click.directive';

interface PickRow {
  key: string; kind: 'folder' | 'workspace' | 'session'; depth: number; name: string;
  id?: string; status?: string; standby?: boolean; count?: number; collapsed?: boolean; color?: string | null;
}

interface Draft {
  id: string; name: string; prompt: string; machine: string; sessionId: string; provider: string;
  kind: AutomationKind; time: string; weekday: number; minutes: number; enabled: boolean;
}

const RUN_LABEL: Record<AutomationRun['status'], string> = { started: 'Started', done: 'Done', skipped: 'Skipped', error: 'Error', missed: 'Missed' };

/**
 * Built-in "Automations" plugin in the sessions view: it takes the place of the agents.
 * List of automations, inline form to create or edit them, history of the latest runs.
 * Keyboard: Esc closes the form, then the panel; ⌘/Ctrl+Enter saves.
 */
@Component({
  selector: 'app-automations-view',
  standalone: true,
  imports: [FormsModule, A11yClickDirective],
  template: `
    <div class="au">
      <header class="au-head">
        <div class="au-title">
          <i class="ti ti-clock-play" aria-hidden="true"></i>
          <h2>Automations</h2><span class="au-new">New</span>
          <p>{{ subtitle() }}</p>
        </div>
        <div class="au-actions">
          <button type="button" class="au-btn primary" (click)="startNew()" [disabled]="!au.available() || !sessions().length"><i class="ti ti-plus" aria-hidden="true"></i> New automation</button>
          <button type="button" class="au-icon" (click)="au.close()" title="Close (Esc)" aria-label="Close"><i class="ti ti-x" aria-hidden="true"></i></button>
        </div>
      </header>

      <div class="au-body">
        @if (!au.available()) {
          <div class="au-empty">
            <i class="ti ti-device-desktop" aria-hidden="true"></i>
            <strong>Desktop app only</strong>
            <p>Automations start agents on this computer, so they need the PromptOps desktop app.</p>
          </div>
        } @else {
          @if (draft(); as d) {
            <form class="au-form" (ngSubmit)="submit()" (keydown.meta.enter)="submit()" (keydown.control.enter)="submit()">
              <div class="au-form-title">{{ d.id ? 'Edit automation' : 'New automation' }}@if (au.proposal()) { <span class="au-from-agent"><i class="ti ti-robot" aria-hidden="true"></i> Proposed by your agent · review it, then Create</span> }</div>
              <label class="au-field">
                <span>Name</span>
                <input type="text" name="name" [(ngModel)]="d.name" maxlength="80" placeholder="Nightly dependency check" autocomplete="off" required>
              </label>
              <label class="au-field">
                <span>Prompt</span>
                <textarea name="prompt" [(ngModel)]="d.prompt" rows="4" maxlength="20000" placeholder="What should the agent do each time?" required></textarea>
              </label>
              <div class="au-grid au-grid-where">
                <label class="au-field">
                  <span>Machine</span>
                  <select name="machine" [ngModel]="d.machine" (ngModelChange)="setMachine(d, $event)">
                    @for (m of machines(); track m.key) { <option [value]="m.key">{{ m.label }}</option> }
                  </select>
                </label>
                <div class="au-field au-pick">
                  <span id="au-pick-label">Session</span>
                  <button type="button" class="au-pick-btn" (click)="togglePicker()" aria-haspopup="listbox" [attr.aria-expanded]="pickerOpen()" aria-labelledby="au-pick-label">
                    <i class="ti ti-terminal-2" aria-hidden="true"></i>
                    <span class="au-pick-value" [class.empty]="!d.sessionId">{{ pickedLabel(d.sessionId) }}</span>
                    <i class="ti ti-chevron-down" aria-hidden="true"></i>
                  </button>
                  @if (pickerOpen()) {
                    <div class="au-pick-backdrop" (click)="pickerOpen.set(false)"></div>
                    <div class="au-pick-pop" role="dialog" aria-label="Choose a session">
                      <div class="au-pick-search">
                        <i class="ti ti-search" aria-hidden="true"></i>
                        <input #pickSearch type="text" [ngModel]="pickQuery()" (ngModelChange)="pickQuery.set($event); pickIndex.set(0)" [ngModelOptions]="{ standalone: true }"
                               placeholder="Search sessions, workspaces, folders" aria-label="Search sessions" autocomplete="off" spellcheck="false" (keydown)="onPickKey($event, d)">
                      </div>
                      <div class="au-pick-list" role="listbox">
                        @for (row of pickRows(); track row.key) {
                          @if (row.kind === 'session') {
                            <button type="button" role="option" class="au-pick-row is-session" [style.padding-left.px]="12 + row.depth * 16"
                                    [class.cursor]="row.id === cursorId()" [class.selected]="row.id === d.sessionId" [attr.aria-selected]="row.id === d.sessionId" (click)="pick(d, row.id)">
                              <span [class]="'au-dot d-' + row.status" aria-hidden="true"></span>
                              <span class="au-pick-name">{{ row.name }}</span>
                              @if (row.standby) { <span class="au-pick-tag">standby</span> }
                              @if (row.id === d.sessionId) { <i class="ti ti-check" aria-hidden="true"></i> }
                            </button>
                          } @else {
                            <button type="button" class="au-pick-row is-group" [style.padding-left.px]="8 + row.depth * 16" (click)="toggleGroup(row.key)" [attr.aria-expanded]="!row.collapsed">
                              <i class="ti" [class.ti-chevron-down]="!row.collapsed" [class.ti-chevron-right]="row.collapsed" aria-hidden="true"></i>
                              <i class="ti" [class.ti-folder]="row.kind === 'folder'" [class.ti-stack-2]="row.kind === 'workspace'" [style.color]="row.color" aria-hidden="true"></i>
                              <span class="au-pick-name">{{ row.name }}</span>
                              <span class="au-pick-count">{{ row.count }}</span>
                            </button>
                          }
                        } @empty {
                          <div class="au-pick-empty">{{ pickQuery() ? 'No session matches' : 'No open session on this machine' }}</div>
                        }
                      </div>
                    </div>
                  }
                </div>
              </div>
              <div class="au-grid">
                <label class="au-field">
                  <span>Agent</span>
                  <select name="provider" [(ngModel)]="d.provider">
                    <option value="">Same as the session</option>
                    @for (p of providers; track p.value) { <option [value]="p.value">{{ p.label }}</option> }
                  </select>
                </label>
                <label class="au-field">
                  <span>Repeat</span>
                  <select name="kind" [(ngModel)]="d.kind">
                    <option value="daily">Every day</option>
                    <option value="weekdays">Weekdays (Mon–Fri)</option>
                    <option value="weekly">Once a week</option>
                    <option value="interval">Every N minutes</option>
                  </select>
                </label>
                @if (d.kind === 'weekly') {
                  <label class="au-field">
                    <span>Day</span>
                    <select name="weekday" [(ngModel)]="d.weekday">
                      @for (w of weekdays; track $index) { <option [ngValue]="$index">{{ w }}</option> }
                    </select>
                  </label>
                }
                @if (d.kind === 'interval') {
                  <label class="au-field">
                    <span>Minutes</span>
                    <input type="number" name="minutes" [(ngModel)]="d.minutes" min="5" max="10080" step="5" required>
                  </label>
                } @else {
                  <label class="au-field">
                    <span>Time</span>
                    <input type="time" name="time" [(ngModel)]="d.time" required>
                  </label>
                }
              </div>
              <p class="au-note"><i class="ti ti-info-circle" aria-hidden="true"></i> Runs only while PromptOps is open and the session is awake. The agent asks for confirmations like one you start by hand.</p>
              @if (error()) { <p class="au-error" role="alert">{{ error() }}</p> }
              <div class="au-form-actions">
                <button type="button" class="au-btn" (click)="cancel()">Cancel</button>
                <button type="submit" class="au-btn primary" [disabled]="saving()">{{ d.id ? 'Save' : 'Create' }}</button>
              </div>
            </form>
          }

          @if (!au.automations().length && !draft()) {
            <div class="au-empty">
              <i class="ti ti-calendar-time" aria-hidden="true"></i>
              <strong>No automations yet</strong>
              @if (sessions().length) {
                <p>Schedule a prompt on one of your sessions: a nightly dependency check, a weekly triage, a flaky-test sweep.</p>
                <button type="button" class="au-btn primary" (click)="startNew()"><i class="ti ti-plus" aria-hidden="true"></i> New automation</button>
              } @else {
                <p>Open a session first: an automation starts its agent inside a session.</p>
              }
            </div>
          }

          @if (au.automations().length) {
            <section class="au-section">
              <div class="au-section-title">Scheduled</div>
              @for (a of au.automations(); track a.id) {
                <div class="au-row" [class.off]="!a.enabled">
                  <button type="button" class="au-switch" role="switch" [attr.aria-checked]="a.enabled" (click)="toggle(a)" [attr.aria-label]="(a.enabled ? 'Pause ' : 'Resume ') + a.name" [title]="a.enabled ? 'Pause' : 'Resume'">
                    <span class="au-switch-track" aria-hidden="true"><span class="au-switch-thumb"></span></span>
                  </button>
                  <div class="au-row-main">
                    <div class="au-row-name">{{ a.name }}</div>
                    <div class="au-row-meta">
                      <span>{{ describe(a) }}</span><span class="au-sep">·</span>
                      <span>{{ sessionLabel(a) }}</span><span class="au-sep">·</span>
                      <span>{{ providerLabel(a) }}</span>
                    </div>
                    @if (lastRecap(a); as last) {
                      <button type="button" class="au-row-last" (click)="toggleRecap(last.id)" title="Show the recap of the last run">
                        <i class="ti ti-message-2-check" aria-hidden="true"></i> <strong>Last run</strong> · {{ when(last.finishedAt) }} · {{ line(last.summary) }}
                      </button>
                    }
                  </div>
                  <div class="au-row-next">
                    @if (!a.enabled) { <span class="au-faint">Paused</span> }
                    @else if (blocked(a)) { <span class="au-warn" [title]="blocked(a)"><i class="ti ti-alert-triangle" aria-hidden="true"></i> {{ blocked(a) }}</span> }
                    @else { <span>Next: {{ when(a.nextRunAt) }}</span> }
                  </div>
                  <div class="au-row-actions">
                    @if (confirmDelete() === a.id) {
                      <button type="button" class="au-btn danger" (click)="remove(a)">Delete</button>
                      <button type="button" class="au-btn" (click)="confirmDelete.set(null)">Keep</button>
                    } @else {
                      <button type="button" class="au-btn" (click)="au.runNow(a.id)" title="Start it now, the schedule stays the same"><i class="ti ti-player-play" aria-hidden="true"></i> Run now</button>
                      <button type="button" class="au-icon" (click)="edit(a)" title="Edit" [attr.aria-label]="'Edit ' + a.name"><i class="ti ti-pencil" aria-hidden="true"></i></button>
                      <button type="button" class="au-icon" (click)="confirmDelete.set(a.id)" title="Delete" [attr.aria-label]="'Delete ' + a.name"><i class="ti ti-trash" aria-hidden="true"></i></button>
                    }
                  </div>
                </div>
              }
            </section>
          }

          @if (au.runs().length) {
            <section class="au-section">
              <div class="au-section-title">Recent runs</div>
              @for (r of recentRuns(); track r.id) {
                <div appA11yClick [a11yDisabled]="!r.summary" class="au-run" [class.has-recap]="!!r.summary" (click)="r.summary && toggleRecap(r.id)">
                  <span class="au-run-status" [class]="'au-run-status s-' + r.status">{{ runLabel[r.status] }}</span>
                  <span class="au-run-name">{{ r.automationName }}</span>
                  <span class="au-run-detail">{{ r.summary ? line(r.summary) : (r.detail || (r.manual ? 'Run now' : 'On schedule')) }}</span>
                  @if (canOpen(r)) {
                    <button type="button" class="au-btn" (click)="$event.stopPropagation(); openRun(r)" title="Go to the agent this run started"><i class="ti ti-terminal-2" aria-hidden="true"></i> Open agent</button>
                  }
                  <span class="au-run-when">{{ when(r.at) }}</span>
                </div>
                @if (recapOpen() === r.id && r.summary) {
                  <div class="au-run-recap"><div class="au-run-recap-title"><i class="ti ti-message-2-check" aria-hidden="true"></i> Recap of this run</div>{{ r.summary }}</div>
                }
              }
            </section>
          }
        }
      </div>
    </div>
  `,
  styles: [`
    :host { display: flex; flex-direction: column; min-height: 0; min-width: 0; container-type: inline-size; background: var(--po-bg-0, #0d1117);
      --au-accent: var(--po-accent, #6366F1); --au-warning: var(--po-warning, #d29922); --au-error: var(--po-error, #f85149);
      --au-success: var(--au-success); --au-border: var(--po-border-subtle, rgba(128,128,128,.25));
      --au-text: var(--po-text-primary, #e6edf3); --au-muted: var(--po-text-secondary, #9da5b4); --au-faint: var(--po-text-tertiary, rgba(157,165,180,.7));
      --au-hover: color-mix(in srgb, var(--au-text) 6%, transparent); --au-raised: var(--po-bg-1, #161b22);
      --au-mono: var(--po-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); }
    .au { display: flex; flex-direction: column; height: 100%; min-height: 0; overflow: hidden; font-size: 0.8125rem; color: var(--au-text); }
    .au-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-height: 34px; padding: 0 10px; flex-shrink: 0;
      background: var(--au-raised); border-bottom: 1px solid var(--au-border); }
    .au-title { display: flex; align-items: center; gap: 8px; min-width: 0; }
    .au-title > .ti { font-size: 15px; color: var(--au-accent); }
    .au-title h2 { margin: 0; font-size: 0.72rem; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; white-space: nowrap; }
    .au-title p { margin: 0; font-family: var(--au-mono); font-size: 0.68rem; color: var(--au-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .au-new { font-family: var(--au-mono); font-size: 0.6rem; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; padding: 0 5px; border-radius: 2px;
      color: var(--au-accent); border: 1px solid var(--au-accent); line-height: 14px; }
    .au-actions { display: flex; align-items: center; gap: 4px; flex: none; }
    .au-icon { width: 22px; height: 22px; border-radius: 3px; border: 0; background: transparent; color: var(--au-muted); display: inline-grid; place-items: center; cursor: pointer; }
    .au-icon:hover { background: color-mix(in srgb, var(--au-text) 12%, transparent); color: var(--au-text); }
    .au-btn { display: inline-flex; align-items: center; gap: 5px; font: inherit; height: 22px; padding: 0 9px; border-radius: 3px; cursor: pointer; white-space: nowrap;
      border: 1px solid var(--au-border); background: transparent; color: var(--au-text); }
    .au-btn:hover:not(:disabled) { background: var(--au-hover); }
    .au-btn.primary { border-color: transparent; background: var(--au-accent); color: var(--po-accent-on, #fff); }
    .au-btn.primary:hover:not(:disabled) { background: var(--au-accent); filter: brightness(1.12); }
    .au-btn.danger { border-color: var(--au-error); color: var(--au-error); }
    .au-btn:disabled { opacity: .45; cursor: default; }
    .au-btn:focus-visible, .au-icon:focus-visible, .au-switch:focus-visible { outline: 2px solid var(--au-accent); outline-offset: 1px; }

    .au-body { flex: 1; min-height: 0; overflow: auto; padding: 24px 16px; display: flex; flex-direction: column; align-items: center; gap: 22px; }
    .au-body > * { width: 100%; max-width: 760px; }
    .au-empty { flex: 1; min-height: 220px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; text-align: center; color: var(--au-muted); }
    .au-empty .ti { font-size: 26px; color: var(--au-faint); }
    .au-empty strong { color: var(--au-text); font-size: 0.8rem; }
    .au-empty p { margin: 0; max-width: 46ch; }

    .au-form { display: flex; flex-direction: column; gap: 14px; padding: 18px 20px; border: 1px solid var(--au-border); border-radius: 8px; background: var(--au-raised); }
    .au-form-title { font-weight: 700; font-size: 0.9rem; }
    .au-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 12px; }
    .au-grid-where { grid-template-columns: minmax(150px, 1fr) minmax(0, 2fr); }
    @container (max-width: 520px) { .au-grid-where { grid-template-columns: minmax(0, 1fr); } }
    .au-field { display: flex; flex-direction: column; gap: 5px; margin: 0; min-width: 0; }
    .au-field > span { color: var(--au-muted); font-size: 0.72rem; font-weight: 600; }
    .au-field input, .au-field select, .au-field textarea { font: inherit; color: var(--au-text); background: var(--po-bg-0, #0d1117); border: 1px solid var(--au-border);
      border-radius: 6px; padding: 0 10px; height: 32px; min-width: 0; width: 100%; box-sizing: border-box; }
    .au-field select { appearance: none; -webkit-appearance: none; padding-right: 28px; cursor: pointer; background-repeat: no-repeat; background-position: right 9px center; background-size: 12px;
      background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%238b93a1' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M6 9l6 6 6-6'/%3E%3C/svg%3E"); }
    .au-field textarea { resize: vertical; height: auto; min-height: 104px; padding: 8px 10px; line-height: 1.5; font-family: var(--au-mono); font-size: 0.78rem; }
    .au-field input:focus, .au-field select:focus, .au-field textarea:focus { outline: 0; border-color: var(--au-accent); }
    .au-pick { position: relative; }
    .au-pick-btn { display: flex; align-items: center; gap: 8px; font: inherit; color: var(--au-text); background: var(--po-bg-0, #0d1117); border: 1px solid var(--au-border);
      border-radius: 6px; height: 32px; padding: 0 9px 0 10px; width: 100%; min-width: 0; cursor: pointer; text-align: left; }
    .au-pick-btn:focus-visible, .au-pick-btn[aria-expanded="true"] { outline: 0; border-color: var(--au-accent); }
    .au-pick-btn > .ti { flex: none; color: var(--au-muted); font-size: 14px; }
    .au-pick-value { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .au-pick-value.empty { color: var(--au-faint); }
    .au-pick-backdrop { position: fixed; inset: 0; z-index: 19; }
    .au-pick-pop { position: absolute; z-index: 20; top: calc(100% + 4px); left: 0; width: max(100%, 380px); max-width: calc(100vw - 48px); display: flex; flex-direction: column;
      background: var(--au-raised); border: 1px solid var(--au-border); border-radius: 8px; box-shadow: 0 10px 28px rgba(0,0,0,.35); overflow: hidden; }
    .au-pick-search { display: flex; align-items: center; gap: 8px; padding: 0 10px; border-bottom: 1px solid var(--au-border); color: var(--au-muted); }
    .au-pick-search input { flex: 1; min-width: 0; height: 34px; border: 0; border-radius: 0; padding: 0; background: transparent; color: var(--au-text); font: inherit; }
    .au-pick-search input:focus { outline: 0; }
    .au-pick-list { max-height: 300px; overflow-y: auto; padding: 4px; display: flex; flex-direction: column; }
    .au-pick-row { display: flex; align-items: center; gap: 7px; font: inherit; color: var(--au-text); background: transparent; border: 0; border-radius: 4px; min-height: 28px;
      padding-right: 10px; width: 100%; min-width: 0; cursor: pointer; text-align: left; flex: none; }
    .au-pick-row:hover, .au-pick-row.cursor { background: var(--au-hover); }
    .au-pick-row.cursor { box-shadow: inset 0 0 0 1px var(--au-border); }
    .au-pick-row.selected { color: var(--au-accent); font-weight: 600; }
    .au-pick-row.is-group { color: var(--au-muted); font-weight: 600; font-size: 0.75rem; }
    .au-pick-row .ti { flex: none; font-size: 13px; }
    .au-pick-name { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .au-pick-count, .au-pick-tag { flex: none; font-family: var(--au-mono); font-size: 0.66rem; color: var(--au-faint); font-weight: 400; }
    .au-pick-empty { padding: 14px 10px; color: var(--au-muted); text-align: center; }
    .au-dot { flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--au-faint); margin: 0 3px; }
    .d-working { background: var(--au-success); } .d-waiting { background: var(--au-warning); } .d-error { background: var(--au-error); } .d-idle { background: var(--au-muted); }
    .au-note { margin: 0; color: var(--au-muted); font-size: 0.75rem; line-height: 1.45; display: flex; gap: 6px; align-items: flex-start; }
    .au-note .ti { margin-top: 2px; flex: none; }
    .au-error { margin: 0; color: var(--au-error); }
    .au-form-actions { display: flex; justify-content: flex-end; gap: 8px; padding-top: 14px; border-top: 1px solid var(--au-border); }
    .au-form-actions .au-btn, .au-empty .au-btn { height: 30px; padding: 0 14px; border-radius: 6px; }

    .au-section { display: flex; flex-direction: column; }
    .au-section-title { font-size: 0.68rem; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; color: var(--au-muted); padding: 0 8px 8px; }
    .au-row { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; padding: 10px 8px; border-top: 1px solid var(--au-border); }
    .au-row:hover { background: var(--au-hover); }
    .au-row.off .au-row-main { opacity: .6; }
    .au-row-main { flex: 1 1 220px; min-width: 0; }
    .au-row-name { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .au-row-meta { color: var(--au-muted); font-size: 0.72rem; margin-top: 2px; display: flex; gap: 5px; flex-wrap: wrap; }
    .au-sep { color: var(--au-faint); }
    .au-row-next { flex: 0 1 240px; min-width: 0; font-family: var(--au-mono); font-size: 0.68rem; color: var(--au-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .au-faint { color: var(--au-faint); }
    .au-warn { color: var(--au-warning); }
    .au-row-actions { display: flex; align-items: center; gap: 4px; flex: none; }
    .au-switch { border: 0; background: transparent; padding: 4px 2px; cursor: pointer; border-radius: 3px; flex: none; }
    .au-switch-track { display: block; width: 28px; height: 16px; border-radius: 999px; background: color-mix(in srgb, var(--au-text) 18%, transparent); position: relative; }
    .au-switch-thumb { position: absolute; top: 2px; left: 2px; width: 12px; height: 12px; border-radius: 50%; background: var(--au-muted); transition: left .12s; }
    .au-switch[aria-checked="true"] .au-switch-track { background: color-mix(in srgb, var(--au-accent) 45%, transparent); }
    .au-switch[aria-checked="true"] .au-switch-thumb { left: 14px; background: var(--po-accent-on, #fff); }

    .au-run { display: flex; align-items: center; gap: 12px; padding: 7px 8px; border-top: 1px solid var(--au-border); min-width: 0; }
    .au-run-status { flex: none; width: 58px; font-family: var(--au-mono); font-size: 0.66rem; font-weight: 700; text-transform: uppercase; }
    .s-started { color: var(--au-success); } .s-error { color: var(--au-error); } .s-skipped, .s-missed { color: var(--au-warning); }
    .au-run-name { flex: 0 1 200px; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .au-from-agent { margin-left: 10px; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; color: var(--po-accent-text, #7c6cff); background: color-mix(in srgb, var(--po-accent, #7c6cff) 14%, transparent); vertical-align: middle; }
    .au-run.has-recap { cursor: pointer; }
    .au-run.has-recap:hover { background: color-mix(in srgb, var(--po-text-primary) 4%, transparent); }
    .au-run-status.s-done { color: var(--au-success); }
    .au-run-recap { margin: 0 8px 10px; padding: 10px 12px; border: 1px solid var(--au-border); border-radius: 8px; background: color-mix(in srgb, var(--po-text-primary) 3%, transparent); white-space: pre-wrap; font-size: 12.5px; line-height: 1.5; color: var(--po-text-primary); max-height: 260px; overflow: auto; }
    .au-run-recap-title { font-size: 11px; font-weight: 600; letter-spacing: .04em; text-transform: uppercase; color: var(--au-muted); margin-bottom: 6px; }
    .au-row-last { display: block; max-width: 100%; margin-top: 4px; padding: 0; border: 0; background: none; text-align: left; font: inherit; font-size: 12px; color: var(--au-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; cursor: pointer; }
    .au-row-last:hover { color: var(--po-text-primary); }
    .au-row-last strong { font-weight: 600; color: var(--po-text-primary); }
    .au-run-detail { flex: 1; min-width: 0; color: var(--au-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .au-run-when { flex: none; font-family: var(--au-mono); font-size: 0.66rem; color: var(--au-faint); }
    @media (prefers-reduced-motion: reduce) { .au-switch-thumb { transition: none; } }
  `],
})
export class AutomationsViewComponent {
  protected au = inject(AutomationsService);
  private floor = inject(FloorPlanService);
  private dashboard = inject(AgentsDashboardService);
  private host = inject<ElementRef<HTMLElement>>(ElementRef);
  private store = inject(Store);
  private hosts = inject(SessionHostsService);
  private machineState = inject(SidebarMachineStateService);
  private activeSessionId = toSignal(this.store.select(getActiveSessionId), { initialValue: null });
  private rawSessions = toSignal(this.store.select(getSessions), { initialValue: [] });

  /** Machine of each session, as in the sidebar: from the workspace path (ssh://, cmd://) or this computer. */
  private readonly machineOf = computed(() => new Map((this.rawSessions() ?? []).map((s) =>
    [s.id, machineKeyForPath(s.workspace?.path, this.machineState.commandOf(s.dbId || s.id))] as const)));

  /** This computer, the saved remote machines and those a session is already running on. */
  protected readonly machines = computed(() => {
    const list = [{ key: LOCAL_MACHINE, label: 'This computer' }];
    for (const h of this.hosts.remoteHosts()) list.push({ key: h.key, label: h.detail && h.detail !== h.name ? `${h.name} · ${h.detail}` : h.name });
    for (const key of new Set(this.machineOf().values())) {
      if (list.some((m) => m.key === key)) continue;
      const label = key === UNKNOWN_REMOTE_MACHINE ? 'Remote machine'
        : key.startsWith('cmd:') ? commandHost(key.slice('cmd:'.length)).name : key.slice('ssh:'.length);
      list.push({ key, label });
    }
    return list;
  });
  private machineKey(sessionId: string): string { return this.machineOf().get(sessionId) ?? LOCAL_MACHINE; }

  protected readonly weekdays = WEEKDAYS;
  protected readonly runLabel = RUN_LABEL;
  /** Run whose recap is open below the row. */
  protected readonly recapOpen = signal<string | null>(null);
  protected toggleRecap(id: string): void { this.recapOpen.set(this.recapOpen() === id ? null : id); }
  protected line(summary: string | undefined): string { return recapLine(summary); }
  /** The last finished run of this automation, with its recap. */
  protected lastRecap(a: Automation): AutomationRun | undefined {
    return this.au.runs().find((r) => r.automationId === a.id && r.status === 'done' && !!r.summary);
  }
  protected readonly providers = SPAWN_PROVIDERS
    .filter((p) => p.value !== 'generic-shell')
    .map((p) => ({ value: p.value as string, label: PROVIDER_LABELS[p.value] ?? p.value }));

  protected readonly draft = signal<Draft | null>(null);
  /** The open form comes from an agent (MCP): Create and Cancel answer it. */
  private readonly fromAgent = effect(() => {
    const p = this.au.proposal();
    if (!p) return;
    untracked(() => {
      this.error.set('');
      this.draft.set({ id: '', name: p.name, prompt: p.prompt, machine: this.machineKey(p.sessionId), sessionId: p.sessionId, provider: '',
        kind: p.schedule.kind, time: p.schedule.time || '09:00', weekday: p.schedule.weekday ?? 0, minutes: p.schedule.minutes || 60, enabled: true });
    });
  });
  protected readonly error = signal('');
  protected readonly saving = signal(false);
  protected readonly confirmDelete = signal<string | null>(null);

  protected readonly sessions = computed(() => this.floor.snapshot().sessions);
  protected readonly pickerOpen = signal(false);
  protected readonly pickQuery = signal('');
  protected readonly pickIndex = signal(0);
  private readonly collapsed = signal<ReadonlySet<string>>(new Set());
  private readonly pickSearch = viewChild<ElementRef<HTMLInputElement>>('pickSearch');

  /** Tree as in the sidebar: folders › workspaces › sessions, then whatever sits outside folders. With a search only the branches with matching sessions remain, all expanded. */
  protected readonly pickRows = computed<PickRow[]>(() => {
    const all = this.floor.snapshot();
    const machine = this.draft()?.machine ?? LOCAL_MACHINE;
    const snap = { ...all, sessions: all.sessions.filter((s) => this.machineKey(s.id) === machine) };
    const q = this.pickQuery().trim().toLowerCase();
    const collapsed = this.collapsed();
    const has = (...names: string[]) => !q || names.some((n) => n.toLowerCase().includes(q));
    const wsIds = new Set(snap.workspaces.map((w) => w.id));
    const folderIds = new Set(snap.folders.map((f) => f.id));
    const rows: PickRow[] = [];
    const sessionRow = (s: SnapshotSession, depth: number): PickRow =>
      ({ key: 's:' + s.id, kind: 'session', depth, name: s.name, id: s.id, status: s.status, standby: s.standby || s.status === 'standby' });
    const addWorkspace = (w: SnapshotWorkspace, depth: number, folder: string): number => {
      const list = snap.sessions.filter((s) => s.workspaceId === w.id && has(s.name, w.name, folder));
      if (!list.length) return 0;
      const key = 'w:' + w.id;
      const shut = !q && collapsed.has(key);
      rows.push({ key, kind: 'workspace', depth, name: w.name || 'Workspace', count: list.length, collapsed: shut });
      if (!shut) rows.push(...list.map((s) => sessionRow(s, depth + 1)));
      return list.length;
    };
    for (const f of snap.folders) {
      const key = 'f:' + f.id;
      const shut = !q && collapsed.has(key);
      const at = rows.length;
      const head: PickRow = { key, kind: 'folder', depth: 0, name: f.name || 'Folder', count: 0, collapsed: shut, color: f.color };
      rows.push(head);
      let count = 0;
      for (const w of snap.workspaces.filter((x) => x.folderId === f.id)) count += addWorkspace(w, 1, f.name);
      const loose = snap.sessions.filter((s) => s.folderId === f.id && !(s.workspaceId && wsIds.has(s.workspaceId)) && has(s.name, f.name));
      rows.push(...loose.map((s) => sessionRow(s, 1)));
      head.count = count + loose.length;
      if (!head.count) rows.length = at;
      else if (shut) rows.length = at + 1;
    }
    for (const w of snap.workspaces.filter((x) => !x.folderId || !folderIds.has(x.folderId))) addWorkspace(w, 0, '');
    rows.push(...snap.sessions
      .filter((s) => !(s.workspaceId && wsIds.has(s.workspaceId)) && !(s.folderId && folderIds.has(s.folderId)) && has(s.name))
      .map((s) => sessionRow(s, 0)));
    return rows;
  });
  private readonly pickSessions = computed(() => this.pickRows().filter((r) => r.kind === 'session'));
  /** Session under the keyboard cursor. */
  protected readonly cursorId = computed(() => {
    const list = this.pickSessions();
    return list[Math.min(this.pickIndex(), list.length - 1)]?.id ?? '';
  });
  protected readonly recentRuns = computed(() => this.au.runs().slice(0, 30));
  protected readonly subtitle = computed(() => {
    const all = this.au.automations();
    const on = all.filter((a) => a.enabled).length;
    if (!all.length) return 'prompts that start on a schedule';
    return `${on} active · ${all.length - on} paused`;
  });

  @HostListener('document:keydown.escape', ['$event'])
  onEscape(event: Event): void {
    if (this.au.mode() !== 'full') return;
    event.preventDefault();
    if (this.pickerOpen()) this.pickerOpen.set(false);
    else if (this.confirmDelete()) this.confirmDelete.set(null);
    else if (this.draft()) this.cancel();
    else this.au.close();
  }

  protected describe(a: Automation): string { return describeSchedule(a.schedule); }

  /** "Workspace › Session" with the current names; if the session is no longer open the saved name stays. */
  protected sessionLabel(a: Automation): string {
    const snap = this.floor.snapshot();
    const session = snap.sessions.find((s) => s.id === a.sessionId);
    if (!session) return a.sessionName || 'Session';
    const ws = snap.workspaces.find((w) => w.id === session.workspaceId);
    return ws && ws.name !== session.name ? `${ws.name} › ${session.name}` : session.name;
  }

  protected providerLabel(a: Automation): string {
    return a.provider ? (PROVIDER_LABELS[a.provider] ?? a.provider) : 'Session agent';
  }

  /** Why the next due run would be skipped, or null. */
  protected blocked(a: Automation): string | null {
    return skipReason(this.sessions().find((s) => s.id === a.sessionId));
  }

  /** Session of the agent launched by this run, if it is still open. */
  private runSession(r: AutomationRun): string | null {
    if (r.status !== 'started' || !r.agentId) return null;
    const session = this.sessions().find((s) => s.agents.some((a) => a.id === r.agentId));
    return session?.id ?? null;
  }

  protected canOpen(r: AutomationRun): boolean { return !!this.runSession(r); }

  /** Goes to the agent's terminal: same path as "Go to terminal" in the Agents Dashboard. */
  protected openRun(r: AutomationRun): void {
    const sessionId = this.runSession(r);
    if (!sessionId || !r.agentId) return;
    this.au.close();
    this.dashboard.pendingGoto.set({ sessionId, paneId: `sa:${r.agentId}` });
  }

  protected when(ms: number | null | undefined): string {
    if (!ms) return '—';
    return new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(ms));
  }

  protected startNew(): void {
    this.error.set('');
    const sessionId = this.defaultSessionId();
    this.draft.set({ id: '', name: '', prompt: '', machine: sessionId ? this.machineKey(sessionId) : LOCAL_MACHINE, sessionId, provider: '', kind: 'daily', time: '09:00', weekday: 0, minutes: 60, enabled: true });
  }

  /** The session the user is in; if it is not among the open ones, the first awake one. */
  private defaultSessionId(): string {
    const all = this.sessions();
    const active = this.activeSessionId();
    return (all.find((s) => s.id === active) ?? all.find((s) => !skipReason(s)) ?? all[0])?.id ?? '';
  }

  protected edit(a: Automation): void {
    this.error.set('');
    this.draft.set({
      id: a.id, name: a.name, prompt: a.prompt, machine: this.machineKey(a.sessionId), sessionId: a.sessionId, provider: a.provider ?? '',
      kind: a.schedule.kind, time: a.schedule.time || '09:00', weekday: a.schedule.weekday ?? 0, minutes: a.schedule.minutes || 60, enabled: a.enabled,
    });
  }

  protected cancel(): void {
    this.au.resolveProposal({ created: false, canceled: true, reason: 'The user canceled: nothing was scheduled.' });
    this.draft.set(null); this.error.set(''); this.pickerOpen.set(false);
  }

  /** "Folder / Workspace › Session" of the chosen session. */
  protected pickedLabel(sessionId: string): string {
    const snap = this.floor.snapshot();
    const session = snap.sessions.find((s) => s.id === sessionId);
    if (!session) return 'Choose a session';
    const ws = snap.workspaces.find((w) => w.id === session.workspaceId);
    const folder = snap.folders.find((f) => f.id === (ws?.folderId ?? session.folderId));
    const trail = [folder?.name, ws && ws.name !== session.name ? ws.name : ''].filter(Boolean).join(' / ');
    return trail ? `${trail} › ${session.name}` : session.name;
  }

  /** Machine change: the chosen session stays only if it runs there, otherwise it switches to the first awake one on that machine. */
  protected setMachine(d: Draft, machine: string): void {
    const keep = d.sessionId && this.machineKey(d.sessionId) === machine;
    const there = this.sessions().filter((s) => this.machineKey(s.id) === machine);
    this.draft.set({ ...d, machine, sessionId: keep ? d.sessionId : (there.find((s) => !skipReason(s)) ?? there[0])?.id ?? '' });
    this.pickerOpen.set(false);
  }

  protected togglePicker(): void {
    if (this.pickerOpen()) { this.pickerOpen.set(false); return; }
    this.pickQuery.set('');
    const current = this.draft()?.sessionId;
    this.pickIndex.set(Math.max(0, this.pickSessions().findIndex((r) => r.id === current)));
    this.pickerOpen.set(true);
    setTimeout(() => { this.pickSearch()?.nativeElement.focus(); this.revealCursor(); });
  }

  protected toggleGroup(key: string): void {
    const next = new Set(this.collapsed());
    if (next.has(key)) next.delete(key); else next.add(key);
    this.collapsed.set(next);
  }

  protected pick(d: Draft, sessionId: string | undefined): void {
    if (!sessionId) return;
    this.draft.set({ ...d, sessionId });
    this.pickerOpen.set(false);
  }

  /** Arrows to move through the sessions, Enter to choose: Enter must not submit the form. */
  protected onPickKey(event: KeyboardEvent, d: Draft): void {
    const last = this.pickSessions().length - 1;
    if (event.key === 'ArrowDown') { event.preventDefault(); this.pickIndex.set(Math.min(last, this.pickIndex() + 1)); this.revealCursor(); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); this.pickIndex.set(Math.max(0, this.pickIndex() - 1)); this.revealCursor(); }
    else if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); this.pick(d, this.cursorId()); }
  }

  private revealCursor(): void {
    setTimeout(() => this.host.nativeElement.querySelector('.au-pick-row.cursor')?.scrollIntoView({ block: 'nearest' }));
  }

  protected async submit(): Promise<void> {
    const d = this.draft();
    if (!d || this.saving()) return;
    if (!d.name.trim() || !d.prompt.trim() || !d.sessionId) { this.error.set('Name, prompt and session are required.'); return; }
    const minutes = Math.round(Number(d.minutes) || 0);
    if (d.kind === 'interval' && minutes < 5) { this.error.set('The interval must be at least 5 minutes.'); return; }
    const session = this.sessions().find((s) => s.id === d.sessionId);
    this.saving.set(true);
    try {
      await this.au.save({
        id: d.id, name: d.name, prompt: d.prompt, sessionId: d.sessionId, sessionName: session?.name ?? '',
        provider: d.provider || null, enabled: d.enabled,
        schedule: { kind: d.kind, time: d.time, weekday: Number(d.weekday) || 0, minutes },
      });
      if (!d.id) {
        const made = this.au.automations().find((a) => a.name === d.name.trim() && a.sessionId === d.sessionId) ?? this.au.automations().find((a) => a.name === d.name.trim());
        this.au.resolveProposal({ created: true, id: made?.id ?? null, name: d.name.trim(), session: session?.name ?? '', schedule: made ? describeSchedule(made.schedule) : d.kind,
          nextRunAt: made?.nextRunAt ? new Date(made.nextRunAt).toISOString() : null, note: 'It runs only while PromptOps is open and the session is awake.' });
      }
      this.draft.set(null);
      this.error.set('');
    } catch (err: any) {
      this.error.set(String(err?.message || err || 'Could not save the automation.'));
    } finally {
      this.saving.set(false);
    }
  }

  protected async toggle(a: Automation): Promise<void> {
    try { await this.au.setEnabled(a, !a.enabled); } catch { /* the state stays as it was */ }
  }

  protected async remove(a: Automation): Promise<void> {
    this.confirmDelete.set(null);
    try { await this.au.remove(a.id); } catch { /* it stays in the list */ }
  }
}
