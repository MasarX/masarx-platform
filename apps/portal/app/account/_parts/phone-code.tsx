"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { ActionButton, Field, fieldClasses, Notice } from "../../_kit";
import { useRefusal } from "./refusal";

type Answer = { ok: boolean; error?: { code?: string } };

async function ask(name: string, args: Record<string, string>) {
  const answer = await createUiClient().rpc<Answer>(name, { p_args: args });
  if (answer?.ok !== true)
    throw new Error(`my_account:${answer?.error?.code ?? "unknown"}`);
}

/** Proves with a one-time code that the saved number is the person's own. */
export function PhoneCode({
  confirmed,
  channels,
  onConfirmed,
}: {
  confirmed: boolean;
  channels: string[];
  onConfirmed: () => Promise<unknown>;
}) {
  const t = useTranslations("portal.account.code");
  const refusal = useRefusal();
  const [sent, setSent] = React.useState(false);
  const [code, setCode] = React.useState("");
  const [busy, setBusy] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  if (confirmed)
    return (
      <p role="status" className="mt-3 text-ui-muted">
        {t("confirmed")}
      </p>
    );

  const run = async (name: string, action: () => Promise<void>) => {
    if (busy) return;
    setBusy(name);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(refusal(cause, t("failed")));
    } finally {
      setBusy(null);
    }
  };
  const send = (channel: string) =>
    run(channel, async () => {
      await ask("my_account_phone_code_send_v1", { channel });
      setCode("");
      setSent(true);
    });
  const confirm = () =>
    run("confirm", async () => {
      if (!code.trim()) return;
      await ask("my_account_phone_code_confirm_v1", { code: code.trim() });
      await onConfirmed();
    });

  return (
    <div className="mt-3 flex flex-col gap-3" data-testid="portal-phone-code">
      <p role="status" className="text-ui-muted">
        {sent ? t("sent") : t("about")}
      </p>
      {sent ? (
        <div className="flex flex-wrap items-end gap-3">
          <Field htmlFor="account-phone-code" label={t("label")}>
            <input
              className={fieldClasses}
              dir="ltr"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={12}
              value={code}
              onChange={(event) => setCode(event.target.value)}
              onKeyDown={(event) => {
                // Enter must not save the whole form.
                if (event.key !== "Enter") return;
                event.preventDefault();
                void confirm();
              }}
            />
          </Field>
          <ActionButton
            kind="main"
            busy={busy === "confirm"}
            disabled={!code.trim() || busy !== null}
            onClick={() => void confirm()}
          >
            {t("confirm")}
          </ActionButton>
        </div>
      ) : null}
      {error ? (
        <Notice tone="danger" role="alert">
          {error}
        </Notice>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {channels.map((channel) => (
          <ActionButton
            key={channel}
            size="sm"
            busy={busy === channel}
            disabled={busy !== null}
            onClick={() => void send(channel)}
          >
            {t(`send.${channel}`)}
          </ActionButton>
        ))}
      </div>
    </div>
  );
}
