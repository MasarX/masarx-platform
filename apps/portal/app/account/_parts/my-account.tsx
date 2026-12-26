"use client";

import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { useUnsavedChangesGuard } from "../../../../../packages/ui/src/use-unsaved-changes";
import {
  ActionButton,
  Blank,
  Card,
  Field,
  fieldClasses,
  LoadingRows,
  Notice,
  Screen,
} from "../../_kit";
import { AccountHead } from "./account-head";
import { PhoneCode } from "./phone-code";
import { MyTimeZone } from "./my-time-zone";
import { useRefusal } from "./refusal";

type Account = {
  email: string | null;
  full_name: string | null;
  phone_number: string | null;
  /** The person entered a code that was sent to this number. */
  phone_confirmed: boolean;
  language: string | null;
  notices: Record<string, string[]>;
  events: string[];
  channels: string[];
};

const KEY = ["portal-my-account"];
/** Each language in its own name. */
const LANGUAGES = ["en", "ar"].map((value) => ({
  value,
  label:
    new Intl.DisplayNames([value], { type: "language" }).of(value) ?? value,
}));

/** The person's own name, phone, message language and which messages reach them. */
export function MyAccount() {
  const t = useTranslations("portal.account");
  const refusal = useRefusal();
  const account = useQuery({
    queryKey: KEY,
    queryFn: () => createUiClient().rpc<Account>("my_account_v1"),
  });
  return (
    <Screen narrow data-testid="portal-account-ready">
      <AccountHead current="mine" />
      {account.data ? (
        <AccountForm
          // A confirmed number must not throw away other edits.
          key={JSON.stringify({ ...account.data, phone_confirmed: null })}
          account={account.data}
        />
      ) : account.isError ? (
        <Notice
          tone="danger"
          role="alert"
          actions={
            <ActionButton size="sm" onClick={() => void account.refetch()}>
              {t("retry")}
            </ActionButton>
          }
        >
          {refusal(account.error, t("loadFailed"))}
        </Notice>
      ) : (
        <Card aria-busy="true" aria-label={t("loading")}>
          <LoadingRows rows={4} />
        </Card>
      )}
      {account.data ? <MyTimeZone /> : null}
    </Screen>
  );
}

function AccountForm({ account }: { account: Account }) {
  const t = useTranslations("portal.account");
  const refusal = useRefusal();
  const queries = useQueryClient();
  const [name, setName] = React.useState(account.full_name ?? "");
  const [phone, setPhone] = React.useState(account.phone_number ?? "");
  const [language, setLanguage] = React.useState(account.language ?? "");
  const [notices, setNotices] = React.useState(account.notices);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [saved, setSaved] = React.useState(false);

  const phoneChannels = account.channels.filter((name) => name !== "email");
  const phoneSaved =
    Boolean(account.phone_number) && phone.trim() === account.phone_number;
  const phoneReady = phoneSaved && account.phone_confirmed;
  const chosen = (event: string, channel: string) =>
    (notices[event] ?? []).includes(channel);
  const signature = (value: Record<string, string[]>) =>
    account.events
      .map((event) => [...(value[event] ?? [])].sort().join())
      .join("|");
  const changed =
    name.trim() !== (account.full_name ?? "") ||
    phone.trim() !== (account.phone_number ?? "") ||
    language !== (account.language ?? "") ||
    signature(notices) !== signature(account.notices);
  useUnsavedChangesGuard({
    enabled: true,
    isSubmitting: saving,
    hasChanges: changed,
    warningMessage: t("leave"),
  });

  const edit = (set: () => void) => {
    set();
    setSaved(false);
    setError(null);
  };
  const toggle = (event: string, channel: string, on: boolean) =>
    edit(() =>
      setNotices((current) => ({
        ...current,
        [event]: on
          ? [...(current[event] ?? []), channel]
          : (current[event] ?? []).filter((entry) => entry !== channel),
      })),
    );

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving || !changed) return;
    setSaving(true);
    setError(null);
    try {
      await createUiClient().rpc("my_account_update_v1", {
        p_args: {
          full_name: name.trim(),
          phone_number: phone.trim() || null,
          language: language || null,
          notices,
        },
      });
      setSaved(true);
      await queries.invalidateQueries({ queryKey: KEY });
    } catch (cause) {
      setError(refusal(cause, t("saveFailed")));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="flex flex-col gap-4" onSubmit={submit} noValidate>
      <Card title={t("details")}>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field htmlFor="account-name" label={t("name")}>
            <input
              className={fieldClasses}
              dir="auto"
              autoComplete="name"
              maxLength={200}
              value={name}
              onChange={(event) => edit(() => setName(event.target.value))}
            />
          </Field>
          <Field htmlFor="account-email" label={t("email")}>
            <input
              className={fieldClasses}
              dir="ltr"
              disabled
              value={account.email ?? ""}
            />
          </Field>
          <Field
            htmlFor="account-phone"
            label={t("phone")}
            hint={t("phoneHint")}
          >
            <input
              type="tel"
              className={fieldClasses}
              dir="ltr"
              autoComplete="tel"
              value={phone}
              onChange={(event) => edit(() => setPhone(event.target.value))}
            />
          </Field>
          <Field
            htmlFor="account-language"
            label={t("language")}
            hint={t("languageHint")}
          >
            <select
              className={fieldClasses}
              value={language}
              onChange={(event) => edit(() => setLanguage(event.target.value))}
            >
              {account.language ? null : (
                <option value="">{t("chooseLanguage")}</option>
              )}
              {LANGUAGES.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </Field>
        </div>
        {phoneChannels.length === 0 || !phone.trim() ? null : phoneSaved ? (
          <PhoneCode
            confirmed={account.phone_confirmed}
            channels={phoneChannels}
            onConfirmed={() => queries.invalidateQueries({ queryKey: KEY })}
          />
        ) : (
          <p className="mt-3 text-ui-muted">{t("code.saveFirst")}</p>
        )}
      </Card>
      <Card title={t("notices")}>
        {account.events.length === 0 || account.channels.length === 0 ? (
          <Blank>{t("noChannels")}</Blank>
        ) : (
          <ul className="divide-y divide-ui-border/60">
            {account.events.map((event) => (
              <li key={event}>
                <fieldset className="flex flex-wrap items-center gap-x-5 gap-y-1 py-2">
                  <legend className="float-start min-w-0 flex-1 basis-48 font-medium">
                    {t.has(`events.${event}`)
                      ? t(`events.${event}`)
                      : event.replace(/_/g, " ")}
                  </legend>
                  {account.channels.map((channel) => (
                    <label
                      key={channel}
                      className="inline-flex min-h-[44px] items-center gap-2"
                    >
                      <input
                        type="checkbox"
                        className="h-4 w-4 accent-[rgb(var(--ui-accent))]"
                        checked={chosen(event, channel)}
                        // An earlier choice can always be taken back.
                        disabled={
                          channel !== "email" &&
                          !phoneReady &&
                          !chosen(event, channel)
                        }
                        onChange={(change) =>
                          toggle(event, channel, change.target.checked)
                        }
                      />
                      {t.has(`channels.${channel}`)
                        ? t(`channels.${channel}`)
                        : channel}
                    </label>
                  ))}
                </fieldset>
              </li>
            ))}
          </ul>
        )}
      </Card>
      {error ? (
        <Notice tone="danger" role="alert">
          {error}
        </Notice>
      ) : null}
      <div className="flex flex-wrap items-center justify-end gap-3">
        <span role="status" className="text-ui-muted">
          {saved ? t("saved") : ""}
        </span>
        <ActionButton
          type="submit"
          kind="main"
          busy={saving}
          disabled={!changed}
          data-testid="portal-account-save"
        >
          {t("save")}
        </ActionButton>
      </div>
    </form>
  );
}
