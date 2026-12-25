import {
  AfterViewInit, ApplicationRef, ComponentRef, Directive, ElementRef, EnvironmentInjector, EventEmitter, Input,
  OnChanges, OnDestroy, Output, SimpleChanges, Type, ChangeDetectionStrategy, createComponent, inject, Component,
} from '@angular/core';
import { SessionTerminalComponent } from '../session-terminal/session-terminal.component';
import { SubAgentTerminalComponent } from '../sub-agent-terminal/sub-agent-terminal.component';
import { SubAgentService } from '../services/sub-agent.service';
import { LiveTerminalPool, ParkableTerminal } from './live-terminal-pool.service';

/** The outgoing frame never stays longer than this. */
const SWAP_CAP_MS = 1_500;

type Inner = ParkableTerminal & {
  escapePressed: EventEmitter<void>;
  openFileRequest: EventEmitter<string>;
  focus(): void;
  refit(): void;
};

interface Mounted<T> { ref: ComponentRef<T>; key: string; session: string; subs: { unsubscribe(): void }[] }

const HOST_STYLES = ':host { display: block; position: relative; width: 100%; height: 100%; background: #10121a; }';

/**
 * Place of a terminal in the view. The real terminal lives in LiveTerminalPool:
 * this takes the parked one back, or creates a new one while keeping the previous
 * one on screen until the new one is drawn (no black flash).
 */
@Directive()
abstract class LiveTerminalHost<T extends Inner> implements AfterViewInit, OnChanges, OnDestroy {
  @Input() expanded = false;
  @Output() escapePressed = new EventEmitter<void>();
  @Output() openFileRequest = new EventEmitter<string>();

  private readonly pool = inject(LiveTerminalPool);
  private readonly appRef = inject(ApplicationRef);
  private readonly env = inject(EnvironmentInjector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private current: Mounted<T> | null = null;
  private outgoing: Mounted<T> | null = null;
  private swapTimer: ReturnType<typeof setTimeout> | null = null;
  private ready = false;

  protected abstract readonly type: Type<T>;
  protected abstract key(): string;
  protected abstract session(): string;
  protected abstract inputs(): Record<string, unknown>;

  protected get inner(): T | null { return this.current?.ref.instance ?? null; }

  focus(): void { this.inner?.focus(); }
  refit(): void { this.inner?.refit(); }

  ngAfterViewInit(): void {
    this.ready = true;
    this.show();
  }

  ngOnChanges(_changes: SimpleChanges): void {
    if (!this.ready) return;
    if (this.current?.key !== this.key()) this.show();
    else this.applyInputs(this.current.ref);
  }

  ngOnDestroy(): void {
    this.finishSwap();
    if (this.current) this.release(this.current);
    this.current = null;
  }

  private show(): void {
    this.finishSwap();
    const previous = this.current;
    const key = this.key();
    if (!this.reuse(key)) {
      this.mount(this.create(), key);
      if (previous) { this.holdFrame(previous); return; }
    }
    if (previous) this.release(previous);
  }

  private reuse(key: string): boolean {
    const ref = this.pool.take(key) as ComponentRef<T> | null;
    if (!ref) return false;
    this.mount(ref, key);
    if (ref.instance.unpark()) return true;
    this.unmount(this.current!);
    ref.destroy();
    return false;
  }

  private create(): ComponentRef<T> {
    return createComponent(this.type, { environmentInjector: this.env });
  }

  private mount(ref: ComponentRef<T>, key: string): void {
    this.applyInputs(ref);
    this.host.appendChild(ref.location.nativeElement);
    this.appRef.attachView(ref.hostView);
    this.current = {
      ref, key, session: this.session(),
      subs: [
        ref.instance.escapePressed.subscribe(() => this.escapePressed.emit()),
        ref.instance.openFileRequest.subscribe((path) => this.openFileRequest.emit(path)),
      ],
    };
    ref.changeDetectorRef.detectChanges();
  }

  private applyInputs(ref: ComponentRef<T>): void {
    for (const [name, value] of Object.entries(this.inputs())) ref.setInput(name, value);
  }

  private holdFrame(previous: Mounted<T>): void {
    const el = previous.ref.location.nativeElement as HTMLElement;
    el.inert = true;
    Object.assign(el.style, { position: 'absolute', inset: '0', zIndex: '1' });
    this.outgoing = previous;
    this.current!.ref.instance.onPainted = () => this.finishSwap();
    this.swapTimer = setTimeout(() => this.finishSwap(), SWAP_CAP_MS);
  }

  private finishSwap(): void {
    if (this.swapTimer) { clearTimeout(this.swapTimer); this.swapTimer = null; }
    if (this.current) this.current.ref.instance.onPainted = null;
    const out = this.outgoing;
    this.outgoing = null;
    if (!out) return;
    const el = out.ref.location.nativeElement as HTMLElement;
    el.inert = false;
    Object.assign(el.style, { position: '', inset: '', zIndex: '' });
    this.release(out);
  }

  private release(m: Mounted<T>): void {
    this.unmount(m);
    this.pool.put(m.key, m.session, m.ref);
  }

  private unmount(m: Mounted<T>): void {
    for (const s of m.subs) s.unsubscribe();
    this.appRef.detachView(m.ref.hostView);
    (m.ref.location.nativeElement as HTMLElement).remove();
  }
}

@Component({ selector: 'app-live-session-terminal', standalone: true, template: '', styles: HOST_STYLES, changeDetection: ChangeDetectionStrategy.Eager })
export class LiveSessionTerminalComponent extends LiveTerminalHost<SessionTerminalComponent> {
  @Input({ required: true }) sessionId!: string;
  @Input() workspacePath?: string | null;
  protected readonly type = SessionTerminalComponent;
  protected key(): string { return `session:${this.sessionId}`; }
  protected session(): string { return this.sessionId; }
  protected inputs(): Record<string, unknown> {
    return { sessionId: this.sessionId, workspacePath: this.workspacePath, expanded: this.expanded };
  }
  get containerEl(): HTMLElement | undefined { return this.inner?.containerEl; }
  resyncAfterWake(): void { this.inner?.resyncAfterWake(); }
}

@Component({ selector: 'app-live-sub-agent-terminal', standalone: true, template: '', styles: HOST_STYLES, changeDetection: ChangeDetectionStrategy.Eager })
export class LiveSubAgentTerminalComponent extends LiveTerminalHost<SubAgentTerminalComponent> {
  @Input({ required: true }) subAgentId!: string;
  private readonly agents = inject(SubAgentService);
  protected readonly type = SubAgentTerminalComponent;
  protected key(): string { return `sa:${this.subAgentId}`; }
  protected session(): string {
    return this.agents.activeSubAgents().find((a) => a.id === this.subAgentId)?.parentSessionId ?? '';
  }
  protected inputs(): Record<string, unknown> {
    return { subAgentId: this.subAgentId, expanded: this.expanded };
  }
  get containerRef(): ElementRef<HTMLDivElement> | undefined { return this.inner?.containerRef; }
}
