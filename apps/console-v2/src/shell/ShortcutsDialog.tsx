// ShortcutsDialog.tsx — lists the shell-wide keyboard shortcuts that AppShell handles.
// Modal (Radix Dialog) closes on Escape and returns focus to the trigger.
import { Button } from '@/components/Button';
import { Kbd } from '@/components/Kbd';
import { Modal } from '@/components/Modal';
import { useT } from '@/lib/i18n';

// Key names stay Latin in both languages, as on the keyboard.
const SHORTCUTS = [
  { keys: '⌘/Ctrl+K', label: 'shell.topbar.openPalette' },
  { keys: '⌘/Ctrl+\\', label: 'shell.shortcuts.toggleNav' },
  { keys: '?', label: 'shell.shortcuts.help' },
];

export interface ShortcutsDialogProps {
  open: boolean;
  onClose: () => void;
}

export function ShortcutsDialog({ open, onClose }: ShortcutsDialogProps) {
  const t = useT();
  return (
    <Modal
      open={open}
      title={t('shell.userMenu.shortcuts')}
      onClose={onClose}
      footer={<Button label={t('shell.close')} kind="ghost" onClick={onClose} />}
    >
      <dl className="shortcuts">
        {SHORTCUTS.map((s) => (
          <div className="shortcuts__row" key={s.label}>
            <dt>
              <Kbd>{s.keys}</Kbd>
            </dt>
            <dd>{t(s.label)}</dd>
          </div>
        ))}
      </dl>
    </Modal>
  );
}
