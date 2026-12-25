// dispatch-stop-actions.tsx — the actions of one stop, shown as its next step plus a menu of the rest.
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/Button';
import { CapabilityLock } from '@/components/CapabilityLock';
import { Icon } from '@/components/Icon';
import { useIdentity } from '@/lib/identity';

export type DispatchStopActionKey = 'close' | 'scan' | 'move' | 'shipment' | 'evidence';

export interface DispatchStopAction {
  key: DispatchStopActionKey;
  label: string;
  iconName: string;
  capability: string;
  disabled: boolean;
  reason?: string;
  run: () => void;
}

export function StopActionButton({
  action,
  size,
  kind,
  className,
  pausedReasonId,
}: {
  action: DispatchStopAction;
  size?: 'sm' | 'md';
  kind?: 'primary' | 'ghost';
  className?: string;
  pausedReasonId?: string;
}) {
  return (
    <Button
      className={className}
      label={action.label}
      iconName={action.iconName}
      size={size}
      kind={kind}
      capability={action.capability}
      disabled={action.disabled}
      title={action.disabled ? action.reason : undefined}
      pausedReasonId={pausedReasonId}
      onClick={(event) => {
        event.stopPropagation();
        action.run();
      }}
    />
  );
}

/** Menu button: arrow keys, Home and End move between items; Escape and Tab close it. */
export function StopActionsMenu({
  label,
  detail,
  actions,
  pausedReasonId,
}: {
  label: string;
  /** Facts about the stop that the row has no room for. */
  detail?: ReactNode;
  actions: DispatchStopAction[];
  pausedReasonId?: string;
}) {
  const { hasCapability } = useIdentity();
  const menuId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);

  function close(restoreFocus: boolean) {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  }

  // Fixed position next to the button, so the scrolling table never clips the menu.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    const trigger = triggerRef.current;
    if (!open || !menu || !trigger) return;
    const anchor = trigger.getBoundingClientRect();
    const box = menu.getBoundingClientRect();
    const rtl = document.documentElement.dir === 'rtl';
    const below = anchor.bottom + 4;
    const start = rtl ? window.innerWidth - anchor.left : anchor.right;
    menu.style.insetBlockStart = `${Math.max(8, below + box.height > window.innerHeight - 8 ? anchor.top - box.height - 4 : below)}px`;
    menu.style.insetInlineStart = `${Math.max(8, start - box.width)}px`;
    menu.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!menuRef.current?.contains(target) && !triggerRef.current?.contains(target)) setOpen(false);
    };
    const onMove = () => setOpen(false);
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('scroll', onMove, true);
    window.addEventListener('resize', onMove);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('scroll', onMove, true);
      window.removeEventListener('resize', onMove);
    };
  }, [open]);

  function onMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
    const index = items.indexOf(document.activeElement as HTMLElement);
    const next = {
      ArrowDown: items[(index + 1) % items.length],
      ArrowUp: items[(index - 1 + items.length) % items.length],
      Home: items[0],
      End: items[items.length - 1],
    }[event.key];
    if (next) {
      event.preventDefault();
      next.focus();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if (event.key === 'Tab') {
      // Hand focus back first, so Tab continues from the row instead of the end of the page.
      close(true);
    }
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="icon-btn dispatch-menu__trigger"
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={(event) => {
          event.stopPropagation();
          setOpen((current) => !current);
        }}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown') return;
          event.preventDefault();
          setOpen(true);
        }}
      >
        <Icon name="more" size={16} />
      </button>
      {open
        ? createPortal(
            <div className="dispatch-menu" ref={menuRef}>
              {detail ? <div className="dispatch-menu__detail">{detail}</div> : null}
              <div id={menuId} role="menu" aria-label={label} onKeyDown={onMenuKeyDown}>
                {actions.map((action) => {
                  const denied = !hasCapability(action.capability);
                  const paused =
                    Boolean(pausedReasonId) && action.key !== 'shipment' && action.key !== 'evidence';
                  const blocked = denied || action.disabled || paused;
                  return (
                    <button
                      key={action.key}
                      type="button"
                      role="menuitem"
                      tabIndex={-1}
                      className="dispatch-menu__item"
                      aria-disabled={blocked || undefined}
                      aria-describedby={paused && !denied && !action.disabled ? pausedReasonId : undefined}
                      onClick={() => {
                        if (blocked) return;
                        close(true);
                        action.run();
                      }}
                    >
                      <Icon name={action.iconName} size={14} />
                      <span>
                        {action.label}
                        {action.disabled && action.reason && !denied ? (
                          <small className="dispatch-menu__reason">{action.reason}</small>
                        ) : null}
                        {denied ? <CapabilityLock capability={action.capability} /> : null}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
