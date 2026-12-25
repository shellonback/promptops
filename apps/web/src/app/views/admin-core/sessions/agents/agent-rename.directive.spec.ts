import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AgentRenameDirective } from './agent-rename.directive';
import { SubAgentService } from '../services/sub-agent.service';

@Component({ imports: [AgentRenameDirective], template: `<span [appAgentRename]="agent">{{ agent.title }}</span>` })
class HostComponent {
  agent: any = { id: 'a1', role: 'custom', title: 'review' };
}

describe('AgentRenameDirective', () => {
  let rename: jasmine.Spy;
  const field = () => document.body.querySelector<HTMLInputElement>('body > input[aria-label="review"]');

  function open(canRename = true): HTMLInputElement | null {
    rename = jasmine.createSpy('rename').and.resolveTo();
    TestBed.configureTestingModule({
      imports: [HostComponent],
      providers: [{ provide: SubAgentService, useValue: { canRename, rename } }],
    });
    const fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    fixture.nativeElement.querySelector('span').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    return field();
  }
  const press = (el: HTMLInputElement, key: string) =>
    el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));

  it('Enter saves the trimmed name', () => {
    const el = open()!;
    el.value = '  API  ';
    press(el, 'Enter');
    expect(rename).toHaveBeenCalledOnceWith(jasmine.objectContaining({ id: 'a1' }), 'API');
    expect(field()).toBeNull();
  });

  it('Esc cancels and an empty name does not save', () => {
    const el = open()!;
    el.value = 'altro';
    press(el, 'Escape');
    expect(rename).not.toHaveBeenCalled();
    expect(field()).toBeNull();
  });

  it('does not open the field when the bridge lacks the command', () => {
    expect(open(false)).toBeNull();
  });
});
