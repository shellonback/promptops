import { NgTemplateOutlet } from '@angular/common';
import { Component, ElementRef, HostListener, computed, effect, inject, signal, viewChild } from '@angular/core';
import { AwayAgent, STATUS_LABEL, STATUS_ORDER, AgentsDashboardService } from './agents-dashboard.service';
import { PROVIDER_LOGO } from '../provider-logos';
import { AgentReplyModalComponent } from './agent-reply-modal.component';
import { PROVIDER_LABELS } from '../services/provider-limit.service';

/**
 * Built-in "Agents Dashboard" plugin in the sessions view: it takes the place of the agents.
 * All the active agents, grouped by workspace or in a pipeline by status, with "Go to terminal".
 * Keyboard: / searches, ↑↓ moves, Enter opens the terminal, Esc clears the search or closes.
 */
@Component({
  selector: 'app-agents-dashboard-view',
  standalone: true,
  imports: [NgTemplateOutlet, AgentReplyModalComponent],
  template: `
    <div class="wa">
      <header class="wa-head">
        <div class="wa-title">
          <i class="ti ti-brain" aria-hidden="true"></i>
          <div class="wa-title-text">
            <div class="wa-title-row"><h2>Agents Dashboard</h2><span class="wa-new">New</span></div>
            <p>{{ subtitle() }}</p>
          </div>
        </div>
        <div class="wa-actions">
          <div class="wa-seg" role="tablist" aria-label="View">
            <button type="button" role="tab" [class.on]="wa.view() === 'list'" [attr.aria-selected]="wa.view() === 'list'" (click)="wa.setView('list')"><i class="ti ti-folders" aria-hidden="true"></i> Workspaces</button>
            <button type="button" role="tab" [class.on]="wa.view() === 'pipeline'" [attr.aria-selected]="wa.view() === 'pipeline'" (click)="wa.setView('pipeline')"><i class="ti ti-layout-kanban" aria-hidden="true"></i> Pipeline</button>
          </div>
          <button type="button" class="wa-icon" (click)="wa.close()" title="Close (Esc)" aria-label="Close"><i class="ti ti-x" aria-hidden="true"></i></button>
        </div>
      </header>

      <div class="wa-toolbar">
        <label class="wa-search">
          <i class="ti ti-search" aria-hidden="true"></i>
          <input #search type="search" placeholder="Search agents, sessions, workspaces" aria-label="Search agents"
                 [value]="wa.query()" (input)="wa.query.set($any($event.target).value)" (keydown)="onSearchKey($event)">
          @if (!wa.query()) { <kbd>/</kbd> }
        </label>
        <button type="button" class="wa-switch" role="switch" [attr.aria-checked]="wa.activeOnly()" (click)="wa.setActiveOnly(!wa.activeOnly())"
                title="Hides agents that finished their turn and you already saw. Working, waiting, errors and just finished stay.">
          <span class="wa-switch-track" aria-hidden="true"><span class="wa-switch-thumb"></span></span>
          In progress only
          @if (wa.activeOnly() && wa.counts().quiet) { <small>{{ wa.counts().quiet }} hidden</small> }
        </button>
        <div class="wa-filters" role="group" aria-label="Filter by status">
          <button type="button" class="wa-filter" [class.on]="wa.filter() === 'all'" (click)="wa.setFilter('all')">All <b>{{ wa.counts().all }}</b></button>
          @for (s of statuses; track s) {
            <button type="button" class="wa-filter" [class.on]="wa.filter() === s" [disabled]="!wa.counts()[s] && wa.filter() !== s" (click)="wa.setFilter(s)">
              <span class="wa-dot" [class]="'wa-dot d-' + s" aria-hidden="true"></span>{{ label[s] }} <b>{{ wa.counts()[s] }}</b>
            </button>
          }
          @if (wa.counts().fresh || wa.filter() === 'fresh') {
            <button type="button" class="wa-filter" [class.on]="wa.filter() === 'fresh'" (click)="wa.setFilter('fresh')"><i class="ti ti-sparkles" aria-hidden="true"></i> Changed <b>{{ wa.counts().fresh }}</b></button>
          }
        </div>
        @if (wa.view() === 'list' && wa.groups().length > 1 && !wa.query()) {
          <button type="button" class="wa-link" (click)="wa.setAllOpen(allCollapsed())" title="Opens or closes folders and workspaces in the session sidebar too">{{ allCollapsed() ? 'Expand all' : 'Collapse all' }}</button>
        }
      </div>

      <div class="wa-body" #body>
        @if (!wa.agents().length) {
          <div class="wa-empty">
            <i class="ti ti-moon-stars" aria-hidden="true"></i>
            <strong>No active agents</strong>
            <p>Sessions in standby or stopped are not listed. Start or wake a session and it shows up here.</p>
          </div>
        } @else if (!wa.visible().length) {
          <div class="wa-empty">
            <i class="ti ti-filter-off" aria-hidden="true"></i>
            @if (wa.activeOnly() && !wa.query() && wa.filter() === 'all') {
              <strong>Nothing in progress</strong>
              <p>{{ wa.counts().quiet }} {{ wa.counts().quiet === 1 ? 'agent finished its turn' : 'agents finished their turn' }} and you already saw it.</p>
              <button type="button" class="wa-link" (click)="wa.setActiveOnly(false)">Show all agents</button>
            } @else {
              <strong>Nothing matches</strong>
              <button type="button" class="wa-link" (click)="reset()">Clear search and filters</button>
            }
          </div>
        } @else if (wa.view() === 'list') {
          @for (sec of wa.sections(); track sec.key) {
            <section class="wa-section">
              @if (wa.sections().length > 1 || sec.folderId) {
                @if (sec.folderId) {
                  <button type="button" class="wa-section-head" (click)="wa.toggleSection(sec)" [attr.aria-expanded]="sec.open">
                    <i class="ti wa-chev" [class.ti-chevron-down]="sec.open" [class.ti-chevron-right]="!sec.open" aria-hidden="true"></i>
                    <i class="ti wa-folder-ic" [class.ti-folder-open]="sec.open" [class.ti-folder]="!sec.open" [style.color]="sec.color || null" aria-hidden="true"></i>
                    <span class="wa-section-title">{{ sec.title }}</span>
                    <ng-container *ngTemplateOutlet="countsTpl; context: { $implicit: sec.counts }" />
                  </button>
                } @else {
                  <div class="wa-section-head static"><i class="ti wa-folder-ic ti-folders" aria-hidden="true"></i><span class="wa-section-title">{{ sec.title }}</span>
                    <ng-container *ngTemplateOutlet="countsTpl; context: { $implicit: sec.counts }" /></div>
                }
              }
              @if (sec.open) {
                <div class="wa-section-body" [class.flat]="!sec.folderId && wa.sections().length === 1">
                  @for (g of sec.groups; track g.key) {
                    <div class="wa-group">
                      @if (g.workspaceId) {
                        <button type="button" class="wa-group-head" (click)="wa.toggleGroup(g)" [attr.aria-expanded]="g.open">
                          <i class="ti wa-chev" [class.ti-chevron-down]="g.open" [class.ti-chevron-right]="!g.open" aria-hidden="true"></i>
                          <i class="ti ti-box wa-ws-ic" aria-hidden="true"></i>
                          <span class="wa-group-title">{{ g.title }}</span>
                          <ng-container *ngTemplateOutlet="countsTpl; context: { $implicit: g.counts }" />
                        </button>
                      } @else {
                        <div class="wa-group-head static"><i class="ti ti-terminal-2 wa-ws-ic" aria-hidden="true"></i><span class="wa-group-title">{{ g.title }}</span>
                          <small class="wa-group-folder">no workspace</small>
                          <ng-container *ngTemplateOutlet="countsTpl; context: { $implicit: g.counts }" /></div>
                      }
                      @if (g.open) {
                        <ul class="wa-rows">
                          @for (a of g.agents; track a.key) {
                            <li class="wa-row" [class.sel]="selected() === a.key" [attr.data-key]="a.key"
                                (click)="pick(a.key)" (dblclick)="wa.openReply(a)">
                              <span class="wa-status" [class]="'wa-status s-' + a.status"><span class="wa-dot" [class]="'wa-dot d-' + a.status"></span>{{ label[a.status] }}</span>
                              <span class="wa-logo-wrap">@if (logo(a); as src) { <img [src]="src" alt="" width="16" height="16"> }</span>
                              <span class="wa-who">
                                <strong>{{ a.isMain ? 'Main' : a.name }}@if (a.fresh) { <span class="wa-fresh-tag">changed</span> }</strong>
                                <small>@if (a.session !== g.title) { {{ a.session }} · }{{ providerName(a) }}</small>
                              </span>
                              <span class="wa-since">{{ a.since ? ago(a.since) : '' }}</span>
                              @if (a.bell) {
                                <button type="button" class="wa-bell" [class.dormant]="a.bell === 'dormant'" [attr.data-s]="a.status" [title]="bellTitle(a)" [attr.aria-label]="bellTitle(a)"
                                        (click)="$event.stopPropagation(); wa.openReply(a)"><i class="ti" [class.ti-bell-ringing]="a.bell === 'ring'" [class.ti-bell-z]="a.bell === 'dormant'" aria-hidden="true"></i></button>
                              } @else { <span class="wa-bell-slot" aria-hidden="true"></span> }
                              <button type="button" class="wa-go primary" title="Reply here, without leaving the dashboard (Enter)" (click)="$event.stopPropagation(); wa.openReply(a)">
                                <i class="ti ti-message-reply" aria-hidden="true"></i><span>Reply</span>
                              </button>
                              <button type="button" class="wa-go" title="Go to terminal" aria-label="Go to terminal" (click)="$event.stopPropagation(); wa.goTo(a)">
                                <i class="ti ti-terminal-2" aria-hidden="true"></i><span>Go to terminal</span>
                              </button>
                            </li>
                          }
                        </ul>
                      }
                    </div>
                  }
                </div>
              }
            </section>
          }
          <ng-template #countsTpl let-c>
            <span class="wa-group-counts">
              @for (st of statuses; track st) {
                @if (c[st]) { <span class="wa-count" [title]="c[st] + ' ' + label[st]"><span class="wa-dot" [class]="'wa-dot d-' + st"></span>{{ c[st] }}</span> }
              }
            </span>
          </ng-template>
        } @else {
          <div class="wa-board">
            @for (c of wa.columns(); track c.status) {
              <section class="wa-col">
                <header [title]="c.hint"><span class="wa-dot" [class]="'wa-dot d-' + c.status"></span><span>{{ c.title }}</span><small>{{ c.agents.length }}</small></header>
                <div class="wa-col-body">
                  @for (a of c.agents; track a.key) {
                    <article class="wa-card" [attr.data-s]="a.status" [class.sel]="selected() === a.key" [attr.data-key]="a.key"
                             (click)="pick(a.key)" (dblclick)="wa.openReply(a)">
                      <div class="wa-card-top">
                        @if (logo(a); as src) { <img [src]="src" alt="" width="16" height="16"> }
                        <strong>{{ a.isMain ? a.session : a.name }}</strong>
                        @if (a.fresh) { <span class="wa-fresh-tag">changed</span> }
                      </div>
                      <small class="wa-card-ws">
                        <span class="wa-folder-dot" [style.background]="a.folderColor || null" aria-hidden="true"></span>{{ a.workspace }}@if (!a.isMain) { · {{ a.session }} }
                      </small>
                      <div class="wa-card-foot">
                        <span class="wa-since">{{ a.since ? ago(a.since) : providerName(a) }}</span>
                        <span class="wa-card-actions">
                          @if (a.bell) {
                            <button type="button" class="wa-bell" [class.dormant]="a.bell === 'dormant'" [attr.data-s]="a.status" [title]="bellTitle(a)" [attr.aria-label]="bellTitle(a)"
                                    (click)="$event.stopPropagation(); wa.openReply(a)"><i class="ti" [class.ti-bell-ringing]="a.bell === 'ring'" [class.ti-bell-z]="a.bell === 'dormant'" aria-hidden="true"></i></button>
                          }
                          <button type="button" class="wa-go primary" title="Reply here, without leaving the dashboard (Enter)" aria-label="Reply" (click)="$event.stopPropagation(); wa.openReply(a)"><i class="ti ti-message-reply" aria-hidden="true"></i></button>
                          <button type="button" class="wa-go" title="Go to terminal" aria-label="Go to terminal" (click)="$event.stopPropagation(); wa.goTo(a)"><i class="ti ti-terminal-2" aria-hidden="true"></i></button>
                        </span>
                      </div>
                    </article>
                  } @empty {
                    <p class="wa-col-empty">Nobody here</p>
                  }
                </div>
              </section>
            }
          </div>
        }
      </div>

      <footer class="wa-foot">
        <span><kbd>↑</kbd><kbd>↓</kbd> move</span><span><kbd>⏎</kbd> reply</span><span><kbd>⇧</kbd><kbd>⏎</kbd> go to terminal</span><span><kbd>/</kbd> search</span><span><kbd>Esc</kbd> close</span>
        <span class="wa-foot-brand" title="Integrated plugin by PromptOps. Turn it off in Plugins."><i class="ti ti-puzzle" aria-hidden="true"></i> PromptOps</span>
      </footer>
    </div>
    <app-agent-reply-modal />
  `,
  styles: [`
    :host { display: flex; flex-direction: column; min-height: 0; min-width: 0; background: var(--po-bg-0, #0d1117);
      --wa-accent: var(--po-accent, #6366F1); --wa-warning: var(--po-warning, #d29922); --wa-error: var(--po-error, #f85149);
      --wa-success: var(--po-success, #3fb950); --wa-border: var(--po-border-subtle, rgba(128,128,128,.25));
      --wa-text: var(--po-text-primary, #e6edf3); --wa-muted: var(--po-text-secondary, #9da5b4); --wa-faint: var(--po-text-tertiary, rgba(157,165,180,.7));
      --wa-hover: color-mix(in srgb, var(--wa-text) 6%, transparent); --wa-raised: var(--po-bg-1, #161b22);
      --wa-mono: var(--po-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); }
    .wa { display: flex; flex-direction: column; height: 100%; min-height: 0; overflow: hidden; font-size: 0.75rem; color: var(--wa-text); }

    /* title bar, like the Brief bar */
    .wa-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; height: 34px; padding: 0 10px; flex-shrink: 0;
      background: var(--wa-raised); border-bottom: 1px solid var(--wa-border); }
    .wa-title { display: flex; align-items: center; gap: 8px; min-width: 0; }
    .wa-title > .ti { font-size: 15px; color: var(--wa-accent); }
    .wa-title-text { min-width: 0; display: flex; align-items: baseline; gap: 10px; }
    .wa-title-row { display: flex; align-items: center; gap: 6px; }
    .wa-title h2 { margin: 0; font-size: 0.72rem; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; white-space: nowrap; }
    .wa-title p { margin: 0; font-family: var(--wa-mono); font-size: 0.68rem; color: var(--wa-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .wa-new { font-family: var(--wa-mono); font-size: 0.6rem; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; padding: 0 5px; border-radius: 2px;
      color: var(--wa-accent); border: 1px solid var(--wa-accent); line-height: 14px; }
    .wa-actions { display: flex; align-items: center; gap: 4px; }
    .wa-seg { display: inline-flex; gap: 0; border: 1px solid var(--wa-border); border-radius: 3px; overflow: hidden; }
    .wa-seg button { border: 0; background: transparent; color: var(--wa-muted); font: inherit; height: 22px; padding: 0 9px;
      display: inline-flex; align-items: center; gap: 5px; cursor: pointer; }
    .wa-seg button + button { border-left: 1px solid var(--wa-border); }
    .wa-seg button.on { background: color-mix(in srgb, var(--wa-accent) 22%, transparent); color: var(--wa-text); }
    .wa-icon { width: 22px; height: 22px; border-radius: 3px; border: 0; background: transparent; color: var(--wa-muted);
      display: inline-grid; place-items: center; cursor: pointer; }
    .wa-icon:hover, .wa-seg button:not(.on):hover { background: color-mix(in srgb, var(--wa-text) 12%, transparent); color: var(--wa-text); }

    .wa-toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-height: 32px; padding: 4px 10px; border-bottom: 1px solid var(--wa-border); }
    .wa-search { flex: 1 1 220px; max-width: 340px; display: flex; align-items: center; gap: 6px; height: 22px; padding: 0 6px; border-radius: 3px; margin: 0;
      border: 1px solid var(--wa-border); background: var(--wa-raised); color: var(--wa-muted); }
    .wa-search:focus-within { border-color: var(--wa-accent); }
    .wa-search .ti { font-size: 13px; }
    .wa-search input { flex: 1; min-width: 0; border: 0; outline: 0; background: transparent; color: var(--wa-text); font: inherit; }
    .wa-switch { display: inline-flex; align-items: center; gap: 6px; border: 0; background: transparent; color: var(--wa-text);
      font: inherit; height: 22px; padding: 0 4px; cursor: pointer; white-space: nowrap; border-radius: 3px; }
    .wa-switch:hover { background: var(--wa-hover); }
    .wa-switch small { font-family: var(--wa-mono); color: var(--wa-faint); font-size: 0.66rem; }
    .wa-switch-track { width: 24px; height: 13px; border-radius: 2px; background: color-mix(in srgb, var(--wa-text) 18%, transparent); position: relative; flex: none; }
    .wa-switch-thumb { position: absolute; top: 2px; left: 2px; width: 9px; height: 9px; border-radius: 1px; background: var(--wa-muted); transition: left .12s; }
    .wa-switch[aria-checked="true"] .wa-switch-track { background: color-mix(in srgb, var(--wa-accent) 45%, transparent); }
    .wa-switch[aria-checked="true"] .wa-switch-thumb { left: 13px; background: #fff; }
    .wa-filters { display: flex; flex-wrap: wrap; gap: 4px; }
    .wa-filter { display: inline-flex; align-items: center; gap: 5px; font: inherit; height: 22px; padding: 0 8px; border-radius: 3px; cursor: pointer;
      border: 1px solid var(--wa-border); background: transparent; color: var(--wa-muted); }
    .wa-filter b { font-family: var(--wa-mono); font-weight: 600; color: var(--wa-text); font-variant-numeric: tabular-nums; }
    .wa-filter:hover:not(:disabled) { background: var(--wa-hover); }
    .wa-filter.on { border-color: var(--wa-accent); color: var(--wa-text); background: color-mix(in srgb, var(--wa-accent) 16%, transparent); }
    .wa-filter:disabled { opacity: .4; cursor: default; }
    .wa-link { border: 0; background: transparent; color: var(--wa-accent); font: inherit; cursor: pointer; padding: 2px; margin-left: auto; }
    .wa-link:hover { text-decoration: underline; }

    .wa-dot { width: 6px; height: 6px; border-radius: 1px; flex: none; display: inline-block; }
    .d-waiting { background: var(--wa-warning); } .d-error { background: var(--wa-error); }
    .d-idle { background: var(--wa-accent); } .d-working { background: var(--wa-success); animation: wa-pulse 1.6s var(--po-blink-easing, steps(4)) infinite; }
    @keyframes wa-pulse { 50% { opacity: .35; } }

    .wa-body { flex: 1; min-height: 0; overflow: auto; padding: 4px 0 8px; }
    .wa-empty { height: 100%; min-height: 220px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px; text-align: center; color: var(--wa-muted); }
    .wa-empty .ti { font-size: 26px; color: var(--wa-faint); }
    .wa-empty strong { color: var(--wa-text); font-size: 0.8rem; }
    .wa-empty p { margin: 0; max-width: 46ch; }
    .wa-empty .wa-link { margin: 0; }

    /* folders → workspaces → agents tree, like the Brief tree */
    .wa-section + .wa-section { margin-top: 4px; }
    .wa-section-head { width: 100%; display: flex; align-items: center; gap: 6px; height: 24px; padding: 0 10px; border: 0; color: var(--wa-muted);
      cursor: pointer; text-align: left; background: transparent; font: inherit; font-size: 0.68rem; font-weight: 600; letter-spacing: .04em; text-transform: uppercase; }
    .wa-section-head.static { cursor: default; }
    .wa-section-head:not(.static):hover { background: var(--wa-hover); }
    .wa-section-title { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
    .wa-folder-ic { font-size: 13px; color: var(--wa-faint); }
    .wa-section-head .wa-group-counts { text-transform: none; letter-spacing: 0; font-weight: 500; }
    .wa-section-body { padding-left: 10px; display: flex; flex-direction: column; }
    .wa-section-body.flat { padding-left: 0; }
    .wa-ws-ic { font-size: 13px; color: var(--wa-faint); }
    .wa-group-head.static { cursor: default; }
    .wa-section-head.static, .wa-group-head.static { padding-left: 26px; }
    .wa-group-head { width: 100%; display: flex; align-items: center; gap: 6px; height: 24px; padding: 0 10px; border: 0;
      color: var(--wa-text); cursor: pointer; text-align: left; background: transparent; font: inherit; }
    .wa-group-head:not(.static):hover { background: var(--wa-hover); }
    .wa-chev { font-size: 12px; color: var(--wa-faint); }
    .wa-folder-dot { width: 7px; height: 7px; border-radius: 1px; flex: none; background: var(--wa-faint); display: inline-block; }
    .wa-group-title { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
    .wa-group-folder { font-family: var(--wa-mono); font-size: 0.66rem; color: var(--wa-faint); white-space: nowrap; }
    .wa-group-counts { margin-left: auto; display: flex; gap: 8px; flex: none; }
    .wa-count { display: inline-flex; align-items: center; gap: 4px; font-family: var(--wa-mono); font-size: 0.68rem; color: var(--wa-muted); font-variant-numeric: tabular-nums; }

    .wa-rows { list-style: none; margin: 0 0 0 16px; padding: 0; display: flex; flex-direction: column;
      border-left: 1px solid var(--wa-border); }
    .wa-row { display: grid; grid-template-columns: 92px 16px minmax(0, 1fr) auto 18px auto auto; align-items: center; gap: 8px; height: 30px; padding: 0 10px 0 8px;
      border-left: 2px solid transparent; margin-left: -1px; cursor: default; }
    .wa-row:hover { background: var(--wa-hover); }
    .wa-row.sel { border-left-color: var(--wa-accent); background: color-mix(in srgb, var(--wa-accent) 16%, transparent); }
    .wa-status { display: inline-flex; align-items: center; gap: 6px; font-family: var(--wa-mono); font-size: 0.64rem; font-weight: 600;
      letter-spacing: .05em; text-transform: uppercase; white-space: nowrap; }
    .s-waiting { color: var(--wa-warning); } .s-error { color: var(--wa-error); } .s-idle { color: var(--wa-accent); } .s-working { color: var(--wa-success); }
    .wa-logo-wrap { width: 16px; display: inline-grid; place-items: center; }
    .wa-logo-wrap img, .wa-card-top img { border-radius: 3px; flex: none; width: 14px; height: 14px; }
    .wa-who { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
    .wa-who strong, .wa-card-top strong { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: 0 1 auto; min-width: 0; }
    .wa-who small { font-family: var(--wa-mono); font-size: 0.66rem; color: var(--wa-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
    .wa-fresh-tag { margin-left: 6px; font-family: var(--wa-mono); font-size: 0.6rem; font-weight: 700; letter-spacing: .05em; text-transform: uppercase; padding: 0 4px;
      border-radius: 2px; color: var(--wa-warning); border: 1px solid color-mix(in srgb, var(--wa-warning) 55%, transparent); line-height: 13px; vertical-align: 1px; }
    .wa-since { font-family: var(--wa-mono); font-size: 0.66rem; color: var(--wa-faint); white-space: nowrap; font-variant-numeric: tabular-nums; }
    .wa-go { display: inline-flex; align-items: center; gap: 5px; font: inherit; height: 22px; padding: 0 8px; border-radius: 2px; cursor: pointer; white-space: nowrap;
      border: 0; color: var(--wa-text); background: color-mix(in srgb, var(--wa-text) 10%, transparent); }
    .wa-go.primary { background: color-mix(in srgb, var(--wa-accent) 22%, transparent); }
    .wa-row:not(:hover):not(.sel) .wa-go:not(.primary) { background: transparent; color: var(--wa-muted); }
    .wa-row.sel .wa-go.primary, .wa-go.primary:hover { background: var(--wa-accent); color: var(--po-accent-on, #fff); }
    .wa-go:hover { filter: brightness(1.15); }
    .wa-card-actions { display: inline-flex; align-items: center; gap: 4px; }
    /* bell next to Reply: it rings until you reply, dormant if you open and close it */
    .wa-bell-slot { width: 18px; }
    .wa-bell { width: 18px; height: 22px; padding: 0; border: 0; background: transparent; cursor: pointer; display: inline-grid; place-items: center;
      font-size: 14px; color: var(--wa-warning); border-radius: 2px; }
    .wa-bell[data-s=error] { color: var(--wa-error); }
    .wa-bell[data-s=idle] { color: var(--wa-accent); }
    .wa-bell:not(.dormant) .ti { transform-origin: 50% 0; animation: wa-ring 2.4s ease-in-out infinite; }
    .wa-bell.dormant { color: var(--wa-faint); }
    .wa-bell:hover { background: var(--wa-hover); }
    @keyframes wa-ring { 0%, 70%, 100% { transform: rotate(0); } 76% { transform: rotate(14deg); } 82% { transform: rotate(-12deg); } 88% { transform: rotate(8deg); } 94% { transform: rotate(-4deg); } }
    @media (prefers-reduced-motion: reduce) { .wa-bell .ti { animation: none !important; } }

    .wa-board { display: grid; grid-template-columns: repeat(4, minmax(190px, 1fr)); gap: 8px; min-height: 100%; padding: 4px 10px; }
    .wa-col { display: flex; flex-direction: column; min-width: 0; border: 1px solid var(--wa-border); border-radius: 4px; background: var(--wa-raised); }
    .wa-col > header { display: flex; align-items: center; gap: 6px; height: 28px; padding: 0 10px; font-size: 0.68rem; font-weight: 600;
      letter-spacing: .04em; text-transform: uppercase; color: var(--wa-muted); border-bottom: 1px solid var(--wa-border); }
    .wa-col > header small { margin-left: auto; font-family: var(--wa-mono); color: var(--wa-faint); font-variant-numeric: tabular-nums; }
    .wa-col-body { display: flex; flex-direction: column; gap: 6px; padding: 6px; }
    .wa-card { display: flex; flex-direction: column; gap: 4px; padding: 7px 8px; border-radius: 3px; min-width: 0; border: 1px solid var(--wa-border);
      border-left: 2px solid var(--wa-border); background: var(--po-bg-0, #0d1117); }
    .wa-card[data-s=waiting] { border-left-color: var(--wa-warning); } .wa-card[data-s=error] { border-left-color: var(--wa-error); }
    .wa-card[data-s=idle] { border-left-color: var(--wa-accent); } .wa-card[data-s=working] { border-left-color: var(--wa-success); }
    .wa-card:hover { background: var(--wa-hover); }
    .wa-card.sel { border-color: var(--wa-accent); }
    .wa-card-top { display: flex; align-items: center; gap: 6px; min-width: 0; }
    .wa-card-top .wa-fresh-tag { margin-left: auto; }
    .wa-card-ws { display: flex; align-items: center; gap: 6px; font-family: var(--wa-mono); font-size: 0.66rem; color: var(--wa-muted); min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .wa-card-foot { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-top: 2px; }
    .wa-col-empty { margin: 0; font-family: var(--wa-mono); font-size: 0.66rem; color: var(--wa-faint); padding: 4px; }

    .wa-foot { display: flex; align-items: center; gap: 12px; height: 24px; padding: 0 10px; flex-shrink: 0; border-top: 1px solid var(--wa-border);
      background: var(--wa-raised); font-family: var(--wa-mono); font-size: 0.64rem; color: var(--wa-faint); overflow: hidden; white-space: nowrap; }
    .wa-foot-brand { margin-left: auto; display: inline-flex; align-items: center; gap: 4px; }
    kbd { font: 600 0.62rem var(--wa-mono); padding: 0 4px; border-radius: 2px; border: 1px solid var(--wa-border); color: var(--wa-muted); background: transparent; margin-right: 3px; box-shadow: none; }

    @media (max-width: 980px) {
      .wa-board { grid-template-columns: repeat(2, minmax(170px, 1fr)); }
      .wa-row { grid-template-columns: 84px minmax(0, 1fr) 18px auto auto; }
      .wa-row .wa-logo-wrap, .wa-row .wa-since, .wa-who small, .wa-title p { display: none; }
      .wa-go span { display: none; }
      .wa-foot span:not(.wa-foot-brand) { display: none; }
    }
  `],
})
export class AgentsDashboardViewComponent {
  readonly wa = inject(AgentsDashboardService);
  private host = inject<ElementRef<HTMLElement>>(ElementRef);
  readonly statuses = STATUS_ORDER;
  readonly label = STATUS_LABEL;
  readonly selected = signal<string | null>(null);
  /** A row was picked by the user (click or arrows). */
  private picked = false;
  private searchRef = viewChild<ElementRef<HTMLInputElement>>('search');
  private bodyRef = viewChild<ElementRef<HTMLElement>>('body');

  readonly allCollapsed = computed(() => {
    const g = this.wa.groups();
    return g.length > 0 && this.wa.sections().every((sec) => !sec.open || sec.groups.every((x) => !x.open || !x.workspaceId));
  });

  readonly subtitle = computed(() => {
    const c = this.wa.counts();
    const ws = new Set(this.wa.agents().map((a) => a.groupKey)).size;
    if (!c.all) return 'Nothing running right now';
    const parts = [`${c.all} active ${c.all === 1 ? 'agent' : 'agents'} in ${ws} ${ws === 1 ? 'workspace' : 'workspaces'}`];
    if (c.waiting) parts.push(`${c.waiting} ${c.waiting === 1 ? 'needs' : 'need'} you`);
    if (c.fresh) parts.push(`${c.fresh} changed since your last look`);
    return parts.join(' · ');
  });

  constructor() {
    // The selection stays valid: if the agent disappears or is filtered out, it moves to the first visible one.
    effect(() => {
      const order = this.wa.navOrder();
      const sel = this.selected();
      if (!order.length) { if (sel) this.selected.set(null); return; }
      // Until the user picks one, the selection follows the first (most urgent) row.
      if (!this.picked || !sel || !order.some((a) => a.key === sel)) this.selected.set(order[0].key);
    });
  }

  @HostListener('document:keydown', ['$event'])
  onKey(e: KeyboardEvent): void {
    // Reply modal open: it owns the keyboard.
    if (this.wa.replyKey()) return;
    const t = e.target as HTMLElement | null;
    const typing = !!t?.closest('input, textarea, select, [contenteditable="true"], .xterm');
    if (e.key === 'Escape' && !typing) { this.wa.close(); return; }
    if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
    // Only with the focus in the panel or nowhere: Enter on a button elsewhere belongs to that button.
    if (t && t !== document.body && !this.host.nativeElement.contains(t)) return;
    if (t?.closest('button') && e.key === 'Enter') return;
    if (e.key === '/') { e.preventDefault(); this.searchRef()?.nativeElement.focus(); return; }
    this.navigate(e);
  }

  onSearchKey(e: KeyboardEvent): void {
    if (e.key === 'Escape') {
      e.stopPropagation();
      if (this.wa.query()) this.wa.query.set('');
      else (e.target as HTMLInputElement).blur();
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter') this.navigate(e);
  }

  private navigate(e: KeyboardEvent): void {
    const order = this.wa.navOrder();
    if (!order.length) return;
    const i = Math.max(0, order.findIndex((a) => a.key === this.selected()));
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const next = order[Math.min(order.length - 1, Math.max(0, i + (e.key === 'ArrowDown' ? 1 : -1)))];
      this.pick(next.key);
      queueMicrotask(() => this.bodyRef()?.nativeElement.querySelector(`[data-key="${CSS.escape(next.key)}"]`)?.scrollIntoView({ block: 'nearest' }));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (e.shiftKey) this.wa.goTo(order[i]);
      else this.wa.openReply(order[i]);
    }
  }

  pick(key: string): void {
    this.picked = true;
    this.selected.set(key);
  }

  reset(): void {
    this.wa.query.set('');
    this.wa.filter.set('all');
  }

  bellTitle(a: AwayAgent): string {
    if (a.bell === 'dormant') return 'Dormant: you opened it and closed it without replying. Click to reply';
    return a.status === 'waiting' ? 'Waiting for you: open Reply' : a.status === 'error' ? 'Stopped with an error: open Reply' : 'Finished its turn: open Reply';
  }

  logo(a: AwayAgent): string | null {
    return PROVIDER_LOGO[a.provider] ?? null;
  }

  providerName(a: AwayAgent): string {
    return PROVIDER_LABELS[a.provider] ?? a.provider;
  }

  ago(ms: number): string {
    const m = Math.max(0, Math.round((Date.now() - ms) / 60_000));
    if (m < 1) return 'just now';
    if (m < 60) return `${m} min ago`;
    const h = Math.floor(m / 60);
    return h < 24 ? `${h} h ${m % 60} min ago` : `${Math.floor(h / 24)} d ago`;
  }
}
