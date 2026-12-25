import { Directive, ElementRef, HostBinding, HostListener, OnDestroy, inject, input } from '@angular/core';
import { SubAgentService, type SubAgent } from '../services/sub-agent.service';

/** The clicks that open the editor can move the focus to the terminal shortly after. */
const FOCUS_GRACE_MS = 500;

/**
 * Double click on an agent name → rename in place.
 *
 * The field lives in the body, above the name: names sit inside tabs, buttons and
 * drag handles, which would grab space, Enter and the pointer.
 * Enter or a click outside confirms, Esc cancels.
 */
@Directive({ selector: '[appAgentRename]' })
export class AgentRenameDirective implements OnDestroy {
  readonly agent = input.required<SubAgent>({ alias: 'appAgentRename' });

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly subAgents = inject(SubAgentService);
  private close: (() => void) | null = null;

  @HostBinding('style.cursor') get cursor(): string | null {
    return this.subAgents.canRename ? 'text' : null;
  }

  @HostListener('dblclick', ['$event'])
  open(event: Event): void {
    if (!this.subAgents.canRename || this.close) return;
    event.preventDefault();
    event.stopPropagation();

    const agent = this.agent();
    const rect = this.host.getBoundingClientRect();
    const style = getComputedStyle(this.host);
    const width = Math.min(Math.max(rect.width + 16, 160), window.innerWidth - 16);
    const field = document.createElement('input');
    field.type = 'text';
    field.value = agent.title;
    field.maxLength = 200;
    field.spellcheck = false;
    field.setAttribute('aria-label', agent.title);
    Object.assign(field.style, {
      position: 'fixed',
      zIndex: '10000',
      left: `${Math.max(8, Math.min(rect.left - 6, window.innerWidth - width - 8))}px`,
      top: `${rect.top + rect.height / 2 - 12}px`,
      width: `${width}px`,
      height: '24px',
      padding: '0 6px',
      font: style.font,
      color: 'var(--po-text-primary)',
      background: 'var(--po-bg-2)',
      border: '1px solid var(--po-accent)',
      borderRadius: '4px',
      outline: 'none',
    });

    const openedAt = Date.now();
    let done = false;
    const finish = (save: boolean) => {
      if (done) return;
      done = true;
      this.close = null;
      const title = field.value.trim();
      field.remove();
      if (save && title && title !== agent.title) void this.subAgents.rename(agent, title);
    };
    this.close = () => finish(false);

    field.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.isComposing) return;
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
    field.addEventListener('blur', () => {
      if (done) return;
      if (Date.now() - openedAt < FOCUS_GRACE_MS) {
        setTimeout(() => { if (!done) field.focus(); });
        return;
      }
      finish(true);
    });

    document.body.appendChild(field);
    field.focus();
    field.select();
  }

  ngOnDestroy(): void {
    this.close?.();
  }
}
