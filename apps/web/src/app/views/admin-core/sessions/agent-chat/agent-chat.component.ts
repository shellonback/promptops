import {
  AfterViewInit,
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  CUSTOM_ELEMENTS_SCHEMA,
  ElementRef,
  Input,
  NgZone,
  OnDestroy,
  OnInit,
  Signal,
  TemplateRef,
  ViewChild,
  computed,
  effect,
  inject,
  linkedSignal,
  signal,
  untracked,
} from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { TooltipDirective } from '@/app/common/tooltip.directive';
import { MentionAutocompleteComponent } from '@/app/components/mention-autocomplete/mention-autocomplete.component';
import { CommandAutocompleteComponent } from '@/app/components/command-autocomplete/command-autocomplete.component';
import { VoiceAgentService } from '@/app/components/voice-agent/voice-agent.service';
import { SessionAssetsService } from '../services/session-assets.service';
import { AgentChatService } from '../services/agent-chat.service';
import { ChatTimeline, PermissionDecision, PermissionState } from './chat-timeline';
import { renderChatMarkdown } from './chat-markdown';

/** "42s" / "3m 07s" — elapsed time of a turn. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total}s`;
  return `${Math.floor(total / 60)}m ${String(total % 60).padStart(2, '0')}s`;
}

/**
 * One assistant message. It reads its own text signal, so a streaming token
 * re-renders this element only — never the list around it.
 */
@Component({
  selector: 'app-agent-chat-message',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [TranslateModule, TooltipDirective],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  template: `
    <div class="ac-md" [innerHTML]="html()" (click)="onClick($event)" (keydown)="onKey($event)"></div>
    <div class="ac-msg-actions">
      <button type="button" class="ac-msg-copy" [class.done]="copied()" (click)="copyMessage()"
              [appTooltip]="((copied() ? 'AGENT_CHAT.Copied' : 'AGENT_CHAT.Copy message') | translate)"
              [attr.aria-label]="'AGENT_CHAT.Copy message' | translate">
        <iconify-icon [icon]="copied() ? 'tabler:check' : 'tabler:copy'" width="13"></iconify-icon>
      </button>
    </div>
  `,
  styles: `
    :host { display: block; min-width: 0; }
    .ac-md {
      color: var(--po-text-primary);
      font-size: var(--po-text-base, 13px);
      line-height: var(--po-leading-body, 1.55);
      word-break: break-word;
      user-select: text;
      -webkit-user-select: text;
      cursor: auto;
    }
    /* Message action: visible on hover or when reached from the keyboard. */
    .ac-msg-actions { display: flex; height: 20px; margin-top: 2px; }
    .ac-msg-copy {
      display: inline-flex; align-items: center; justify-content: center;
      width: 22px; height: 20px;
      border: none; border-radius: var(--po-radius-sm, 4px);
      background: transparent;
      color: var(--po-text-tertiary);
      cursor: pointer;
      opacity: 0;
    }
    :host(:hover) .ac-msg-copy, .ac-msg-copy:focus-visible, .ac-msg-copy.done { opacity: 1; }
    .ac-msg-copy:hover { background: var(--po-bg-2); color: var(--po-text-primary); }
    .ac-msg-copy.done { color: var(--po-success, #3fb950); }
    .ac-msg-copy:focus-visible { outline: 2px solid var(--po-accent-text, #6366F1); outline-offset: 1px; }
    @media (hover: none) { .ac-msg-copy { opacity: 1; } }
    .ac-md ::ng-deep a {
      color: var(--po-accent-text, #6366F1);
      text-decoration: underline;
      text-decoration-color: color-mix(in srgb, var(--po-accent, #6366F1) 45%, transparent);
      text-underline-offset: 2px;
      cursor: pointer;
    }
    .ac-md ::ng-deep a:hover { text-decoration-color: currentColor; }
    .ac-md ::ng-deep a:focus-visible { outline: 2px solid var(--po-accent-text, #6366F1); outline-offset: 1px; border-radius: 2px; }
    .ac-md ::ng-deep blockquote {
      margin: 0 0 var(--po-space-2, 8px);
      padding: 2px var(--po-space-3, 12px);
      border-radius: var(--po-radius-sm, 4px);
      background: var(--po-bg-1);
      color: var(--po-text-secondary);
    }
    .ac-md ::ng-deep blockquote p { margin: 0; }
    .ac-md ::ng-deep hr { margin: var(--po-space-3, 12px) 0; border: none; border-top: 1px solid var(--po-border-subtle); }
    .ac-md ::ng-deep del { color: var(--po-text-tertiary); }
    .ac-md ::ng-deep p { margin: 0 0 var(--po-space-2, 8px); white-space: pre-wrap; }
    .ac-md ::ng-deep > :last-child { margin-bottom: 0; }
    .ac-md ::ng-deep h3, .ac-md ::ng-deep h4, .ac-md ::ng-deep h5, .ac-md ::ng-deep h6 {
      margin: var(--po-space-3, 12px) 0 var(--po-space-1, 4px);
      font-size: var(--po-text-base, 13px);
      font-weight: var(--po-weight-semibold, 600);
      color: var(--po-text-primary);
    }
    .ac-md ::ng-deep ul, .ac-md ::ng-deep ol { margin: 0 0 var(--po-space-2, 8px); padding-left: 1.25rem; }
    .ac-md ::ng-deep li { margin: 2px 0; }
    .ac-md ::ng-deep code {
      padding: 1px 4px;
      border-radius: var(--po-radius-sm, 4px);
      background: var(--po-bg-2);
      font-family: var(--po-font-mono);
      font-size: 0.92em;
    }
    .ac-md ::ng-deep pre {
      margin: 0 0 var(--po-space-2, 8px);
      border-radius: var(--po-radius-md, 6px);
      border: 1px solid var(--po-border-subtle);
      background: var(--po-bg-1);
      overflow: hidden;
    }
    .ac-md ::ng-deep pre code {
      display: block;
      padding: var(--po-space-2, 8px) var(--po-space-3, 12px);
      background: none;
      font-size: var(--po-text-sm, 12px);
      white-space: pre;
      overflow-x: auto;
    }
    /* Block header: language on the left, copy on the right. */
    .ac-md ::ng-deep .md-pre-head {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      padding: 2px 4px 2px var(--po-space-3, 12px);
      border-bottom: 1px solid var(--po-border-subtle);
      background: var(--po-bg-2);
      font-family: var(--po-font-sans, inherit);
      user-select: none; -webkit-user-select: none;
    }
    .ac-md ::ng-deep .md-lang {
      color: var(--po-text-tertiary);
      font-family: var(--po-font-mono);
      font-size: var(--po-text-xs, 11px);
    }
    .ac-md ::ng-deep .md-copy {
      padding: 2px 8px;
      border-radius: var(--po-radius-sm, 4px);
      color: var(--po-text-secondary);
      font-size: var(--po-text-xs, 11px);
      font-weight: var(--po-weight-medium, 500);
      cursor: pointer;
    }
    .ac-md ::ng-deep .md-copy:hover { background: var(--po-bg-1); color: var(--po-text-primary); }
    .ac-md ::ng-deep .md-copy:focus-visible { outline: 2px solid var(--po-accent-text, #6366F1); outline-offset: -1px; }
    .ac-md ::ng-deep .md-copy.done { color: var(--po-success, #3fb950); }
    .ac-md ::ng-deep .md-table { margin: 0 0 var(--po-space-2, 8px); overflow-x: auto; }
    .ac-md ::ng-deep table { border-collapse: collapse; font-size: var(--po-text-sm, 12px); }
    .ac-md ::ng-deep th, .ac-md ::ng-deep td {
      padding: 3px var(--po-space-3, 12px);
      border: 1px solid var(--po-border-subtle);
      text-align: left;
      vertical-align: top;
    }
    .ac-md ::ng-deep th { background: var(--po-bg-1); font-weight: var(--po-weight-semibold, 600); }
  `,
})
export class AgentChatMessageComponent {
  @Input({ required: true }) text!: Signal<string>;
  private readonly translate = inject(TranslateService);
  protected readonly copied = signal(false);
  // renderChatMarkdown escapes the input first: only tags generated there reach innerHTML.
  protected readonly html = computed(() =>
    renderChatMarkdown(this.text(), { copy: this.translate.instant('AGENT_CHAT.Copy code') }));

  /** Copy control of a code block (generated HTML: one delegated listener for all of them). */
  protected onClick(event: Event): void {
    const control = (event.target as HTMLElement | null)?.closest?.('.md-copy') as HTMLElement | null;
    if (!control) return;
    event.preventDefault();
    const code = control.closest('pre')?.querySelector('code')?.textContent ?? '';
    void copyText(code).then((ok) => {
      if (!ok) return;
      // The label lives in generated HTML: a streaming token re-renders it, which simply resets it.
      const label = control.textContent;
      control.textContent = this.translate.instant('AGENT_CHAT.Copied');
      control.classList.add('done');
      setTimeout(() => {
        control.textContent = label;
        control.classList.remove('done');
      }, 1500);
    });
  }

  protected onKey(event: KeyboardEvent): void {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    if ((event.target as HTMLElement | null)?.classList?.contains('md-copy')) this.onClick(event);
  }

  protected copyMessage(): void {
    void copyText(this.text()).then((ok) => {
      if (!ok) return;
      this.copied.set(true);
      setTimeout(() => this.copied.set(false), 1500);
    });
  }
}

/** Clipboard through the desktop app when available (the webview may refuse the web API). */
async function copyText(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    const api = (window as any).promptops;
    if (api?.clipboardWrite) {
      const res = await api.clipboardWrite(text);
      if (res?.ok !== false) return true;
    }
  } catch { /* fall through to the web API */ }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** Rows of the conversation drawn at first, and added each time the user scrolls back. */
export const CHAT_WINDOW = 80;

/**
 * First row to draw. A long conversation is thousands of DOM nodes, and the
 * browser pays for all of them at every new word, on open and on close
 * (measured with 3 agents × 300 messages: 55% CPU while streaming, 4 s to leave
 * the session). Following the output, only the latest rows stay drawn; reading
 * back, nothing is ever taken away.
 */
export function chatWindowStart(count: number, previous: number | null, canTrim: boolean): number {
  const latest = Math.max(0, count - CHAT_WINDOW);
  if (previous === null || previous > count) return latest;
  return canTrim && count - previous > CHAT_WINDOW * 2 ? latest : previous;
}

/**
 * Chat view of an agent: the same conversation as its terminal, shown as
 * messages. Markdown prose streams in place, tool calls are compact rows with
 * a status, permission requests are cards the user answers.
 */
@Component({
  selector: 'app-agent-chat',
  standalone: true,
  imports: [NgTemplateOutlet, TranslateModule, TooltipDirective, AgentChatMessageComponent, MentionAutocompleteComponent, CommandAutocompleteComponent],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="agent-chat">
      <div class="ac-scroll" #scroller (scroll)="onScroll()" (wheel)="onWheel($event)">
        <div class="ac-content" #content>
          @if (timeline.items().length === 0 && !timeline.turnActive()) {
            <div class="ac-empty">
              <iconify-icon icon="lucide:message-circle" width="22"></iconify-icon>
              <span>{{ 'AGENT_CHAT.Empty' | translate }}</span>
            </div>
          }
          @for (item of shownItems(); track item.id) {
            @switch (item.kind) {
              @case ('user') {
                <div class="ac-user"><div class="ac-user-bubble">{{ item.text }}</div></div>
              }
              @case ('assistant') {
                <app-agent-chat-message [text]="item.text"></app-agent-chat-message>
              }
              @case ('tool') {
                @let tool = item.tool();
                <div class="ac-tool" [class.ac-tool-error]="tool.status === 'error'">
                  <button type="button" class="ac-tool-row" [disabled]="!tool.output"
                          (click)="toggleOutput(item.id)" [attr.aria-expanded]="openOutputs().has(item.id)">
                    <span class="ac-tool-state" [attr.data-status]="tool.status">
                      @if (tool.status === 'running') {
                        <span class="ac-spinner"></span>
                      } @else {
                        <iconify-icon [icon]="tool.status === 'error' ? 'lucide:circle-x' : 'lucide:circle-check'" width="13"></iconify-icon>
                      }
                    </span>
                    <span class="ac-tool-name">{{ tool.name }}</span>
                    <span class="ac-tool-detail">{{ tool.detail }}</span>
                    @if (tool.output) {
                      <iconify-icon class="ac-tool-chevron" [icon]="openOutputs().has(item.id) ? 'lucide:chevron-up' : 'lucide:chevron-down'" width="12"></iconify-icon>
                    }
                  </button>
                  @if (tool.output && openOutputs().has(item.id)) {
                    <pre class="ac-tool-output">{{ tool.output }}</pre>
                  }
                </div>
              }
              @case ('permission') {
                @let perm = item.permission();
                <div class="ac-permission" [class.ac-permission-open]="!perm.decision">
                  <div class="ac-permission-head">
                    <iconify-icon icon="lucide:shield-ellipsis" width="15"></iconify-icon>
                    <span class="ac-permission-label">{{ 'AGENT_CHAT.Permission needed' | translate }}</span>
                    <span class="ac-permission-tool">{{ perm.toolName }}</span>
                  </div>
                  @if (perm.detail || perm.title) {
                    <div class="ac-permission-detail">{{ perm.detail || perm.title }}</div>
                  }
                  @if (!perm.decision) {
                    <div class="ac-permission-actions">
                      <button type="button" class="ac-btn ac-btn-primary" [disabled]="answering().has(perm.requestId)"
                              (click)="answer(perm, 'allow')">{{ 'AGENT_CHAT.Allow' | translate }}</button>
                      @if (perm.canAlways) {
                        <button type="button" class="ac-btn" [disabled]="answering().has(perm.requestId)"
                                (click)="answer(perm, 'allow_always')">{{ 'AGENT_CHAT.Always allow' | translate }}</button>
                      }
                      <button type="button" class="ac-btn" [disabled]="answering().has(perm.requestId)"
                              (click)="answer(perm, 'deny')">{{ 'AGENT_CHAT.Deny' | translate }}</button>
                    </div>
                  } @else {
                    <div class="ac-permission-outcome" [attr.data-decision]="perm.decision">
                      {{ 'AGENT_CHAT.Decision ' + perm.decision | translate }}
                    </div>
                  }
                </div>
              }
              @case ('turn') {
                <div class="ac-turn" [attr.data-status]="item.status">
                  @switch (item.status) {
                    @case ('done') { {{ 'AGENT_CHAT.Worked for' | translate: { time: elapsed(item.durationMs) } }} }
                    @case ('interrupted') { {{ 'AGENT_CHAT.Stopped' | translate }} }
                    @case ('error') { {{ item.error || ('AGENT_CHAT.Turn failed' | translate) }} }
                  }
                </div>
              }
            }
          }
          @if (timeline.turnActive()) {
            <div class="ac-working" role="status">
              <span class="ac-spinner"></span>
              @if (timeline.pendingPermissions() > 0) {
                {{ 'AGENT_CHAT.Waiting for you' | translate }}
              } @else if (timeline.thinking()) {
                {{ 'AGENT_CHAT.Thinking for' | translate: { time: workingFor() } }}
              } @else {
                {{ 'AGENT_CHAT.Working for' | translate: { time: workingFor() } }}
              }
            </div>
          }
        </div>
      </div>

      @if (!pinned()) {
        <button type="button" class="ac-jump" (click)="jumpToBottom()" [appTooltip]="'AGENT_CHAT.Jump to latest' | translate">
          <iconify-icon icon="lucide:arrow-down" width="14"></iconify-icon>
        </button>
      }

      @if (error(); as message) {
        <div class="ac-error" role="alert">{{ message }}</div>
      }

      @if (queued().length) {
        <div class="ac-queue" [attr.aria-label]="'AGENT_CHAT.Queued' | translate">
          @for (q of queued(); track $index) {
            <div class="ac-queued">
              <iconify-icon icon="tabler:clock" width="12"></iconify-icon>
              <span class="ac-queued-text">{{ q }}</span>
              <button type="button" class="ac-icon-btn" (click)="editQueued($index)"
                      [appTooltip]="'AGENT_CHAT.Edit queued' | translate" [attr.aria-label]="'AGENT_CHAT.Edit queued' | translate">
                <iconify-icon icon="tabler:pencil" width="13"></iconify-icon>
              </button>
              <button type="button" class="ac-icon-btn" (click)="removeQueued($index)"
                      [appTooltip]="'AGENT_CHAT.Remove queued' | translate" [attr.aria-label]="'AGENT_CHAT.Remove queued' | translate">
                <iconify-icon icon="tabler:x" width="13"></iconify-icon>
              </button>
            </div>
          }
        </div>
      }

      <div class="ac-composer" [class.ac-drop]="dragging()"
           (dragover)="onDragOver($event)" (dragleave)="dragging.set(false)" (drop)="onDrop($event)">
        <textarea [attr.aria-label]="'AGENT_CHAT.Placeholder' | translate" #input class="ac-input" rows="1"
                  [value]="draft()"
                  (input)="onDraft($event)"
                  (paste)="onPaste($event)"
                  (keydown.enter)="onEnter($event)"
                  [placeholder]="('AGENT_CHAT.Placeholder' | translate) + (toolbar ? '  ' + ((timeline.turnActive() ? 'AGENT_CHAT.Hint queue' : 'AGENT_CHAT.Hint') | translate) : '')"></textarea>
        <app-mention-autocomplete [textareaRef]="inputEl()" [workspacePath]="workspacePath || undefined"></app-mention-autocomplete>
        <app-command-autocomplete [textareaRef]="inputEl()" [workspacePath]="workspacePath || undefined" [enabled]="true"></app-command-autocomplete>
        <div class="ac-tools">
          <input #filePicker type="file" multiple hidden (change)="onFilesPicked($event)" />
          <button type="button" class="ac-icon-btn" (click)="filePicker.click()" [disabled]="!workspacePath || attaching()"
                  [appTooltip]="'AGENT_CHAT.Attach' | translate" [attr.aria-label]="'AGENT_CHAT.Attach' | translate">
            @if (attaching()) { <span class="ac-spinner"></span> } @else { <iconify-icon icon="tabler:paperclip" width="15"></iconify-icon> }
          </button>
          <button type="button" class="ac-icon-btn" [class.ac-listening]="voiceState() === 'listening'" (click)="toggleVoice()"
                  [disabled]="voiceState() === 'processing'"
                  [appTooltip]="(voiceState() === 'listening' ? 'AGENT_CHAT.Listening' : 'AGENT_CHAT.Dictate') | translate"
                  [attr.aria-label]="'AGENT_CHAT.Dictate' | translate">
            @if (voiceState() === 'processing') { <span class="ac-spinner"></span> } @else { <iconify-icon icon="tabler:microphone" width="15"></iconify-icon> }
          </button>
          @if (toolbar) {
            <ng-container *ngTemplateOutlet="toolbar; context: toolbarContext"></ng-container>
          } @else {
            @if (timeline.autoMode() !== null) {
            <button type="button" class="ac-auto" [class.on]="timeline.autoMode()" (click)="toggleAutoMode()"
                    [attr.aria-pressed]="timeline.autoMode()" [appTooltip]="'AGENT_CHAT.Auto mode tip' | translate">
              <iconify-icon [icon]="timeline.autoMode() ? 'lucide:fast-forward' : 'lucide:hand'" width="13"></iconify-icon>
              <span>{{ (timeline.autoMode() ? 'AGENT_CHAT.Auto mode on' : 'AGENT_CHAT.Auto mode off') | translate }}</span>
            </button>
          }
          <span class="ac-hint">{{ (timeline.turnActive() ? 'AGENT_CHAT.Hint queue' : 'AGENT_CHAT.Hint') | translate }}</span>
          }
          @if (timeline.turnActive()) {
            <button type="button" class="ac-send ac-stop" (click)="stop()" [disabled]="stopping()"
                    [appTooltip]="'AGENT_CHAT.Stop' | translate" [attr.aria-label]="'AGENT_CHAT.Stop' | translate">
              <iconify-icon icon="lucide:square" width="13"></iconify-icon>
            </button>
          }
          <button type="button" class="ac-send" (click)="send()" [disabled]="!draft().trim() || sending()"
                  [appTooltip]="(timeline.turnActive() ? 'AGENT_CHAT.Queue' : 'AGENT_CHAT.Send') | translate"
                  [attr.aria-label]="(timeline.turnActive() ? 'AGENT_CHAT.Queue' : 'AGENT_CHAT.Send') | translate">
            <iconify-icon icon="lucide:arrow-up" width="15"></iconify-icon>
          </button>
        </div>
      </div>
    </div>
  `,
  styles: `
    /* A flex column all the way down: the transcript is the only box that scrolls.
       (A percentage height under an auto-height flex item does not resolve in WebKit.) */
    :host { display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
    .agent-chat {
      position: relative;
      display: flex;
      flex-direction: column;
      flex: 1 1 auto;
      min-height: 0;
      background: var(--po-bg-0);
      font-family: var(--po-font-body);
    }
    .ac-scroll { flex: 1 1 0; min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
    .ac-scroll::-webkit-scrollbar { width: 6px; }
    .ac-scroll::-webkit-scrollbar-thumb { background: var(--po-border-subtle); border-radius: var(--po-radius-pill, 999px); }
    .ac-content {
      display: flex;
      flex-direction: column;
      gap: var(--po-space-2, 8px);
      max-width: 860px;
      margin: 0 auto;
      padding: var(--po-space-3, 12px) var(--po-space-4, 16px);
    }
    .ac-empty {
      display: flex; flex-direction: column; align-items: center; gap: var(--po-space-2, 8px);
      padding: var(--po-space-6, 32px) 0;
      color: var(--po-text-tertiary);
      font-size: var(--po-text-sm, 12px);
      text-align: center;
    }

    .ac-user { display: flex; justify-content: flex-end; margin-top: var(--po-space-2, 8px); }
    .ac-user-bubble {
      max-width: 85%;
      padding: var(--po-space-1, 4px) var(--po-space-3, 12px);
      border-radius: var(--po-radius-lg, 10px);
      background: var(--po-accent-muted-bg, color-mix(in srgb, var(--po-accent, #6366F1) 12%, transparent));
      border: 1px solid color-mix(in srgb, var(--po-accent, #6366F1) 25%, transparent);
      color: var(--po-text-primary);
      font-size: var(--po-text-base, 13px);
      line-height: var(--po-leading-body, 1.55);
      white-space: pre-wrap;
      word-break: break-word;
      /* A prompt with a long preamble stays a bubble, not a wall. */
      max-height: 9.5em;
      overflow-y: auto;
    }

    /* Tool call: one compact row, output on demand. */
    .ac-tool { min-width: 0; }
    .ac-tool-row {
      display: flex; align-items: center; gap: var(--po-space-2, 8px);
      width: 100%; min-width: 0;
      padding: 3px var(--po-space-2, 8px);
      border: 1px solid var(--po-border-subtle);
      border-radius: var(--po-radius-md, 6px);
      background: var(--po-bg-1);
      color: var(--po-text-secondary);
      font-size: var(--po-text-sm, 12px);
      text-align: left;
      cursor: pointer;
    }
    .ac-tool-row:disabled { cursor: default; }
    .ac-tool-row:not(:disabled):hover { border-color: var(--po-border-strong, var(--po-text-tertiary)); }
    .ac-tool-row:focus-visible, .ac-btn:focus-visible, .ac-send:focus-visible, .ac-jump:focus-visible {
      outline: 2px solid var(--po-accent-text, #6366F1); outline-offset: 1px;
    }
    .ac-tool-state { display: inline-flex; align-items: center; justify-content: center; width: 14px; flex: none; }
    .ac-tool-state[data-status='done'] { color: var(--po-success, #3fb950); }
    .ac-tool-state[data-status='error'] { color: var(--po-error, #f85149); }
    .ac-tool-name { flex: none; font-family: var(--po-font-mono); font-weight: var(--po-weight-semibold, 600); color: var(--po-text-primary); }
    .ac-tool-detail {
      flex: 1; min-width: 0;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      font-family: var(--po-font-mono);
      color: var(--po-text-tertiary);
    }
    .ac-tool-chevron { flex: none; color: var(--po-text-tertiary); }
    .ac-tool-output {
      margin: 2px 0 0;
      padding: var(--po-space-2, 8px);
      max-height: 220px;
      overflow: auto;
      border: 1px solid var(--po-border-subtle);
      border-radius: var(--po-radius-md, 6px);
      background: var(--po-bg-1);
      color: var(--po-text-secondary);
      font-family: var(--po-font-mono);
      font-size: var(--po-text-xs, 11px);
      white-space: pre-wrap;
      word-break: break-word;
    }

    /* Permission request: the user decides, nothing is answered for them. */
    .ac-permission {
      padding: var(--po-space-2, 8px) var(--po-space-3, 12px);
      border: 1px solid var(--po-border-subtle);
      border-radius: var(--po-radius-md, 6px);
      background: var(--po-bg-1);
    }
    .ac-permission-open { border-color: var(--po-warning, #d29922); }
    .ac-permission-head {
      display: flex; align-items: center; gap: var(--po-space-2, 8px);
      color: var(--po-text-secondary);
      font-size: var(--po-text-sm, 12px);
    }
    .ac-permission-open .ac-permission-head iconify-icon { color: var(--po-warning, #d29922); }
    .ac-permission-label { font-weight: var(--po-weight-semibold, 600); color: var(--po-text-primary); }
    .ac-permission-tool { font-family: var(--po-font-mono); color: var(--po-text-tertiary); }
    .ac-permission-detail {
      margin-top: var(--po-space-1, 4px);
      font-family: var(--po-font-mono);
      font-size: var(--po-text-sm, 12px);
      color: var(--po-text-primary);
      white-space: pre-wrap;
      word-break: break-word;
    }
    .ac-permission-actions { display: flex; flex-wrap: wrap; gap: var(--po-space-2, 8px); margin-top: var(--po-space-2, 8px); }
    .ac-permission-outcome { margin-top: var(--po-space-1, 4px); font-size: var(--po-text-xs, 11px); color: var(--po-text-tertiary); }
    .ac-permission-outcome[data-decision='deny'] { color: var(--po-error, #f85149); }
    .ac-btn {
      padding: 3px var(--po-space-3, 12px);
      border: 1px solid var(--po-border-subtle);
      border-radius: var(--po-radius-md, 6px);
      background: var(--po-bg-0);
      color: var(--po-text-primary);
      font-size: var(--po-text-sm, 12px);
      font-weight: var(--po-weight-medium, 500);
      cursor: pointer;
    }
    .ac-btn:hover:not(:disabled) { background: var(--po-bg-2); }
    .ac-btn:disabled { opacity: 0.5; cursor: default; }
    .ac-btn-primary { border-color: var(--po-accent, #6366F1); background: var(--po-accent, #6366F1); color: var(--po-accent-on, #fff); }
    .ac-btn-primary:hover:not(:disabled) { background: var(--po-accent-hover, #4F46E5); }

    .ac-turn, .ac-working {
      display: flex; align-items: center; gap: var(--po-space-2, 8px);
      color: var(--po-text-tertiary);
      font-size: var(--po-text-xs, 11px);
      font-variant-numeric: tabular-nums;
    }
    .ac-turn[data-status='error'] { color: var(--po-error, #f85149); white-space: pre-wrap; word-break: break-word; }
    .ac-spinner {
      width: 10px; height: 10px; flex: none;
      border: 1.5px solid var(--po-border-subtle);
      border-top-color: var(--po-accent, #6366F1);
      border-radius: 50%;
      animation: ac-spin 0.8s linear infinite;
    }
    @keyframes ac-spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .ac-spinner { animation-duration: 2.4s; } }

    .ac-jump {
      position: absolute; right: var(--po-space-4, 16px); bottom: 96px;
      display: inline-flex; align-items: center; justify-content: center;
      width: 26px; height: 26px;
      border: 1px solid var(--po-border-subtle);
      border-radius: 50%;
      background: var(--po-bg-1);
      color: var(--po-text-secondary);
      cursor: pointer;
    }
    .ac-jump:hover { color: var(--po-text-primary); }
    .ac-error {
      margin: 0 var(--po-space-3, 12px);
      padding: var(--po-space-1, 4px) var(--po-space-2, 8px);
      border-radius: var(--po-radius-md, 6px);
      background: var(--po-error-bg, color-mix(in srgb, var(--po-error, #f85149) 12%, transparent));
      color: var(--po-error, #f85149);
      font-size: var(--po-text-xs, 11px);
    }

    .ac-queue {
      display: flex; flex-direction: column; gap: 4px;
      padding: var(--po-space-2, 8px) var(--po-space-3, 12px) 0;
    }
    .ac-queued {
      display: flex; align-items: center; gap: var(--po-space-2, 8px);
      padding: 3px var(--po-space-2, 8px);
      border: 1px dashed var(--po-border-subtle);
      border-radius: var(--po-radius-md, 6px);
      color: var(--po-text-secondary);
      font-size: var(--po-text-sm, 12px);
    }
    .ac-queued-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

    /* Composer: one field, the tools live inside its frame. */
    .ac-composer {
      position: relative;
      display: flex; flex-direction: column;
      margin: var(--po-space-2, 8px) var(--po-space-3, 12px);
      border: 1px solid var(--po-border-subtle);
      border-radius: var(--po-radius-lg, 10px);
      background: var(--po-bg-1);
    }
    .ac-composer:focus-within { border-color: var(--po-accent, #6366F1); }
    .ac-composer.ac-drop { border-style: dashed; border-color: var(--po-accent, #6366F1); }
    .ac-input {
      width: 100%;
      min-height: 38px;
      max-height: 200px;
      padding: var(--po-space-2, 8px) var(--po-space-3, 12px) 2px;
      border: none;
      background: transparent;
      color: var(--po-text-primary);
      font-family: inherit;
      font-size: var(--po-text-base, 13px);
      line-height: 1.45;
      resize: none;
      outline: none;
    }
    .ac-input::placeholder { color: var(--po-text-tertiary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .ac-tools {
      display: flex; align-items: center; gap: 2px;
      padding: 2px var(--po-space-1, 4px) var(--po-space-1, 4px);
    }
    .ac-hint {
      flex: 1; min-width: 0;
      padding: 0 var(--po-space-2, 8px);
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      color: var(--po-text-tertiary);
      font-size: var(--po-text-xs, 11px);
      text-align: right;
    }
    .ac-icon-btn {
      display: inline-flex; align-items: center; justify-content: center;
      width: 26px; height: 26px; flex: none;
      border: none; border-radius: var(--po-radius-md, 6px);
      background: transparent;
      color: var(--po-text-secondary);
      cursor: pointer;
    }
    .ac-icon-btn:hover:not(:disabled) { background: var(--po-bg-2); color: var(--po-text-primary); }
    .ac-icon-btn:disabled { opacity: 0.4; cursor: default; }
    .ac-icon-btn:focus-visible { outline: 2px solid var(--po-accent-text, #6366F1); outline-offset: 1px; }
    .ac-icon-btn.ac-listening { color: var(--po-error, #f85149); }
    .ac-auto {
      display: inline-flex; align-items: center; gap: 5px;
      height: 26px; flex: none;
      padding: 0 var(--po-space-2, 8px);
      border: none; border-radius: var(--po-radius-md, 6px);
      background: transparent;
      color: var(--po-text-secondary);
      font-size: var(--po-text-xs, 11px);
      white-space: nowrap;
      cursor: pointer;
    }
    .ac-auto.on { color: var(--po-warning, #d29922); }
    .ac-auto:hover { background: var(--po-bg-2); }
    .ac-auto:focus-visible { outline: 2px solid var(--po-accent-text, #6366F1); outline-offset: 1px; }
    .ac-send {
      display: inline-flex; align-items: center; justify-content: center;
      width: 28px; height: 28px; flex: none;
      margin-left: 4px;
      border: 1px solid var(--po-accent, #6366F1);
      border-radius: var(--po-radius-md, 6px);
      background: var(--po-accent, #6366F1);
      color: var(--po-accent-on, #fff);
      cursor: pointer;
    }
    .ac-send:disabled { opacity: 0.4; cursor: default; }
    .ac-stop { border-color: var(--po-error, #f85149); background: transparent; color: var(--po-error, #f85149); }
    .ac-stop:hover:not(:disabled) { background: var(--po-error-bg, color-mix(in srgb, var(--po-error, #f85149) 12%, transparent)); }
  `,
})
export class AgentChatComponent implements OnInit, AfterViewInit, OnDestroy {
  @Input({ required: true }) subAgentId!: string;
  /** Folder the agent works in: file mentions, commands and attachments resolve against it. */
  @Input() workspacePath: string | null = null;
  /** The pane's controls (model, effort, eco…), shown inside the composer so there is one bar, not two. */
  @Input() toolbar: TemplateRef<unknown> | null = null;
  @Input() toolbarContext: Record<string, unknown> | null = null;

  @ViewChild('scroller') private scroller?: ElementRef<HTMLElement>;
  @ViewChild('content') private content?: ElementRef<HTMLElement>;
  @ViewChild('input') private input?: ElementRef<HTMLTextAreaElement>;

  private readonly chat = inject(AgentChatService);
  private readonly zone = inject(NgZone);
  private readonly cdr = inject(ChangeDetectorRef);
  private readonly assets = inject(SessionAssetsService);
  private readonly voice = inject(VoiceAgentService);

  protected timeline!: ChatTimeline;
  protected readonly draft = signal('');
  protected readonly sending = signal(false);
  protected readonly inputEl = signal<HTMLTextAreaElement | null>(null);
  protected readonly attaching = signal(false);
  protected readonly dragging = signal(false);
  protected readonly voiceState = signal<'idle' | 'listening' | 'processing'>('idle');
  protected readonly queued = computed(() => this.chat.queues().get(this.subAgentId) ?? []);
  protected readonly stopping = signal(false);
  protected readonly answering = signal<ReadonlySet<string>>(new Set());
  protected readonly openOutputs = signal<ReadonlySet<string>>(new Set());
  /** The view follows new output only while the user is at the bottom. */
  protected readonly pinned = signal(true);
  private readonly mounted = signal<ChatTimeline | null>(null);
  /** Index of the first drawn row, see `chatWindowStart`. An open request is never trimmed. */
  private readonly from = linkedSignal<{ count: number; canTrim: boolean }, number>({
    source: () => {
      const t = this.mounted();
      return { count: t?.items().length ?? 0, canTrim: this.pinned() && !t?.pendingPermissions() };
    },
    computation: ({ count, canTrim }, previous) =>
      chatWindowStart(count, previous && previous.source.count > 0 ? previous.value : null, canTrim),
  });
  protected readonly shownItems = computed(() => {
    const items = this.mounted()?.items() ?? [];
    return this.from() > 0 ? items.slice(this.from()) : items;
  });
  private loadingOlder = false;
  private readonly now = signal(performance.now());
  protected readonly workingFor = computed(() => formatElapsed(this.now() - (this.timeline.turnStartedAt() ?? this.now())));
  protected readonly error = computed(() => {
    const e = this.chat.lastError();
    return e && e.subAgentId === this.subAgentId ? e.message : null;
  });

  private resizeObserver?: ResizeObserver;
  private lastTop = 0;
  private lastAutoScroll = 0;
  private clock?: ReturnType<typeof setInterval>;

  protected toggleAutoMode(): void {
    void this.chat.setAutoMode(this.subAgentId, !this.timeline.autoMode());
  }

  constructor() {
    // The "Working for Ns" clock ticks only while a turn is running.
    effect(() => {
      const active = this.mounted()?.turnActive();
      untracked(() => {
        clearInterval(this.clock);
        this.clock = undefined;
        if (active) {
          this.now.set(performance.now());
          // Outside the zone: a ticking clock must not keep the app "busy".
          this.clock = this.zone.runOutsideAngular(() => setInterval(() => this.now.set(performance.now()), 1000));
        } else {
          this.stopping.set(false);
        }
      });
    });
  }

  ngOnInit(): void {
    this.timeline = this.chat.timeline(this.subAgentId);
    this.mounted.set(this.timeline);
    this.draft.set(this.chat.draft(this.subAgentId));
    // Mounted after the switch (tab change, grid re-layout): re-read the log.
    if (this.timeline.items().length === 0) void this.chat.hydrate(this.subAgentId);
  }

  ngAfterViewInit(): void {
    // Text grows inside a message without the list changing: follow the
    // content height, not the item count.
    this.resizeObserver = new ResizeObserver(() => {
      if (this.pinned()) this.scrollToBottom();
      this.loadOlder();
    });
    if (this.content) this.resizeObserver.observe(this.content.nativeElement);
    // The composer growing shrinks the transcript: same rule.
    if (this.scroller) this.resizeObserver.observe(this.scroller.nativeElement);
    // Deferred: the autocompletes read the textarea through a signal input.
    queueMicrotask(() => {
      const el = this.input?.nativeElement ?? null;
      this.inputEl.set(el);
      if (el && this.draft()) this.grow(el);
    });
    this.scrollToBottom();
  }

  ngOnDestroy(): void {
    this.resizeObserver?.disconnect();
    clearInterval(this.clock);
  }

  protected elapsed(ms: number): string {
    return formatElapsed(ms);
  }

  /**
   * Follow the output until the USER scrolls up. Only a movement upwards that
   * we did not cause unpins the view: a scroll event that arrives late, after
   * more text was appended, still looks "far from the bottom" and must not.
   */
  protected onScroll(): void {
    const el = this.scroller?.nativeElement;
    if (!el) return;
    const top = el.scrollTop;
    const atBottom = el.scrollHeight - top - el.clientHeight < 32;
    if (atBottom) this.pinned.set(true);
    else if (top < this.lastTop - 2 && performance.now() - this.lastAutoScroll > 250) this.pinned.set(false);
    this.lastTop = top;
    this.loadOlder();
  }

  /**
   * Draw the previous rows a couple of screens before the user gets there,
   * keeping what is on screen where it is.
   */
  private loadOlder(): void {
    const el = this.scroller?.nativeElement;
    const start = this.from();
    if (!el || !start || this.loadingOlder || !el.clientHeight) return;
    const fits = el.scrollHeight <= el.clientHeight;
    if (!fits && (this.pinned() || el.scrollTop > Math.max(1000, el.clientHeight * 2))) return;
    const anchor = this.content?.nativeElement.firstElementChild;
    const before = anchor?.getBoundingClientRect().top ?? 0;
    this.loadingOlder = true;
    try {
      this.from.set(Math.max(0, start - CHAT_WINDOW));
      // Drawn right here, not at the next tick: the shift is corrected in the same frame.
      this.cdr.detectChanges();
    } finally {
      this.loadingOlder = false;
    }
    if (this.pinned()) return this.scrollToBottom();
    if (anchor?.isConnected) el.scrollTop += anchor.getBoundingClientRect().top - before;
    this.lastTop = el.scrollTop;
  }

  /** Wheel or trackpad upwards: the user wants to read back, right now. */
  protected onWheel(event: WheelEvent): void {
    if (event.deltaY < 0) this.pinned.set(false);
  }

  protected jumpToBottom(): void {
    this.pinned.set(true);
    this.scrollToBottom();
  }

  private scrollToBottom(): void {
    const el = this.scroller?.nativeElement;
    if (!el) return;
    this.lastAutoScroll = performance.now();
    el.scrollTop = el.scrollHeight;
    this.lastTop = el.scrollTop;
  }

  protected onDraft(event: Event): void {
    const el = event.target as HTMLTextAreaElement;
    this.setDraft(el.value);
    this.grow(el);
  }

  private setDraft(text: string): void {
    this.draft.set(text);
    this.chat.setDraft(this.subAgentId, text);
  }

  private grow(el: HTMLTextAreaElement): void {
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }

  protected onEnter(event: Event): void {
    const ke = event as KeyboardEvent;
    // Shift+Enter = newline; IME confirm; an open @ or / menu owns Enter.
    if (ke.shiftKey || ke.isComposing || ke.defaultPrevented) return;
    ke.preventDefault();
    void this.send();
  }

  /** Send now, or queue behind the running turn. */
  protected async send(): Promise<void> {
    const text = (this.input?.nativeElement.value ?? this.draft()).trim();
    if (!text || this.sending()) return;
    if (this.timeline.turnActive()) {
      this.chat.enqueue(this.subAgentId, text);
      this.clearInput();
      return;
    }
    this.sending.set(true);
    try {
      if (await this.chat.send(this.subAgentId, text)) {
        this.clearInput();
        this.jumpToBottom();
      }
    } finally {
      this.sending.set(false);
    }
  }

  private clearInput(): void {
    this.setDraft('');
    const el = this.input?.nativeElement;
    if (el) {
      // The binding may not have seen the typed text yet: clear the DOM too.
      el.value = '';
      el.style.height = 'auto';
    }
  }

  /** Insert text at the caret, as if typed. */
  private insert(text: string): void {
    const el = this.input?.nativeElement;
    if (!el) return;
    const cur = el.value;
    const start = el.selectionStart ?? cur.length;
    const end = el.selectionEnd ?? cur.length;
    const chunk = `${start > 0 && !/\s$/.test(cur.slice(0, start)) ? ' ' : ''}${text} `;
    el.value = cur.slice(0, start) + chunk + cur.slice(end);
    el.selectionStart = el.selectionEnd = start + chunk.length;
    this.setDraft(el.value);
    this.grow(el);
    el.focus();
  }

  protected editQueued(index: number): void {
    const text = this.chat.unqueue(this.subAgentId, index);
    if (text === null) return;
    const el = this.input?.nativeElement;
    if (el) {
      el.value = el.value.trim() ? `${el.value}\n${text}` : text;
      this.setDraft(el.value);
      this.grow(el);
      el.focus();
    }
  }

  protected removeQueued(index: number): void {
    this.chat.unqueue(this.subAgentId, index);
  }

  // ── Attachments: files land in the workspace assets, the path goes in the message ──

  protected onPaste(event: ClipboardEvent): void {
    const files = Array.from(event.clipboardData?.files ?? []);
    if (!files.length) return; // plain text: the browser handles it
    event.preventDefault();
    event.stopPropagation();
    void this.attach(files);
  }

  protected onFilesPicked(event: Event): void {
    const el = event.target as HTMLInputElement;
    const files = Array.from(el.files ?? []);
    el.value = '';
    void this.attach(files);
  }

  protected onDragOver(event: DragEvent): void {
    if (!event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    this.dragging.set(true);
  }

  protected onDrop(event: DragEvent): void {
    this.dragging.set(false);
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (!files.length) return;
    event.preventDefault();
    event.stopPropagation();
    void this.attach(files);
  }

  private async attach(files: File[]): Promise<void> {
    const ws = this.workspacePath;
    if (!files.length || !ws || this.attaching()) return;
    this.attaching.set(true);
    try {
      const uploaded = await this.assets.uploadFiles(ws, files);
      const paths = this.assets.agentPathsInline(ws, uploaded);
      if (paths) this.insert(paths);
    } catch {
      // upload failed: the message is left as it was
    } finally {
      this.attaching.set(false);
    }
  }

  protected async toggleVoice(): Promise<void> {
    if (this.voiceState() === 'listening') {
      this.voice.stopCapture();
      return;
    }
    if (this.voiceState() !== 'idle') return;
    const res = await this.voice.captureAndTranscribe({
      trailingSilenceMs: 1500,
      mode: 'dictation',
      onState: (st) => this.voiceState.set(st),
    });
    this.voiceState.set('idle');
    if (res.ok && res.text) this.insert(res.text);
  }

  protected async stop(): Promise<void> {
    this.stopping.set(true);
    await this.chat.stop(this.subAgentId);
  }

  protected async answer(perm: PermissionState, decision: PermissionDecision): Promise<void> {
    this.answering.update((s) => new Set(s).add(perm.requestId));
    try {
      await this.chat.answerPermission(this.subAgentId, perm.requestId, decision);
    } finally {
      this.answering.update((s) => {
        const next = new Set(s);
        next.delete(perm.requestId);
        return next;
      });
    }
  }

  protected toggleOutput(id: string): void {
    this.openOutputs.update((s) => {
      const next = new Set(s);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }
}
