import { ChangeDetectionStrategy, Component, CUSTOM_ELEMENTS_SCHEMA, input, output } from '@angular/core';
import { TranslateModule } from '@ngx-translate/core';
import { RestoreNotice } from '../services/ui-restore-point';

/**
 * Avviso di ripristino parziale: l'app è ripartita ma qualcosa non è tornato
 * com'era (elenco non caricato, sessione aperta non trovata, stato locale
 * illeggibile…). Non blocca nulla: si legge, si riprova o si chiude.
 */
@Component({
  selector: 'app-restore-notice',
  standalone: true,
  imports: [TranslateModule],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (notices().length > 0) {
      <div class="restore-notice" role="status" aria-live="polite">
        <iconify-icon class="restore-notice-icon" icon="lucide:triangle-alert" width="18"></iconify-icon>
        <div class="restore-notice-body">
          <div class="restore-notice-title">{{ 'SESSIONS.Restore_Notice_Title' | translate }}</div>
          <ul class="restore-notice-list">
            @for (n of notices(); track n.kind) {
              <li>{{ keyOf(n) | translate: { detail: n.detail ?? '' } }}</li>
            }
          </ul>
        </div>
        <button type="button" class="btn btn-sm btn-outline-secondary" (click)="retry.emit()" [disabled]="retrying()">
          {{ 'SESSIONS.Load_Failed_Retry' | translate }}
        </button>
        <button type="button" class="restore-notice-close" (click)="dismiss.emit()"
                [attr.aria-label]="'SESSIONS.Restore_Notice_Dismiss' | translate">
          <iconify-icon icon="lucide:circle-x" width="18"></iconify-icon>
        </button>
      </div>
    }
  `,
  styles: [`
    .restore-notice {
      position: fixed;
      top: 12px;
      left: 50%;
      transform: translateX(-50%);
      z-index: 1040;
      display: flex;
      align-items: flex-start;
      gap: 10px;
      width: max-content;
      max-width: min(560px, calc(100vw - 24px));
      padding: 10px 12px;
      border-radius: 10px;
      border: 1px solid var(--po-warning, #d29922);
      background: var(--promptops-body-bg, #fff);
      color: var(--promptops-body-color, #1f2328);
      font-size: 13px;
    }
    .restore-notice-icon { color: var(--po-warning, #d29922); flex: none; margin-top: 1px; }
    .restore-notice-body { min-width: 0; flex: 1; }
    .restore-notice-title { font-weight: 600; }
    .restore-notice-list {
      margin: 2px 0 0;
      padding-left: 16px;
      color: var(--po-text-secondary, #656d76);
    }
    .restore-notice-list li { overflow-wrap: anywhere; }
    .restore-notice-close {
      flex: none;
      border: 0;
      background: none;
      padding: 2px;
      line-height: 0;
      color: var(--po-text-secondary, #656d76);
      cursor: pointer;
    }
    .restore-notice-close:hover { color: var(--promptops-body-color, #1f2328); }
    .btn { flex: none; }
  `],
})
export class RestoreNoticeComponent {
  notices = input<RestoreNotice[]>([]);
  retrying = input(false);
  retry = output<void>();
  dismiss = output<void>();

  keyOf(notice: RestoreNotice): string {
    return 'SESSIONS.Restore_Notice_' + notice.kind.replace(/-/g, '_');
  }
}
