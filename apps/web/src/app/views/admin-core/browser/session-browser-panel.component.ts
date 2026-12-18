import { Component, EventEmitter, Input, OnInit, Output, inject, signal } from '@angular/core';
import { ChromeMirrorComponent } from './chrome-mirror.component';
import { BROWSER_HOME_URL, BrowserAgentService, BrowserProvider } from './browser.service';
import { GrabbedElement } from './element-grab';
import { ElementGrabService } from './element-grab.service';

/**
 * Browser tab of a session: the mirrored Chrome next to the session's agents.
 * The "select element" tool sends the picked element to the focused agent.
 */
@Component({
  selector: 'app-session-browser-panel',
  standalone: true,
  imports: [ChromeMirrorComponent],
  template: `
    <app-chrome-mirror [sessionId]="sessionId" [grabEnabled]="true" [closable]="true" (closeRequested)="closed.emit()" [extensionWarning]="false" [providerLabel]="providerLabel" [providerId]="providerId"
                       (elementGrabbed)="onGrab($event)"></app-chrome-mirror>
    @if (note(); as n) {
      <div class="sbp-note" role="status">{{ n }}</div>
    }
  `,
  styles: [`
    :host { display: block; position: relative; flex: 1 1 auto; min-height: 0; height: 100%; }
    .sbp-note {
      position: absolute; left: 50%; bottom: 14px; transform: translateX(-50%);
      padding: 6px 12px; border-radius: 6px; font-size: 12px;
      background: var(--bs-body-bg); color: var(--bs-body-color); border: 1px solid var(--bs-border-color);
    }
  `],
})
export class SessionBrowserPanelComponent implements OnInit {
  private readonly grab = inject(ElementGrabService);
  private readonly svc = inject(BrowserAgentService);

  @Input() sessionId: string | null = null;
  @Input() workspacePath: string | null = null;
  @Input() providerLabel = 'the agent';
  @Input() providerId: BrowserProvider = 'claude-code-cli';
  /** True when the user has just opened the pane; a pane restored at startup does not launch Chrome by itself. */
  @Input() autoStart = false;

  /** The user closed the browser of this session (its tabs stay open in Chrome). */
  @Output() closed = new EventEmitter<void>();

  readonly note = signal<string | null>(null);
  private noteTimer: ReturnType<typeof setTimeout> | null = null;

  /** Opening the pane is the request: the agent Chrome starts by itself, no setup step. */
  ngOnInit(): void {
    if (!this.autoStart) return;
    void this.start();
  }

  /** Chrome up, and never an empty pane: a Chrome left without windows gets a first tab. */
  private async start(): Promise<void> {
    try {
      const id = this.sessionId;
      if (!(await this.svc.ensureChrome(id))) return;
      const mine = () => (this.svc.status()?.targets ?? []).filter((t) => !id || t.sessionId === id).length;
      // Tabs left without an owner (older build, profile switch) go to the first session that opens the pane.
      if (id && mine() === 0 && (await this.svc.adoptTabs(id)) > 0) await this.svc.refreshStatus();
      if (mine() === 0) {
        await this.svc.chromeOpenTab(BROWSER_HOME_URL, id);
        await this.svc.refreshStatus();
      }
    } catch { /* the mirror shows why and offers a retry */ }
  }

  async onGrab(g: GrabbedElement): Promise<void> {
    const ok = await this.grab.deliver(g, { cwd: this.workspacePath, sessionId: this.sessionId });
    this.note.set(ok ? 'Element added to the agent prompt: type your request there.' : 'Could not send the element to the agent.');
    if (this.noteTimer) clearTimeout(this.noteTimer);
    this.noteTimer = setTimeout(() => this.note.set(null), 4000);
  }
}
