import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TooltipDirective } from './tooltip.directive';

@Component({
  standalone: true,
  imports: [TooltipDirective],
  template: `
    <button id="icon" [appTooltip]="tip()"><i class="ti ti-x"></i></button>
    <button id="text" appTooltip="Hint">Save</button>
    <button id="own" appTooltip="Hint" aria-label="Close dialog"></button>
    <button id="bound" [appTooltip]="tip()" [attr.aria-label]="bound()"></button>
  `,
})
class HostComponent {
  tip = signal('Close');
  bound = signal<string | null>('From template');
}

describe('TooltipDirective accessible name', () => {
  beforeEach(() => TestBed.configureTestingModule({ imports: [HostComponent] }));

  function setup() {
    const fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    const q = (id: string) => (fixture.nativeElement as HTMLElement).querySelector(`#${id}`) as HTMLElement;
    return { fixture, q };
  }

  it('names an icon-only button with the tooltip text and follows changes', () => {
    const { fixture, q } = setup();
    expect(q('icon').getAttribute('aria-label')).toBe('Close');
    fixture.componentInstance.tip.set('Dismiss');
    fixture.detectChanges();
    expect(q('icon').getAttribute('aria-label')).toBe('Dismiss');
    fixture.componentInstance.tip.set('');
    fixture.detectChanges();
    expect(q('icon').hasAttribute('aria-label')).toBeFalse();
  });

  it('leaves buttons with visible text alone', () => {
    const { q } = setup();
    expect(q('text').hasAttribute('aria-label')).toBeFalse();
  });

  it('never overrides an aria-label from the template', () => {
    const { fixture, q } = setup();
    expect(q('own').getAttribute('aria-label')).toBe('Close dialog');
    expect(q('bound').getAttribute('aria-label')).toBe('From template');
    fixture.componentInstance.tip.set('Other');
    fixture.detectChanges();
    expect(q('bound').getAttribute('aria-label')).toBe('From template');
  });
});
