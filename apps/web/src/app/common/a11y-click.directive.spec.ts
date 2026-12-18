import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { A11yClickDirective } from './a11y-click.directive';

@Component({
  standalone: true,
  imports: [A11yClickDirective],
  template: `
    <div id="row" appA11yClick [a11yDisabled]="disabled()" (click)="clicks = clicks + 1">
      <input id="inner" />
    </div>
    <span id="tab" appA11yClick a11yRole="tab" (click)="clicks = clicks + 1"></span>
  `,
})
class HostComponent {
  clicks = 0;
  disabled = signal(false);
}

describe('A11yClickDirective', () => {
  function setup() {
    const fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    return { fixture, row: root.querySelector('#row') as HTMLElement, inner: root.querySelector('#inner') as HTMLElement, tab: root.querySelector('#tab') as HTMLElement };
  }

  function press(el: HTMLElement, key: string): KeyboardEvent {
    const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    el.dispatchEvent(ev);
    return ev;
  }

  beforeEach(() => TestBed.configureTestingModule({ imports: [HostComponent] }));

  it('makes the host a focusable button', () => {
    const { row, tab } = setup();
    expect(row.getAttribute('role')).toBe('button');
    expect(row.getAttribute('tabindex')).toBe('0');
    expect(tab.getAttribute('role')).toBe('tab');
  });

  it('runs the click handler on Enter and Space', () => {
    const { fixture, row } = setup();
    const enter = press(row, 'Enter');
    press(row, ' ');
    expect(fixture.componentInstance.clicks).toBe(2);
    expect(enter.defaultPrevented).toBeTrue();
  });

  it('ignores keys typed inside a child control', () => {
    const { fixture, inner } = setup();
    const ev = press(inner, 'Enter');
    press(inner, ' ');
    expect(fixture.componentInstance.clicks).toBe(0);
    expect(ev.defaultPrevented).toBeFalse();
  });

  it('ignores other keys', () => {
    const { fixture, row } = setup();
    press(row, 'a');
    press(row, 'Tab');
    expect(fixture.componentInstance.clicks).toBe(0);
  });

  it('does nothing while disabled and leaves the tab order', () => {
    const { fixture, row } = setup();
    fixture.componentInstance.disabled.set(true);
    fixture.detectChanges();
    press(row, 'Enter');
    expect(fixture.componentInstance.clicks).toBe(0);
    expect(row.getAttribute('tabindex')).toBe('-1');
    expect(row.getAttribute('aria-disabled')).toBe('true');
  });
});
