import { AfterViewInit, Component, DestroyRef, ElementRef, NgZone, effect, inject, input, output, viewChild } from '@angular/core';
import { PanelMessage, PanelRateLimiter, buildPanelDocument, buildWrapperDocument, validatePanelMessage } from './plugin-html-panel';

/**
 * Draws the HTML panel of a `ui: "html"` plugin page (see plugin-html-panel.ts for the security
 * model). It gets the HTML once and the model on every change; only validated messages go back to the parent.
 * The parent decides what to do: forward the event to the plugin, open one of the user's sessions, copy a choice.
 */
@Component({
  selector: 'app-plugin-html-panel',
  standalone: true,
  template: `<div class="php-frame" #host></div>`,
  styles: [`
    :host { display: block; min-height: 0; }
    .php-frame { position: relative; width: 100%; height: 100%; min-height: 320px; border: 1px solid var(--pp-border, rgba(127,127,127,.25));
      border-radius: var(--po-radius-lg, 12px); overflow: hidden; background: transparent; }
    .php-frame ::ng-deep iframe { display: block; width: 100%; height: 100%; border: 0; background: transparent; }
  `],
})
export class PluginHtmlPanelComponent implements AfterViewInit {
  private zone = inject(NgZone);
  private el = inject(ElementRef<HTMLElement>);
  private destroyRef = inject(DestroyRef);

  readonly html = input.required<string>();
  readonly model = input<unknown>(null);
  /** Plugin name, for the iframe's accessible title. */
  readonly title = input<string>('Plugin panel');
  readonly message = output<Exclude<PanelMessage, { type: 'promptops:ready' }>>();

  private readonly host = viewChild.required<ElementRef<HTMLDivElement>>('host');
  private wrapper: HTMLIFrameElement | null = null;
  private ready = false;
  private limiter = new PanelRateLimiter();
  private mountedHtml: string | null = null;

  constructor() {
    // New model → to the panel, if it is already listening.
    effect(() => {
      const model = this.model();
      if (this.ready) this.post(model);
    });
    // New HTML (reopened from the Studio) → mounted again from scratch.
    effect(() => {
      const html = this.html();
      if (this.wrapper && html !== this.mountedHtml) this.mount(html);
    });
  }

  ngAfterViewInit(): void {
    this.mount(this.html());
    const onMessage = (e: MessageEvent) => {
      // Only from OUR wrapper: the panel cannot write here directly (top/parent.parent).
      if (!this.wrapper || e.source !== this.wrapper.contentWindow) return;
      if (!this.limiter.allow()) return;
      const msg = validatePanelMessage(e.data);
      if (!msg) return;
      this.zone.run(() => {
        if (msg.type === 'promptops:ready') {
          this.ready = true;
          this.post(this.model());
        } else {
          this.message.emit(msg);
        }
      });
    };
    this.zone.runOutsideAngular(() => window.addEventListener('message', onMessage));

    // The app theme changes without a reload: the panel gets it with the model.
    const themeWatch = new MutationObserver(() => this.ready && this.post(this.model()));
    themeWatch.observe(document.documentElement, { attributes: true, attributeFilter: ['data-bs-theme'] });

    // Full height: from the panel's top edge to the bottom of the window.
    const fit = () => {
      const top = this.el.nativeElement.getBoundingClientRect().top;
      this.el.nativeElement.style.height = `${Math.max(320, Math.floor(window.innerHeight - top - 16))}px`;
    };
    fit();
    const resize = new ResizeObserver(fit);
    resize.observe(document.body);
    window.addEventListener('resize', fit);
    const settle = setTimeout(fit, 300);

    this.destroyRef.onDestroy(() => {
      window.removeEventListener('message', onMessage);
      window.removeEventListener('resize', fit);
      themeWatch.disconnect();
      resize.disconnect();
      clearTimeout(settle);
      this.wrapper?.remove();
      this.wrapper = null;
    });
  }

  private mount(html: string): void {
    this.wrapper?.remove();
    this.ready = false;
    this.mountedHtml = html;
    const f = document.createElement('iframe');
    // `sandbox` BEFORE srcdoc and before insertion in the DOM: the document is born isolated.
    f.setAttribute('sandbox', 'allow-scripts');
    f.setAttribute('referrerpolicy', 'no-referrer');
    f.setAttribute('title', this.title());
    f.srcdoc = buildWrapperDocument(buildPanelDocument(html), this.title());
    this.host().nativeElement.appendChild(f);
    this.wrapper = f;
  }

  private post(model: unknown): void {
    const theme = document.documentElement.getAttribute('data-bs-theme') === 'light' ? 'light' : 'dark';
    const reducedMotion = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.wrapper?.contentWindow?.postMessage({ type: 'promptops:model', model, theme, reducedMotion }, '*');
  }
}
