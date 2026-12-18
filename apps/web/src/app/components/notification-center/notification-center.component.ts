import { Component, Input, inject, ChangeDetectionStrategy } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterModule } from '@angular/router';
import { NgbDropdownModule } from '@ng-bootstrap/ng-bootstrap';
import { TranslateModule } from '@ngx-translate/core';
import { A11yClickDirective } from '@common/a11y-click.directive';
import {
  NotificationCenterService,
  UnifiedNotification,
} from '@core/services/notification-center.service';

@Component({
  selector: 'app-notification-center',
  standalone: true,
  imports: [
    CommonModule,
    RouterModule,
    NgbDropdownModule,
    TranslateModule,
    A11yClickDirective,
  ],
  styles: `
    /* ═══════════════════════════════════════════════
       Bell button
       ═══════════════════════════════════════════════ */
    .nc-badge {
      position: absolute;
      top: -3px;
      inset-inline-end: -7px;
      min-width: 18px;
      height: 18px;
      padding: 0 5px;
      border-radius: 9px;
      background: var(--po-error);
      color: #fff;
      font-size: 0.58rem;
      font-weight: 700;
      line-height: 18px;
      text-align: center;
      pointer-events: none;
    }

    /* ═══════════════════════════════════════════════
       Dropdown panel
       ═══════════════════════════════════════════════ */
    .nc-dropdown {
      width: 420px;
      max-width: 96vw;
      border-radius: 16px;
      overflow: hidden;
      background: var(--po-bg-3);
      border: 1px solid rgba(0, 0, 0, 0.06);
      box-shadow:
        0 4px 6px -1px rgba(0, 0, 0, 0.05),
        0 20px 50px -12px rgba(0, 0, 0, 0.15);
    }
    :host-context([data-bs-theme="dark"]) .nc-dropdown {
      background: var(--po-bg-3);
      border-color: rgba(255, 255, 255, 0.06);
      box-shadow:
        0 4px 6px -1px rgba(0, 0, 0, 0.15),
        0 20px 50px -12px rgba(0, 0, 0, 0.5);
    }

    /* ═══════════════════════════════════════════════
       Header
       ═══════════════════════════════════════════════ */
    .nc-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 16px 20px 14px;
      border-bottom: 1px solid rgba(0, 0, 0, 0.05);
    }
    :host-context([data-bs-theme="dark"]) .nc-header {
      border-bottom-color: rgba(255, 255, 255, 0.05);
    }
    .nc-header-title {
      font-size: 0.92rem;
      font-weight: 700;
      margin: 0;
      display: flex;
      align-items: center;
      gap: 0.5rem;
      letter-spacing: -0.01em;
    }
    .nc-header-count {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 22px;
      height: 22px;
      padding: 0 7px;
      border-radius: 11px;
      font-size: 0.65rem;
      font-weight: 700;
      background: var(--po-accent-muted-bg);
      color: var(--po-accent-text);
    }
    .nc-mark-btn {
      font-size: 0.73rem;
      font-weight: 600;
      color: var(--po-accent-text);
      background: rgba(99, 102, 241, 0.06);
      border: none;
      border-radius: 8px;
      padding: 5px 10px;
      cursor: pointer;
      transition: all 0.15s ease;
      display: flex;
      align-items: center;
      gap: 0.3rem;
    }
    .nc-mark-btn:hover {
      background: rgba(99, 102, 241, 0.12);
      color: var(--po-accent-text);
    }
    :host-context([data-bs-theme="dark"]) .nc-mark-btn {
      background: rgba(99, 102, 241, 0.1);
      color: var(--po-accent-text);
    }
    :host-context([data-bs-theme="dark"]) .nc-mark-btn:hover {
      background: rgba(99, 102, 241, 0.18);
    }

    /* ═══════════════════════════════════════════════
       Scrollable body
       ═══════════════════════════════════════════════ */
    .nc-body {
      max-height: 440px;
      overflow-y: auto;
      overscroll-behavior: contain;
    }
    .nc-body::-webkit-scrollbar { width: 4px; }
    .nc-body::-webkit-scrollbar-track { background: transparent; }
    .nc-body::-webkit-scrollbar-thumb {
      background: rgba(0, 0, 0, 0.1);
      border-radius: 4px;
    }
    :host-context([data-bs-theme="dark"]) .nc-body::-webkit-scrollbar-thumb {
      background: rgba(255, 255, 255, 0.08);
    }

    /* ═══════════════════════════════════════════════
       Section labels
       ═══════════════════════════════════════════════ */
    .nc-section {
      font-size: 0.65rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--bs-secondary-color);
      padding: 14px 20px 6px;
      display: flex;
      align-items: center;
      gap: 0.4rem;
    }
    .nc-section i { font-size: 13px; opacity: 0.55; }
    .nc-section-divider {
      flex: 1;
      height: 1px;
      background: var(--bs-border-color);
      opacity: 0.5;
      margin-left: 6px;
    }

    /* ═══════════════════════════════════════════════
       Notification item
       ═══════════════════════════════════════════════ */
    .nc-item {
      display: flex;
      align-items: flex-start;
      gap: 12px;
      padding: 14px 20px;
      cursor: pointer;
      transition: background 0.15s ease;
      position: relative;
    }
    .nc-item:hover {
      background: rgba(99, 102, 241, 0.035);
    }
    :host-context([data-bs-theme="dark"]) .nc-item:hover {
      background: rgba(99, 102, 241, 0.06);
    }
    .nc-item + .nc-item {
      border-top: 1px solid rgba(0, 0, 0, 0.03);
    }
    :host-context([data-bs-theme="dark"]) .nc-item + .nc-item {
      border-top-color: rgba(255, 255, 255, 0.03);
    }

    /* Unread state */
    .nc-item.unread {
      background: rgba(99, 102, 241, 0.04);
    }
    :host-context([data-bs-theme="dark"]) .nc-item.unread {
      background: rgba(99, 102, 241, 0.07);
    }
    .nc-item.unread:hover {
      background: rgba(99, 102, 241, 0.065);
    }
    :host-context([data-bs-theme="dark"]) .nc-item.unread:hover {
      background: rgba(99, 102, 241, 0.1);
    }

    /* Left stripe: it IS the unread/actionable state indicator */
    .nc-item.unread::after {
      content: '';
      position: absolute;
      inset-inline-start: 0; top: 6px; bottom: 6px;
      width: 2px;
      border-radius: 0 4px 4px 0;
      background: var(--po-accent);
    }
    .nc-item.actionable::after {
      background: var(--po-warning);
    }

    /* ═══════════════════════════════════════════════
       Icon
       ═══════════════════════════════════════════════ */
    .nc-icon {
      flex-shrink: 0;
      width: 38px;
      height: 38px;
      border-radius: 10px;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 17px;
      transition: transform 0.15s ease;
    }
    .nc-item:hover .nc-icon { transform: scale(1.05); }

    /* reason: tile hue tells the notification type apart */
    .nc-icon.team {
      background: var(--po-success-bg);
      color: var(--po-success);
    }
    .nc-icon.share {
      background: var(--po-accent-muted-bg);
      color: var(--po-accent-text);
    }
    .nc-icon.promo {
      background: var(--po-warning-bg);
      color: var(--po-warning);
    }
    .nc-icon.task {
      background: var(--po-warning-bg);
      color: var(--po-warning);
    }
    .nc-icon.comment {
      background: var(--po-accent-muted-bg);
      color: var(--po-accent-text);
    }
    .nc-icon.general {
      background: var(--po-info-bg);
      color: var(--po-info);
    }

    /* ═══════════════════════════════════════════════
       Content area
       ═══════════════════════════════════════════════ */
    .nc-content { flex: 1; min-width: 0; }
    .nc-row {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 0.75rem;
    }
    .nc-title {
      font-size: 0.82rem;
      font-weight: 600;
      line-height: 1.35;
      color: var(--bs-body-color);
      letter-spacing: -0.005em;
    }
    .nc-time {
      font-size: 0.67rem;
      color: var(--bs-tertiary-color);
      white-space: nowrap;
      flex-shrink: 0;
      margin-top: 2px;
      font-variant-numeric: tabular-nums;
    }
    .nc-message {
      font-size: 0.78rem;
      color: var(--bs-secondary-color);
      line-height: 1.45;
      margin-top: 2px;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
    }

    /* Context metadata */
    .nc-context {
      display: inline-flex;
      align-items: center;
      gap: 0.3rem;
      margin-top: 6px;
      padding: 3px 8px;
      border-radius: 6px;
      font-size: 0.67rem;
      color: var(--bs-secondary-color);
      background: rgba(0, 0, 0, 0.025);
    }
    :host-context([data-bs-theme="dark"]) .nc-context {
      background: rgba(255, 255, 255, 0.04);
    }
    .nc-context i { font-size: 11px; opacity: 0.6; }
    .nc-dot {
      width: 2px; height: 2px; border-radius: 50%;
      background: currentColor; opacity: 0.35;
      margin: 0 1px;
    }

    /* ═══════════════════════════════════════════════
       Team invite buttons
       ═══════════════════════════════════════════════ */
    .nc-actions {
      display: flex;
      gap: 8px;
      margin-top: 10px;
    }
    .nc-btn-accept {
      display: inline-flex;
      align-items: center;
      gap: 0.3rem;
      padding: 5px 14px;
      border-radius: 8px;
      font-size: 0.73rem;
      font-weight: 600;
      border: none;
      cursor: pointer;
      background: var(--po-accent);
      color: var(--po-accent-on);
      transition: all 0.15s ease;
    }
    .nc-btn-accept:hover {
      background: var(--po-accent-hover);
    }
    .nc-btn-decline {
      display: inline-flex;
      align-items: center;
      gap: 0.3rem;
      padding: 5px 14px;
      border-radius: 8px;
      font-size: 0.73rem;
      font-weight: 600;
      border: 1px solid rgba(239, 68, 68, 0.2);
      cursor: pointer;
      background: rgba(239, 68, 68, 0.05);
      color: var(--po-error);
      transition: all 0.15s ease;
    }
    .nc-btn-decline:hover {
      background: rgba(239, 68, 68, 0.1);
      border-color: rgba(239, 68, 68, 0.3);
    }

    /* ═══════════════════════════════════════════════
       Unread dot
       ═══════════════════════════════════════════════ */
    .nc-unread-dot {
      width: 8px; height: 8px; border-radius: 50%;
      background: var(--po-accent);
      flex-shrink: 0; margin-top: 6px;
      box-shadow: 0 0 0 2px rgba(99, 102, 241, 0.15);
    }

    /* ═══════════════════════════════════════════════
       Empty state
       ═══════════════════════════════════════════════ */
    .nc-empty {
      padding: 44px 20px;
      text-align: center;
    }
    .nc-empty-icon {
      width: 56px; height: 56px; border-radius: 16px;
      background: rgba(100, 116, 139, 0.04);
      display: inline-flex; align-items: center; justify-content: center;
      font-size: 26px; color: var(--bs-tertiary-color); margin-bottom: 12px;
    }
    :host-context([data-bs-theme="dark"]) .nc-empty-icon {
      background: rgba(100, 116, 139, 0.09);
    }
    .nc-empty-title {
      font-size: 0.85rem;
      font-weight: 600;
      margin: 0 0 4px;
      color: var(--bs-body-color);
    }
    .nc-empty-desc {
      font-size: 0.76rem;
      color: var(--bs-secondary-color);
      margin: 0;
    }

    /* ═══════════════════════════════════════════════
       Footer
       ═══════════════════════════════════════════════ */
    .nc-footer {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 0.4rem;
      padding: 13px 20px;
      border-top: 1px solid rgba(0, 0, 0, 0.05);
      font-size: 0.78rem;
      font-weight: 600;
      color: var(--po-accent-text);
      text-decoration: none;
      transition: all 0.15s ease;
    }
    :host-context([data-bs-theme="dark"]) .nc-footer {
      border-top-color: rgba(255, 255, 255, 0.05);
      color: var(--po-accent-text);
    }
    .nc-footer:hover {
      background: rgba(99, 102, 241, 0.04);
      color: var(--po-accent-text);
    }
    :host-context([data-bs-theme="dark"]) .nc-footer:hover {
      background: rgba(99, 102, 241, 0.08);
      color: var(--po-accent-text);
    }
    .nc-footer i {
      font-size: 15px;
      transition: transform 0.15s ease;
    }
    .nc-footer:hover i {
      transform: translateX(2px);
    }
  `,
  changeDetection: ChangeDetectionStrategy.Eager,
  template: `
    <div class="po-topbar-slot">
      <div ngbDropdown>
        <button
          ngbDropdownToggle
          class="po-topbar-btn po-no-caret position-relative"
          type="button"
          [attr.aria-label]="label ? null : ('NOTIFICATIONS.Title' | translate)"
        >
          <i class="ti ti-bell fs-22" [class.po-bell-ring]="nc.hasPending()" aria-hidden="true"></i>
          @if (label) {
            <span class="nc-toggle-label">{{ label }}</span>
          }
          @if (nc.totalCount() > 0) {
            <span class="nc-badge">
              {{ nc.totalCount() > 99 ? '99+' : nc.totalCount() }}
            </span>
          }
        </button>

        <div ngbDropdownMenu class="dropdown-menu-end p-0 nc-dropdown">
          <!-- Header -->
          <div class="nc-header">
            <h6 class="nc-header-title">
              {{ 'NOTIFICATIONS.Title' | translate }}
              @if (nc.totalCount() > 0) {
                <span class="nc-header-count">{{ nc.totalCount() }}</span>
              }
            </h6>
            @if (nc.totalCount() > 0) {
              <button
                class="nc-mark-btn"
                (click)="nc.markAllAsRead(); $event.stopPropagation()"
              >
                <i class="ti ti-checks"></i>
                {{ 'NOTIFICATIONS.Mark all read' | translate }}
              </button>
            }
          </div>

          <!-- Body -->
          <div class="nc-body">
            @if (nc.notifications().length === 0) {
              <div class="nc-empty">
                <div class="nc-empty-icon">
                  <i class="ti ti-bell-off"></i>
                </div>
                <div class="nc-empty-title">{{ 'NOTIFICATIONS.No notifications' | translate }}</div>
                <div class="nc-empty-desc">{{ 'NOTIFICATIONS.EmptyDesc' | translate }}</div>
              </div>
            } @else {

              <!-- Recent -->
              @if (nc.notifications().length > 0) {
                @for (item of nc.notifications(); track item.id) {
                  <div
                    class="nc-item"
                    role="button"
                    tabindex="0"
                    [class.unread]="!item.read"
                    appA11yClick
                    (click)="handleClick(item); $event.stopPropagation()"
                    (keydown.enter)="handleClick(item); $event.stopPropagation()"
                    (keydown.space)="handleClick(item); $event.preventDefault(); $event.stopPropagation()"
                  >
                    <div class="nc-icon" [ngClass]="getIconBgClass(item)">
                      <i [class]="item.icon"></i>
                    </div>
                    <div class="nc-content">
                      <div class="nc-row">
                        <div class="nc-title">{{ item.title }}</div>
                        <div class="nc-time">{{ nc.getTimeAgo(item.timestamp) }}</div>
                      </div>
                      <div class="nc-message">{{ item.message }}</div>

                    </div>
                    @if (!item.read) {
                      <div class="nc-unread-dot" role="img" [attr.aria-label]="'NOTIFICATIONS.FilterUnread' | translate"></div>
                    }
                  </div>
                }
              }
            }
          </div>

        </div>
      </div>
    </div>
  `,
})
export class NotificationCenterComponent {
  nc = inject(NotificationCenterService);

  /** Optional toggle label (used in the minimal sidebar; empty = icon-only). */
  @Input() label = '';

  handleClick(item: UnifiedNotification): void {
    if (item.raw.data?.type === 'agent_activity') {
      this.nc.goToAgentSession(item.raw);
    } else {
      this.nc.markAsRead(item.raw.id);
    }
  }

  getIconBgClass(_item: UnifiedNotification): string {
    return 'general';
  }

}
