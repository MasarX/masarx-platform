// "Use the default": takes away the value this level keeps for a setting, with a reason.
import { useState } from 'react';
import { Button } from './Button';
import { Modal } from './Modal';
import { pushToast } from './toastStore';
import { useI18n } from '@/lib/i18n';
import {
  overrideRemovalFailure,
  useRemoveSettingsOverride,
  type SettingsOverride,
} from '@/lib/settings-overrides-queries';

export function UseDefaultSetting({
  override,
  label,
  effect,
  capability,
  needsApproval,
  onDone,
}: {
  override: SettingsOverride;
  label?: string;
  /** What changes for the people using it, in a sentence. */
  effect: string;
  /** The one the server asks for when this setting is changed. */
  capability: string;
  needsApproval: boolean;
  onDone?: () => void;
}) {
  const { t } = useI18n();
  const [isOpen, setIsOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const removal = useRemoveSettingsOverride(override);
  const name = label ?? t('settingsOverrides.useDefault');

  async function remove() {
    if (!reason.trim()) return setError(t('settingsOverrides.failed.reasonMissing'));
    setError(null);
    try {
      const outcome = await removal.mutateAsync(reason.trim());
      pushToast(t(`settingsOverrides.done.${outcome}`), outcome === 'requested' ? 'info' : 'good');
      setIsOpen(false);
      onDone?.();
    } catch (failure) {
      setError(t(overrideRemovalFailure(failure)));
    }
  }

  return (
    <>
      <Button
        label={name}
        iconName="rotate"
        kind="ghost"
        capability={capability}
        onClick={() => setIsOpen(true)}
      />
      {isOpen ? (
        <Modal
          open
          title={name}
          onClose={() => {
            if (!removal.isPending) setIsOpen(false);
          }}
          footer={
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              <Button
                label={t('common.cancel')}
                kind="ghost"
                disabled={removal.isPending}
                onClick={() => setIsOpen(false)}
              />
              <Button
                label={needsApproval ? t('settingsOverrides.send') : name}
                kind="danger"
                capability={capability}
                disabled={removal.isPending}
                onClick={() => void remove()}
              />
            </div>
          }
        >
          <div style={{ textAlign: 'start' }}>
            <p>{effect}</p>
            {needsApproval ? <p className="field__hint">{t('settingsOverrides.approvalHint')}</p> : null}
            <label className="field">
              <span className="field__label">{t('settingsOverrides.reason')}</span>
              <input value={reason} maxLength={500} onChange={(event) => setReason(event.target.value)} />
            </label>
            {error ? (
              <p role="alert" style={{ color: 'var(--danger)', fontSize: 12.5 }}>
                {error}
              </p>
            ) : null}
          </div>
        </Modal>
      ) : null}
    </>
  );
}
