// MyAccountDrawer.tsx: the signed-in person's own name, phone, message language and which messages reach them.
import { useId, useState } from 'react';
import { Button } from '@/components/Button';
import { Drawer } from '@/components/Drawer';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import { selfServiceRefusal, type MyAccount } from '@/lib/data-source/self-service';
import { useI18n } from '@/lib/i18n';
import { useMyAccount, useSaveMyAccount } from '@/lib/self-service-queries';
import { MyTimeZoneField } from './MyTimeZoneField';

const ROOT = 'selfService.account';
/** Each language in its own name. */
const LANGUAGES = ['en', 'ar'].map((value) => ({
  value,
  label: new Intl.DisplayNames([value], { type: 'language' }).of(value) ?? value,
}));

export function MyAccountDrawer({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useI18n();
  const account = useMyAccount(open);
  return (
    <Drawer open={open} title={t(`${ROOT}.title`)} size="sm" onClose={onClose}>
      {account.data ? (
        <AccountForm key={JSON.stringify(account.data)} account={account.data} />
      ) : account.isError ? (
        <StateView kind="error" onRetry={() => void account.refetch()} />
      ) : (
        <StateView kind="loading" />
      )}
      {account.data ? <MyTimeZoneField enabled={open} /> : null}
    </Drawer>
  );
}

function AccountForm({ account }: { account: MyAccount }) {
  const { t } = useI18n();
  const id = useId();
  const save = useSaveMyAccount();
  const [name, setName] = useState(account.full_name ?? '');
  const [phone, setPhone] = useState(account.phone_number ?? '');
  const [language, setLanguage] = useState(account.language ?? '');
  const [notices, setNotices] = useState(account.notices);

  const chosen = (value: Record<string, string[]>) =>
    account.events.map((event) => [...(value[event] ?? [])].sort().join()).join('|');
  const changed =
    name.trim() !== (account.full_name ?? '') ||
    phone.trim() !== (account.phone_number ?? '') ||
    language !== (account.language ?? '') ||
    chosen(notices) !== chosen(account.notices);
  const refusal = save.error ? selfServiceRefusal(save.error) : null;

  const toggle = (event: string, channel: string, on: boolean) =>
    setNotices((current) => {
      const others = (current[event] ?? []).filter((entry) => entry !== channel);
      return { ...current, [event]: on ? [...others, channel] : others };
    });

  return (
    <form
      noValidate
      data-testid="my-account-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!changed || save.isPending) return;
        save.mutate(
          {
            full_name: name.trim(),
            phone_number: phone.trim() || null,
            language: language || null,
            notices,
          },
          { onSuccess: () => pushToast(t(`${ROOT}.saved`), 'good') },
        );
      }}
    >
      <label className="field">
        <span className="field__label">{t(`${ROOT}.name`)}</span>
        <input
          dir="auto"
          autoComplete="name"
          maxLength={200}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      <div className="field">
        <label className="field__label" htmlFor={`${id}-phone`}>
          {t(`${ROOT}.phone`)}
        </label>
        <input
          id={`${id}-phone`}
          type="tel"
          dir="ltr"
          autoComplete="tel"
          aria-describedby={`${id}-phone-hint`}
          value={phone}
          onChange={(event) => setPhone(event.target.value)}
        />
        <span className="field__hint" id={`${id}-phone-hint`}>
          {t(`${ROOT}.phoneHint`)}
        </span>
      </div>
      <label className="field">
        <span className="field__label">{t(`${ROOT}.language`)}</span>
        <select value={language} onChange={(event) => setLanguage(event.target.value)}>
          {account.language ? null : <option value="">{t(`${ROOT}.chooseLanguage`)}</option>}
          {LANGUAGES.map((option) => (
            <option key={option.value} value={option.value} lang={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </label>
      <h3 className="section-eyebrow">{t(`${ROOT}.notices`)}</h3>
      {account.events.length === 0 || account.channels.length === 0 ? (
        <p className="field__hint">{t(`${ROOT}.noChannels`)}</p>
      ) : (
        account.events.map((event) => (
          <fieldset key={event} style={{ border: 0, padding: 0, margin: '0 0 12px' }}>
            <legend className="field__label">{t(`${ROOT}.events.${event}`)}</legend>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 16px' }}>
              {account.channels.map((channel) => (
                <label
                  key={channel}
                  style={{ display: 'inline-flex', gap: 6, alignItems: 'center', minHeight: 32 }}
                >
                  <input
                    type="checkbox"
                    checked={(notices[event] ?? []).includes(channel)}
                    onChange={(change) => toggle(event, channel, change.target.checked)}
                  />
                  {t(`${ROOT}.channels.${channel}`)}
                </label>
              ))}
            </div>
          </fieldset>
        ))
      )}
      {save.isError ? (
        <p role="alert" style={{ color: 'var(--danger)' }}>
          {t(`selfService.refusals.${refusal}`, t(`${ROOT}.failed`))}
        </p>
      ) : null}
      <Button type="submit" kind="primary" label={t(`${ROOT}.save`)} disabled={!changed || save.isPending} />
    </form>
  );
}
