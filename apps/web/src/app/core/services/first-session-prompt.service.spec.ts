import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { NgbModal } from '@ng-bootstrap/ng-bootstrap';
import { Store } from '@ngrx/store';
import { FirstSessionPromptService } from './first-session-prompt.service';
import { SpawnSelectionService } from '../../views/admin-core/sessions/services/spawn-selection.service';

describe('FirstSessionPromptService', () => {
  const guest = { id: 7, is_guest: true } as any;
  let close: (v: unknown) => void;
  let dispatched: any[];
  let picked: string[];
  let service: FirstSessionPromptService;

  beforeEach(() => {
    dispatched = [];
    picked = [];
    TestBed.configureTestingModule({
      providers: [
        { provide: NgbModal, useValue: { open: () => ({ result: new Promise((r) => (close = r)) }) } },
        { provide: Store, useValue: { selectSignal: () => signal(guest), dispatch: (a: any) => dispatched.push(a) } },
        { provide: SpawnSelectionService, useValue: { setProvider: (p: string) => picked.push(p) } },
      ],
    });
    service = TestBed.inject(FirstSessionPromptService);
  });

  it('asks for the provider, stays open until one is chosen and applies the choice right away', async () => {
    const done = service.openIfEligible(guest);
    expect(service.open()).toBe(true);
    close({ choice: 'local', provider: 'opencode' });
    await done;
    expect(service.open()).toBe(false);
    expect(picked).toEqual(['opencode']);
    expect(dispatched[0].user.preferred_provider).toBe('opencode');
    expect(service.shouldShowFor(guest)).toBe(false);
    expect(service.shouldShowFor({ id: 8, is_guest: true } as any)).toBe(true);
  });

  it('"later" does not change the provider', async () => {
    const done = service.openIfEligible(guest);
    close({ choice: 'later', provider: null });
    await done;
    expect(service.open()).toBe(false);
    expect(picked).toEqual([]);
    expect(dispatched).toEqual([]);
  });

  it('does not ask before onboarding is done or when a provider is already set', () => {
    expect(service.shouldShowFor({ id: 1 } as any)).toBe(false);
    expect(service.shouldShowFor({ ...guest, preferred_provider: 'codex' })).toBe(false);
  });
});
