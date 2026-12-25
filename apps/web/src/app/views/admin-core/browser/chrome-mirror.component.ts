import {
  Component,
  ElementRef,
  EventEmitter,
  Input,
  OnDestroy,
  OnInit,
  Output,
  ViewChild,
  computed,
  effect,
  inject,
  signal,
  ChangeDetectionStrategy
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { FramePainter } from './frame-painter';
import { CLEAR_SCRIPT, GrabbedElement, hoverScript, pickScript } from './element-grab';
import { BROWSER_HOME_URL, BrowserAgentService, BrowserProvider, ChromeProfileHit, ChromeTarget, MirrorEvent } from './browser.service';

/**
 * Viewport widths for responsive checks (CSS pixels). The height always follows
 * the pane's shape, so the page fills the pane with no empty band below it.
 * The first one makes the page as wide as the pane itself.
 */
export const VIEWPORTS = [
  { id: 'auto', label: 'Fit pane', width: 0, mobile: false },
  { id: 'phone', label: 'Phone 390', width: 390, mobile: true },
  { id: 'tablet', label: 'Tablet 820', width: 820, mobile: true },
  { id: 'laptop', label: 'Laptop 1280', width: 1280, mobile: false },
  { id: 'desktop', label: 'Desktop 1920', width: 1920, mobile: false },
] as const;

/** CDP modifier bitmask (Input.dispatchKeyEvent / dispatchMouseEvent). */
const MOD_ALT = 1, MOD_CTRL = 2, MOD_META = 4, MOD_SHIFT = 8;

/**
 * Live mirror of a REAL Chrome tab (CDP screencast) with tabs strip, address
 * bar and full input forwarding. Used by the Browser page and by the
 * per-agent "Browser mode" modal. Chrome status/launch live in
 * BrowserAgentService so the setup guide shares the same truth.
 */
@Component({
  selector: 'app-chrome-mirror',
  standalone: true,
  imports: [FormsModule, TranslateModule],
  templateUrl: './chrome-mirror.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrl: './chrome-mirror.component.scss',
})
export class ChromeMirrorComponent implements OnInit, OnDestroy {
  readonly svc = inject(BrowserAgentService);
  private readonly translate = inject(TranslateService);

  /** Label of the provider driving Chrome (setup card copy). */
  @Input() providerLabel = 'the agent';
  /** Session whose tabs are shown: every session has its own. Unset (Browser page) = all tabs. */
  @Input() set sessionId(id: string | null) { this.session.set(id || null); }
  private readonly session = signal<string | null>(null);
  /** Provider id (integration probe + extension import). */
  @Input() providerId: BrowserProvider = 'claude-code-cli';

  /** Mirror mode but the extension lives in the normal Chrome: import it here. */
  async importFromNormalChrome(hit: ChromeProfileHit): Promise<void> {
    await this.svc.importAndRelaunch(hit, this.providerId);
  }
  /** Shows the "select element" tool: the host receives the pick through `elementGrabbed`. */
  /** The "agent is acting in your normal Chrome" card: only where the agent drives the browser through its extension. */
  @Input() extensionWarning = true;
  @Input() grabEnabled = false;
  /** Shows a close button at the right end of the toolbar (session pane). */
  @Input() closable = false;
  @Output() closeRequested = new EventEmitter<void>();
  /** Element picked in the page (DOM, computed CSS, cropped screenshot). */
  @Output() elementGrabbed = new EventEmitter<GrabbedElement>();
  /** Emits the current page URL (navigation + tab switch). */
  @Output() urlChange = new EventEmitter<string>();
  /** The setup card asks the host to show the provider guide. */
  @Output() openGuide = new EventEmitter<void>();

  mirrorImg?: ElementRef<HTMLImageElement>;
  @ViewChild('mirrorImg') set mirrorImgRef(ref: ElementRef<HTMLImageElement> | undefined) {
    this.mirrorImg = ref;
    this.painter.attach(ref?.nativeElement ?? null);
  }
  @ViewChild('mirrorHost') mirrorHost?: ElementRef<HTMLDivElement>;

  readonly status = this.svc.status;
  readonly targets = computed(() => {
    const all = this.status()?.targets ?? [];
    const id = this.session();
    return id ? all.filter((t) => t.sessionId === id) : all;
  });
  readonly activeTargetId = signal<string | null>(null);
  readonly mirrorId = signal<string | null>(null);
  /** There is a frame to show. Images go straight to the <img> (see FramePainter). */
  readonly hasFrame = signal(false);
  private readonly painter = new FramePainter();
  readonly pageUrl = signal('');
  readonly urlInput = signal('');
  readonly urlFocused = signal(false);
  readonly fps = signal(0);
  /** Main frame loading: thin progress bar under the toolbar. */
  readonly loading = signal(false);
  private loadingTimer: ReturnType<typeof setTimeout> | null = null;
  /** Chrome error page (cert not trusted, DNS…): `certError` offers the proceed bar. */
  readonly certError = computed(() => this.pageUrl().startsWith('chrome-error://'));
  readonly proceeding = signal(false);
  readonly error = signal<string | null>(null);
  /** Element picker armed: hover outlines, click picks, Esc cancels. */
  readonly grabMode = signal(false);
  readonly grabbing = signal(false);
  /** CDP replies awaited by `call()`; `early` keeps replies that beat the command id. */
  private pending = new Map<number, (v: any) => void>();
  private early = new Map<number, unknown>();

  private frameMeta = { deviceWidth: 0, deviceHeight: 0 };
  private fpsCount = 0;
  private fpsTimer: ReturnType<typeof setInterval> | null = null;
  private moveRaf = 0;
  private pendingMove: { x: number; y: number; mods: number } | null = null;
  private destroyed = false;
  private attaching = false;

  // "My Chrome" live view (window capture of the user's normal Chrome)
  readonly liveView = computed(() => this.svc.chromeMode() === 'own');
  readonly windowMirrorId = signal<string | null>(null);
  readonly windowStatus = signal<{ message: string; permission: boolean } | null>(null);

  constructor() {
    // Follow the shared status: attach to the first tab, drop vanished tabs.
    effect(() => {
      const st = this.status();
      if (!st) return;
      void this.reconcile(st.reachable, this.targets());
    });
    // Mode switch: CDP mirror (agent profile) ⇄ window capture (normal Chrome).
    effect(() => {
      if (this.svc.chromeMode() === 'own') void this.startWindowMirror();
      else void this.stopWindowMirror();
    });
  }

  /**
   * Hidden or minimized window: nobody is watching the mirror, but the
   * screencast would keep sending JPEG frames to decode. It stops and
   * restarts when the window is back in view. The agents' browser tools do
   * not go through the mirror and keep working.
   */
  private readonly onVisibility = (): void => {
    if (this.destroyed) return;
    if (document.hidden) {
      this.activeTargetId.set(null);
      void this.stopMirror();
      void this.stopWindowMirror();
      return;
    }
    if (this.svc.chromeMode() === 'own') void this.startWindowMirror();
    void this.svc.refreshStatus();
  };

  ngOnInit(): void {
    document.addEventListener('visibilitychange', this.onVisibility);
    this.svc.startPolling();
    void this.svc.loadProfiles();
    this.fpsTimer = setInterval(() => { this.fps.set(this.fpsCount); this.fpsCount = 0; }, 1000);
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    document.removeEventListener('visibilitychange', this.onVisibility);
    if (this.fpsTimer) clearInterval(this.fpsTimer);
    if (this.loadingTimer) clearTimeout(this.loadingTimer);
    this.hostObserver?.disconnect();
    if (this.resizeTimer) clearTimeout(this.resizeTimer);
    void this.stopMirror();
    void this.stopWindowMirror();
    this.painter.clear();
    this.svc.stopPolling();
  }

  private async startWindowMirror(): Promise<void> {
    if (this.windowMirrorId() || this.destroyed || document.hidden || !this.svc.isDesktop()) return;
    this.clearFrame();
    this.windowStatus.set(null);
    try {
      const id = await this.svc.windowMirrorStart({ fps: 4 }, (ev) => this.onWindowEvent(ev));
      this.windowMirrorId.set(id);
    } catch (e: any) {
      this.windowStatus.set({ message: e?.message ?? String(e), permission: false });
    }
  }

  private async stopWindowMirror(): Promise<void> {
    const id = this.windowMirrorId();
    if (!id) return;
    this.windowMirrorId.set(null);
    this.clearFrame();
    try { await this.svc.windowMirrorStop(id); } catch { /* already gone */ }
  }

  private onWindowEvent(ev: MirrorEvent): void {
    if (this.destroyed || !this.liveView()) return;
    switch (ev.kind) {
      case 'frame':
        this.showFrame(ev.data);
        this.windowStatus.set(null);
        this.fpsCount++;
        break;
      case 'status':
        this.windowStatus.set({ message: ev.message, permission: ev.permission });
        break;
      case 'closed':
        this.windowMirrorId.set(null);
        break;
      default:
        break;
    }
  }

  private showFrame(base64: string): void {
    this.painter.paint(base64);
    this.hasFrame.set(true);
  }

  private clearFrame(): void {
    this.hasFrame.set(false);
    this.painter.clear();
  }

  focusChrome(): void { void this.svc.chromeFocus().catch(() => {}); }

  // Tabs

  private async reconcile(reachable: boolean, targets: ChromeTarget[]): Promise<void> {
    if (this.destroyed || this.attaching || document.hidden) return;
    // "My Chrome" mode: nothing to mirror.
    if (this.svc.chromeMode() !== 'agent') {
      if (this.mirrorId()) await this.stopMirror();
      return;
    }
    if (!reachable) {
      if (this.mirrorId()) await this.stopMirror();
      this.activeTargetId.set(null);
      return;
    }
    const active = this.activeTargetId();
    if (active && !targets.some((t) => t.id === active)) {
      this.activeTargetId.set(null);
      if (this.mirrorId()) await this.stopMirror();
    }
    // The session's own tab, not Chrome's first one: resizing, polling or
    // switching session must not move the user to another tab.
    const next = this.svc.tabToShow(this.session(), targets);
    if (next && next.id !== this.activeTargetId()) await this.attach(next);
  }

  async newTab(url = BROWSER_HOME_URL): Promise<void> {
    try {
      const t = await this.svc.chromeOpenTab(url, this.session());
      await this.svc.refreshStatus();
      await this.attach(t);
    } catch (e: any) {
      this.error.set(e?.message ?? String(e));
    }
  }

  async closeTab(t: ChromeTarget, ev?: Event): Promise<void> {
    ev?.stopPropagation();
    try {
      if (t.id === this.activeTargetId()) await this.stopMirror();
      await this.svc.chromeCloseTab(t.id);
      await this.svc.refreshStatus();
      // Last tab closed: Chrome does not stay open for nothing.
      if (this.svc.status()?.targets?.length === 0) await this.svc.chromeRelease(null);
    } catch (e: any) {
      this.error.set(e?.message ?? String(e));
    }
  }

  async selectTab(t: ChromeTarget): Promise<void> {
    if (t.id === this.activeTargetId()) return;
    await this.attach(t);
  }

  /** Navigate the mirrored tab (or open one) to a URL — used by the guide. */
  openUrl(url: string): void {
    if (this.mirrorId()) this.send('Page.navigate', { url });
    else void this.newTab(url);
  }

  launchChrome(): void { void this.svc.launchChrome(undefined, this.session()); }

  // Mirror lifecycle

  private async attach(t: ChromeTarget): Promise<void> {
    if (!t.webSocketDebuggerUrl) { this.error.set(this.translate.instant('BROWSER_PAGE.No devtools socket')); return; }
    this.attaching = true;
    const session = this.session();
    const listed = this.targets();
    try {
      await this.stopMirror();
      this.activeTargetId.set(t.id);
      this.svc.rememberTab(session, t.id, listed);
      this.setLoading(false);
      this.setUrl(t.url);
      this.clearFrame();
      // Frame at the pane's device-pixel size (retina): a smaller JPEG scaled
      // up reads as blur. The host may not be laid out yet → generous fallback.
      const host = this.mirrorHost?.nativeElement;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const width = host?.clientWidth ? host.clientWidth * dpr : 1920;
      const height = host?.clientHeight ? host.clientHeight * dpr : 1440;
      const id = await this.svc.mirrorStart(
        {
          wsUrl: t.webSocketDebuggerUrl,
          maxWidth: Math.round(Math.max(width, 1280)),
          maxHeight: Math.round(Math.max(height, 960)),
          quality: 80,
        },
        (ev) => this.onMirrorEvent(ev),
      );
      this.mirrorId.set(id);
      // A new attach starts without emulation: size the page to the pane again.
      this.watchHost();
      this.applyViewport();
      // The provider's extension acts on the active tab: keep Chrome in sync.
      void this.svc.chromeActivateTab(t.id).catch(() => {});
    } catch (e: any) {
      this.activeTargetId.set(null);
      // Tab gone in the meantime (browser closed and reopened, stale list):
      // not an error, the refreshed list reattaches the right tab.
      const fresh = await this.svc.refreshStatus();
      const gone = !fresh?.reachable || !fresh.targets.some((x) => x.id === t.id);
      if (gone) this.error.set(null);
      else this.error.set(e?.message ?? String(e));
    } finally {
      this.attaching = false;
      // The reconcile of the new list arrived while `attaching` was true: run it again.
      const st = this.status();
      if (st && !this.destroyed && this.session() !== session) {
        // Session changed while attaching: move to its tab right away.
        void this.reconcile(st.reachable, this.targets());
      } else if (st && !this.destroyed && !this.activeTargetId()) {
        const next = this.targets();
        if (!st.reachable || !next.some((x) => x.id === t.id)) void this.reconcile(st.reachable, next);
      }
    }
  }

  private onMirrorEvent(ev: MirrorEvent): void {
    if (this.destroyed) return;
    switch (ev.kind) {
      case 'frame':
        this.frameMeta = { deviceWidth: ev.deviceWidth, deviceHeight: ev.deviceHeight };
        this.showFrame(ev.data);
        this.fpsCount++;
        break;
      case 'nav':
        this.setUrl(ev.url);
        break;
      case 'loading':
        this.setLoading(ev.loading);
        break;
      case 'closed':
        this.mirrorId.set(null);
        this.clearFrame();
        this.grabMode.set(false);
        break;
      case 'result': {
        const done = this.pending.get(ev.id);
        if (done) { this.pending.delete(ev.id); done(ev.result); break; }
        this.early.set(ev.id, ev.result);
        if (this.early.size > 20) this.early.delete(this.early.keys().next().value as number);
        break;
      }
    }
  }

  /** Loading indicator capped at 30 s: a lost stop event does not leave it on. */
  private setLoading(on: boolean): void {
    if (this.loadingTimer) { clearTimeout(this.loadingTimer); this.loadingTimer = null; }
    this.loading.set(on);
    if (on) this.loadingTimer = setTimeout(() => this.loading.set(false), 30_000);
  }

  /**
   * "Proceed anyway" for the certificate error page: a click forwarded to
   * Chrome's own link does not go through. Certificate errors are ignored on
   * this tab only (the mirror's CDP session, while it stays attached) and the
   * URL that failed is loaded again.
   */
  async proceedUnsafe(): Promise<void> {
    if (!this.mirrorId() || this.proceeding()) return;
    this.proceeding.set(true);
    try {
      const hist = await this.call('Page.getNavigationHistory', {});
      const entry = hist?.entries?.[hist.currentIndex];
      const url: string | undefined = entry?.userTypedURL || entry?.url;
      await this.call('Security.setIgnoreCertificateErrors', { ignore: true });
      this.setLoading(true);
      if (url && !url.startsWith('chrome-error://')) this.send('Page.navigate', { url });
      else this.send('Page.reload', {});
    } catch (e: any) {
      this.error.set(e?.message ?? String(e));
    } finally {
      this.proceeding.set(false);
    }
  }

  private setUrl(url: string): void {
    this.pageUrl.set(url);
    if (!this.urlFocused()) this.urlInput.set(url === 'about:blank' ? '' : url);
    this.urlChange.emit(url);
  }

  private async stopMirror(): Promise<void> {
    const id = this.mirrorId();
    if (!id) return;
    this.mirrorId.set(null);
    try { await this.svc.mirrorStop(id); } catch { /* already gone */ }
  }

  private send(method: string, params?: Record<string, unknown>): void {
    const id = this.mirrorId();
    if (!id) return;
    void this.svc.mirrorSend(id, method, params).catch(() => {});
  }

  /** CDP command with its reply (null on timeout or when the mirror is offline). */
  private async call(method: string, params: Record<string, unknown>, timeoutMs = 5000): Promise<any> {
    const id = this.mirrorId();
    if (!id) return null;
    let cmdId: number;
    try { cmdId = await this.svc.mirrorSend(id, method, params); } catch { return null; }
    if (this.early.has(cmdId)) {
      const v = this.early.get(cmdId);
      this.early.delete(cmdId);
      return v;
    }
    return new Promise((resolve) => {
      const t = setTimeout(() => { this.pending.delete(cmdId); resolve(null); }, timeoutMs);
      this.pending.set(cmdId, (v) => { clearTimeout(t); resolve(v); });
    });
  }

  // Element grab

  // Profiles (accounts): the clean agent profile or a copy of one of the user's Chrome profiles

  readonly profiles = this.svc.profiles;
  readonly profileMenu = signal(false);
  readonly activeProfile = computed(() => {
    const p = this.profiles();
    return p?.profiles.find((x) => x.id === p.active) ?? null;
  });
  /** Chrome profiles not imported yet. */
  readonly importable = computed(() => {
    const p = this.profiles();
    return (p?.chrome ?? []).filter((c) => !p!.profiles.some((x) => x.source === c.dir));
  });

  toggleProfileMenu(): void {
    this.profileMenu.update((open) => !open);
    if (this.profileMenu()) void this.svc.loadProfiles();
  }

  async useProfile(id: string): Promise<void> {
    this.profileMenu.set(false);
    if (id !== this.profiles()?.active) await this.svc.useProfile(id);
  }

  async importProfile(sourceDir: string): Promise<void> {
    this.profileMenu.set(false);
    await this.svc.importChromeProfile(sourceDir);
  }

  importedLabel(p: { importedAt: number | null; cookies: number | null }): string {
    if (!p.importedAt) return '';
    const when = new Date(p.importedAt * 1000).toLocaleDateString();
    return p.cookies ? `${p.cookies} cookies copied ${when}` : `cookies copied ${when}`;
  }

  // Viewport emulation (lasts while this mirror is attached to the tab)

  readonly viewports = VIEWPORTS;
  readonly viewport = signal<string>('auto');

  setViewport(id: string): void {
    this.viewport.set((VIEWPORTS.find((x) => x.id === id) ?? VIEWPORTS[0]).id);
    this.applyViewport();
  }

  /** Page viewport = chosen width (or the pane's) with the pane's proportions: the frame covers the pane exactly. */
  private applyViewport(): void {
    const host = this.mirrorHost?.nativeElement;
    if (!host || !this.mirrorId() || host.clientWidth < 50 || host.clientHeight < 50) return;
    const v = VIEWPORTS.find((x) => x.id === this.viewport()) ?? VIEWPORTS[0];
    const width = v.width || host.clientWidth;
    const height = Math.max(200, Math.round((width * host.clientHeight) / host.clientWidth));
    // Sharp text: as many device pixels as the pane has, within what Chrome renders comfortably.
    const scale = Math.max(1, Math.min(2, (host.clientWidth * (window.devicePixelRatio || 1)) / width));
    this.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: Math.round(scale * 100) / 100, mobile: v.mobile });
  }

  private hostObserver: ResizeObserver | null = null;
  private resizeTimer: ReturnType<typeof setTimeout> | null = null;

  /** Follows the pane: resizing it (or the window) reflows the page instead of leaving bands. */
  private watchHost(): void {
    this.hostObserver?.disconnect();
    const host = this.mirrorHost?.nativeElement;
    if (!host || typeof ResizeObserver === 'undefined') return;
    this.hostObserver = new ResizeObserver(() => {
      if (this.resizeTimer) clearTimeout(this.resizeTimer);
      this.resizeTimer = setTimeout(() => this.applyViewport(), 150);
    });
    this.hostObserver.observe(host);
  }

  toggleGrab(): void {
    if (this.grabMode()) this.cancelGrab();
    else if (this.mirrorId()) { this.grabMode.set(true); this.mirrorHost?.nativeElement.focus(); }
  }

  private cancelGrab(): void {
    this.grabMode.set(false);
    this.send('Runtime.evaluate', { expression: CLEAR_SCRIPT });
  }

  private async pick(p: { x: number; y: number }): Promise<void> {
    if (this.grabbing()) return;
    this.grabbing.set(true);
    try {
      const res = await this.call('Runtime.evaluate', { expression: pickScript(p.x, p.y), returnByValue: true });
      const raw = res?.result?.value;
      if (typeof raw !== 'string') { this.error.set('Could not read the element under the pointer'); return; }
      const g = JSON.parse(raw) as GrabbedElement;
      const pad = 8;
      const w = Math.min(g.rect.width + pad * 2, 2000);
      const h = Math.min(g.rect.height + pad * 2, 2000);
      if (w > 1 && h > 1) {
        const shot = await this.call('Page.captureScreenshot', {
          format: 'png',
          captureBeyondViewport: true,
          clip: { x: Math.max(0, g.rect.x + g.scroll.x - pad), y: Math.max(0, g.rect.y + g.scroll.y - pad), width: w, height: h, scale: 1 },
        });
        if (typeof shot?.data === 'string') g.screenshotBase64 = shot.data;
      }
      this.elementGrabbed.emit(g);
    } catch {
      this.error.set('Could not read the element under the pointer');
    } finally {
      this.grabbing.set(false);
      this.grabMode.set(false);
    }
  }

  // Navigation controls

  navigate(): void {
    const raw = this.urlInput().trim();
    if (!raw) return;
    let url = raw;
    const looksLikeUrl = /^[a-z]+:\/\//i.test(raw) || (/^[\w.-]+\.[a-z]{2,}(\/|$)/i.test(raw) && !raw.includes(' '));
    if (!/^[a-z]+:\/\//i.test(raw)) {
      url = looksLikeUrl ? `https://${raw}` : `https://www.google.com/search?q=${encodeURIComponent(raw)}`;
    }
    this.setLoading(true);
    this.send('Page.navigate', { url });
    this.urlFocused.set(false);
    this.mirrorHost?.nativeElement.focus();
  }

  goBack(): void { this.send('Runtime.evaluate', { expression: 'history.back()' }); }
  goForward(): void { this.send('Runtime.evaluate', { expression: 'history.forward()' }); }
  reload(): void { this.setLoading(true); this.send('Page.reload', {}); }

  // Input forwarding

  private mods(ev: MouseEvent | KeyboardEvent): number {
    return (ev.altKey ? MOD_ALT : 0) | (ev.ctrlKey ? MOD_CTRL : 0) | (ev.metaKey ? MOD_META : 0) | (ev.shiftKey ? MOD_SHIFT : 0);
  }

  /** Viewport CSS coords: the <img> fills the pane width, so its rect maps 1:1. */
  private toPage(ev: MouseEvent): { x: number; y: number } | null {
    const img = this.mirrorImg?.nativeElement;
    if (!img || !this.frameMeta.deviceWidth) return null;
    const r = img.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return null;
    return {
      x: Math.round(((ev.clientX - r.left) / r.width) * this.frameMeta.deviceWidth),
      y: Math.round(((ev.clientY - r.top) / r.height) * this.frameMeta.deviceHeight),
    };
  }

  private cdpButton(ev: MouseEvent): string {
    return ev.button === 1 ? 'middle' : ev.button === 2 ? 'right' : 'left';
  }

  onMouseMove(ev: MouseEvent): void {
    const p = this.toPage(ev);
    if (!p) return;
    this.pendingMove = { ...p, mods: this.mods(ev) };
    if (this.moveRaf) return;
    this.moveRaf = requestAnimationFrame(() => {
      this.moveRaf = 0;
      const m = this.pendingMove;
      this.pendingMove = null;
      if (m && this.grabMode()) this.send('Runtime.evaluate', { expression: hoverScript(m.x, m.y) });
      else if (m) this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: m.x, y: m.y, modifiers: m.mods });
    });
  }

  onMouseDown(ev: MouseEvent): void {
    ev.preventDefault();
    this.mirrorHost?.nativeElement.focus();
    const p = this.toPage(ev);
    if (!p) return;
    if (this.grabMode()) { void this.pick(p); return; }
    this.send('Input.dispatchMouseEvent', {
      type: 'mousePressed', ...p, button: this.cdpButton(ev), clickCount: ev.detail || 1, modifiers: this.mods(ev),
    });
  }

  onMouseUp(ev: MouseEvent): void {
    if (this.grabMode() || this.grabbing()) return;
    const p = this.toPage(ev);
    if (!p) return;
    this.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', ...p, button: this.cdpButton(ev), clickCount: ev.detail || 1, modifiers: this.mods(ev),
    });
  }

  onWheel(ev: WheelEvent): void {
    ev.preventDefault();
    const p = this.toPage(ev);
    if (!p) return;
    this.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel', ...p, deltaX: Math.round(ev.deltaX), deltaY: Math.round(ev.deltaY), modifiers: this.mods(ev),
    });
  }

  onContextMenu(ev: MouseEvent): void { ev.preventDefault(); }

  onKey(ev: KeyboardEvent): void {
    if (!this.mirrorId()) return;
    if (this.grabMode()) {
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.type === 'keydown' && ev.key === 'Escape') this.cancelGrab();
      return;
    }
    // Let the app keep its own global shortcuts (Cmd+R reload, Cmd+Q…).
    if (ev.metaKey && !['c', 'v', 'x', 'a', 'z'].includes(ev.key.toLowerCase())) return;
    ev.preventDefault();
    ev.stopPropagation();
    const down = ev.type === 'keydown';
    const printable = ev.key.length === 1 && !ev.ctrlKey && !ev.metaKey && !ev.altKey;
    const text = ev.key === 'Enter' ? '\r' : printable ? ev.key : undefined;
    const params: Record<string, unknown> = {
      type: down ? (text ? 'keyDown' : 'rawKeyDown') : 'keyUp',
      key: ev.key,
      code: ev.code,
      windowsVirtualKeyCode: ev.keyCode,
      nativeVirtualKeyCode: ev.keyCode,
      modifiers: this.mods(ev),
      autoRepeat: ev.repeat,
    };
    if (down && text) { params['text'] = text; params['unmodifiedText'] = text; }
    // Cmd/Ctrl shortcuts (copy/paste/select-all) travel as editing commands.
    if (down && (ev.metaKey || ev.ctrlKey)) {
      const cmd = { c: 'Copy', v: 'Paste', x: 'Cut', a: 'SelectAll', z: ev.shiftKey ? 'Redo' : 'Undo' }[ev.key.toLowerCase()];
      if (cmd) params['commands'] = [cmd];
    }
    this.send('Input.dispatchKeyEvent', params);
  }


  trackTarget(_i: number, t: ChromeTarget): string { return t.id; }

  shortTitle(t: ChromeTarget): string {
    const s = (t.title || t.url || this.translate.instant('BROWSER_PAGE.New tab')).trim();
    return s.length > 28 ? `${s.slice(0, 26)}…` : s;
  }
}
