// NotifsPanel.tsx - right slide-out drawer of canonical notifications.
// CSS handles layout when [data-pinned="true"] is set on the .app-shell.
// AppShell owns open/pinned/closed state and persists the pin to localStorage.

import { useEffect, useRef } from 'react';
import { Icon } from '@/components/Icon';
import { useT } from '@/lib/i18n';
import { useRouter } from '@tanstack/react-router';
import { DEFAULT_NOTIFICATIONS, type NotifItem } from './notifications';

function navigateNotificationRoute(router: ReturnType<typeof useRouter>, route: string) {
  const [pathname, query = ''] = route.split('?');
  const params = Object.fromEntries(new URLSearchParams(query).entries());
  void router.navigate({
    to: pathname as never,
    ...(Object.keys(params).length > 0 ? { search: params as never } : {}),
  });
}

export interface NotifsPanelProps {
  open: boolean;
  pinned: boolean;
  notifications?: NotifItem[];
  onTogglePin: () => void;
  onClose: () => void;
  onItemPick?: (n: NotifItem) => void;
  onMarkRead?: (id: string) => void;
  onMarkAllRead?: () => void;
  unreadCount?: number;
  locale?: string;
}

export function NotifsPanel({
  open,
  pinned,
  notifications = DEFAULT_NOTIFICATIONS,
  onTogglePin,
  onClose,
  onItemPick,
  onMarkRead,
  onMarkAllRead,
  unreadCount = notifications.filter((notification) => notification.unread).length,
  locale = 'en',
}: NotifsPanelProps) {
  const router = useRouter();
  const t = useT();
  const isArabic = locale.toLowerCase().split('-')[0] === 'ar';
  const mounted = open || pinned;
  const panelRef = useRef<HTMLElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open || pinned) return;
    const active = document.activeElement;
    triggerRef.current =
      active instanceof HTMLElement &&
      active !== document.body &&
      active !== document.documentElement &&
      !panelRef.current?.contains(active)
        ? active
        : document.getElementById('notifs-trigger');

    const restoreTriggerFocus = () => {
      const target =
        triggerRef.current && triggerRef.current.isConnected
          ? triggerRef.current
          : document.getElementById('notifs-trigger');
      target?.focus();
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      onClose();
      restoreTriggerFocus();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, pinned, onClose]);

  const handleClose = () => {
    onClose();
    if (!pinned) {
      const target =
        triggerRef.current && triggerRef.current.isConnected
          ? triggerRef.current
          : document.getElementById('notifs-trigger');
      target?.focus();
    }
  };

  return (
    <aside
      ref={panelRef}
      className="notifs-panel"
      aria-label={t('shell.notifications')}
      data-pinned={pinned ? 'true' : 'false'}
      data-open={open || pinned ? 'true' : 'false'}
      hidden={!mounted}
    >
      <header className="notifs-panel__head">
        <span className="eyebrow">{t('shell.notifications')}</span>
        <div style={{ flex: 1 }} />
        {unreadCount > 0 ? (
          <button className="text-btn" type="button" onClick={onMarkAllRead}>
            {t('shell.notifs.markAllRead')}
          </button>
        ) : null}
        <button
          className="icon-btn notifs-panel__pin"
          type="button"
          aria-label={pinned ? t('shell.notifs.unpin') : t('shell.notifs.pinOpen')}
          aria-pressed={pinned}
          title={t('shell.notifs.pin')}
          onClick={onTogglePin}
        >
          <Icon name="pin" size={13} />
        </button>
        <button
          className="icon-btn"
          type="button"
          aria-label={t('shell.close')}
          onClick={handleClose}
        >
          x
        </button>
      </header>

      <div className="notifs-panel__body">
        {notifications.length === 0 ? (
          <div className="state__hint" style={{ padding: 14 }}>
            {t('shell.notifs.empty')}
          </div>
        ) : null}
        {notifications.map((n) => (
          <div
            key={n.id}
            className={`notif-row ${n.unread ? 'is-unread' : ''}`.trim()}
            data-tone={n.tone}
            role="button"
            tabIndex={0}
            onClick={() => {
              if (n.unread) onMarkRead?.(n.id);
              onItemPick?.(n);
              if (n.route) navigateNotificationRoute(router, n.route);
              if (!pinned) onClose();
            }}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' && e.key !== ' ') return;
              e.preventDefault();
              if (n.unread) onMarkRead?.(n.id);
              onItemPick?.(n);
              if (n.route) navigateNotificationRoute(router, n.route);
              if (!pinned) onClose();
            }}
          >
            <div className="notif-row__head">
              <span className={`dot dot--${n.tone}`} />
              <span className="notif-row__title">{isArabic && n.titleAr ? n.titleAr : n.title}</span>
              <span className="notif-row__time mono">{n.time}</span>
            </div>
            <div className="notif-row__body">{isArabic && n.bodyAr ? n.bodyAr : n.body}</div>
          </div>
        ))}
      </div>
    </aside>
  );
}
