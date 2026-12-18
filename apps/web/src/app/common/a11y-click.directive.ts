import { Directive, ElementRef, Input, booleanAttribute } from '@angular/core';

/**
 * Keyboard access for a clickable element that cannot be a native <button>
 * (a row or card holding other controls, a drag handle, a list item).
 *
 * Adds role="button" and tabindex="0", and turns Enter/Space into the
 * element's own click, so the existing (click) handler runs unchanged.
 * Keys pressed inside a child control (an input, a nested button) are
 * ignored: the event must target the host itself.
 *
 * Usage: <div class="row" appA11yClick (click)="open(row)">…</div>
 * Optional: [a11yRole]="'tab'" for another role, [a11yDisabled]="busy".
 */
@Directive({
  selector: '[appA11yClick]',
  standalone: true,
  host: {
    '[attr.role]': 'a11yRole',
    '[attr.tabindex]': 'a11yDisabled ? -1 : 0',
    '[attr.aria-disabled]': 'a11yDisabled ? "true" : null',
    '(keydown)': 'onKeydown($event)',
  },
})
export class A11yClickDirective {
  @Input() a11yRole = 'button';
  @Input({ transform: booleanAttribute }) a11yDisabled = false;

  constructor(private readonly el: ElementRef<HTMLElement>) {}

  onKeydown(event: KeyboardEvent): void {
    if (this.a11yDisabled) return;
    if (event.target !== this.el.nativeElement) return;
    if (event.key !== 'Enter' && event.key !== ' ' && event.key !== 'Spacebar') return;
    if (event.repeat || event.isComposing) return;
    event.preventDefault();
    this.el.nativeElement.click();
  }
}
