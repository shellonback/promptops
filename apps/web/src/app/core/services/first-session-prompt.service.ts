import { Injectable, inject, signal } from '@angular/core';
import { Store } from '@ngrx/store';
import { NgbModal } from '@ng-bootstrap/ng-bootstrap';
import { User } from '@core/models/user';
import { setCurrentUser } from '@/store/authentication/authentication.actions';
import { getUser } from '@/store/authentication/authentication.selector';
import { SpawnSelectionService } from '../../views/admin-core/sessions/services/spawn-selection.service';
import { FirstSessionModalComponent } from '../../views/admin-core/onboarding/first-session-modal/first-session-modal.component';

/**
 * Decides whether the "first session" modal should open and owns the
 * one-shot display logic. Triggers when:
 *   - the user has completed onboarding (guests skip it: asked right after login)
 *   - no preferred_provider has been set
 *   - the modal has not already been shown in the current app session
 *
 * The flag is in-memory only: a restart will re-evaluate eligibility.
 * If the user picks "later" we still flip the flag so they aren't
 * interrupted twice in the same session.
 */
@Injectable({ providedIn: 'root' })
export class FirstSessionPromptService {
  private readonly modalService = inject(NgbModal);
  private readonly store = inject(Store);
  private readonly spawnSelection = inject(SpawnSelectionService);
  /** User already asked in this app session: another account is asked again. */
  private shownFor: string | null = null;
  private readonly _open = signal(false);

  /** True while the modal is up: the Sessions guide waits for it to close. */
  readonly open = this._open.asReadonly();

  shouldShowFor(user: User | null | undefined): boolean {
    if (!user) return false;
    if (this.shownFor === String(user.id)) return false;
    if (!user.onboarding_completed_at && !user.is_guest) return false;
    if (user.preferred_provider) return false;
    return true;
  }

  async openIfEligible(user: User | null | undefined): Promise<void> {
    if (!user || !this.shouldShowFor(user)) return;
    this.shownFor = String(user.id);
    this._open.set(true);
    const ref = this.modalService.open(FirstSessionModalComponent, {
      centered: true,
      backdrop: 'static',
      keyboard: false,
      windowClass: 'first-session-modal-window',
    });
    try {
      const { provider } = await ref.result;
      if (provider) this.applyChoice(user, provider);
    } catch { /* dismissed — still considered shown for this app session */ }
    finally { this._open.set(false); }
  }

  /** Use the pick right away: the spawn input and the new-session modal read
   *  these, not the backend, and a previous account's pick must not win. */
  private applyChoice(asked: User, provider: string): void {
    this.spawnSelection.setProvider(provider);
    const current = this.store.selectSignal(getUser)();
    if (current?.id !== asked.id) return;
    this.store.dispatch(setCurrentUser({ user: { ...current, preferred_provider: provider } }));
  }

  /** Useful for tests / explicit re-trigger after logout. */
  reset(): void {
    this.shownFor = null;
  }
}
