"use client";

import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { CopyFieldButton } from "@masarx/ui/client";
import { useUnsavedChangesGuard } from "../../../../../packages/ui/src/use-unsaved-changes";
import {
  ActionButton,
  Card,
  Chip,
  Facts,
  Field,
  fieldClasses,
  LoadingRows,
  Notice,
  Screen,
  Split,
  type Tone,
} from "../../_kit";
import {
  useFormat,
  usePortal,
  useShipmentStatus,
  Workbench,
} from "../../_kit/client";
import { AccountDenied, AccountHead, UPDATES } from "./account-head";
import { useRefusal } from "./refusal";

type Settings = {
  enabled: boolean;
  /** Null while `url_hidden`: the delivery company set the address, so only its server name comes along. */
  url: string | null;
  url_host: string | null;
  url_hidden: boolean;
  status_mode: string;
  statuses: string[];
  status_options: string[];
  internal_changes: boolean;
  operator_sign_in: boolean;
  signing: boolean;
  signing_since: string | null;
  previous_key_until: string | null;
};
type Delivery = {
  id: string;
  created_at: string;
  completed_at: string | null;
  state: "delivered" | "failed" | "sending" | "skipped";
  response_code: number | null;
  latency_ms: number | null;
  attempts: number | null;
  problem: string | null;
  kind: string;
  shipment_status: string | null;
  tracking_number: string | null;
};

const SETTINGS = ["portal-client-updates"];
const DELIVERIES = ["portal-client-update-deliveries"];
const SHOWN = 200;
const MODES = ["all", "allowlist", "blocklist"];
const TONES: Record<Delivery["state"], Tone> = {
  delivered: "success",
  failed: "danger",
  sending: "info",
  skipped: "neutral",
};
const isHttps = (value: string) => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
};

/** Shipment status updates sent to this client's own system: where, which ones, the signing key and what arrived. */
export function StatusUpdates() {
  const { can } = usePortal();
  return can(UPDATES) ? <Updates /> : <AccountDenied current="updates" />;
}

function Updates() {
  const t = useTranslations("portal.account");
  const refusal = useRefusal();
  const settings = useQuery({
    queryKey: SETTINGS,
    queryFn: () => createUiClient().rpc<Settings>("client_updates_read_v1"),
  });
  return (
    <Screen data-testid="portal-updates-ready">
      <AccountHead current="updates" />
      {settings.data ? (
        <>
          <Split
            main={
              <SettingsForm
                key={JSON.stringify([
                  settings.data.enabled,
                  settings.data.url,
                  settings.data.url_host,
                  settings.data.status_mode,
                  settings.data.statuses,
                  settings.data.internal_changes,
                ])}
                settings={settings.data}
              />
            }
            side={<SigningKey settings={settings.data} />}
          />
          <Deliveries canTest={Boolean(settings.data.url_host)} />
        </>
      ) : settings.isError ? (
        <Notice
          tone="danger"
          role="alert"
          actions={
            <ActionButton size="sm" onClick={() => void settings.refetch()}>
              {t("retry")}
            </ActionButton>
          }
        >
          {refusal(settings.error, t("loadFailed"))}
        </Notice>
      ) : (
        <Card aria-busy="true" aria-label={t("loading")}>
          <LoadingRows rows={5} />
        </Card>
      )}
    </Screen>
  );
}

function SettingsForm({ settings }: { settings: Settings }) {
  const t = useTranslations("portal.account.updates");
  const all = useTranslations("portal.account");
  const refusal = useRefusal();
  const shipmentStatus = useShipmentStatus();
  const queries = useQueryClient();
  const initial = {
    enabled: settings.enabled,
    url: settings.url ?? "",
    status_mode: MODES.includes(settings.status_mode)
      ? settings.status_mode
      : "all",
    statuses: settings.statuses,
    internal_changes: settings.internal_changes,
  };
  const [form, setForm] = React.useState(initial);
  const [checked, setChecked] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [saved, setSaved] = React.useState(false);
  const patch = (next: Partial<typeof form>) => {
    setForm((current) => ({ ...current, ...next }));
    setSaved(false);
    setError(null);
  };
  // The stored address stays when the person does not write a new one.
  const keepsHidden = settings.url_hidden && form.url === "";
  const badUrl =
    !keepsHidden && (form.enabled || form.url !== "") && !isHttps(form.url);
  const noStatus = form.status_mode !== "all" && form.statuses.length === 0;
  const changed = JSON.stringify(form) !== JSON.stringify(initial);
  const losesSignIn = settings.operator_sign_in && form.url !== initial.url;
  useUnsavedChangesGuard({
    enabled: true,
    isSubmitting: saving,
    hasChanges: changed,
    warningMessage: all("leave"),
  });

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setChecked(true);
    if (saving || badUrl || noStatus || !changed) return;
    setSaving(true);
    setError(null);
    try {
      await createUiClient().rpc("client_updates_save_v1", {
        p_args: {
          ...form,
          url: keepsHidden ? undefined : form.url,
          statuses: form.status_mode === "all" ? [] : form.statuses,
        },
      });
      setSaved(true);
      await queries.invalidateQueries({ queryKey: SETTINGS });
    } catch (cause) {
      setError(refusal(cause, all("saveFailed")));
    } finally {
      setSaving(false);
    }
  };
  const check = (
    label: string,
    value: boolean,
    set: (value: boolean) => void,
  ) => (
    <label className="inline-flex min-h-[44px] items-center gap-2">
      <input
        type="checkbox"
        className="h-4 w-4 accent-[rgb(var(--ui-accent))]"
        checked={value}
        onChange={(event) => set(event.target.checked)}
      />
      {label}
    </label>
  );

  return (
    <Card title={t("title")}>
      <form className="flex flex-col gap-4" onSubmit={submit} noValidate>
        {check(t("enabled"), form.enabled, (enabled) => patch({ enabled }))}
        <Field
          htmlFor="updates-url"
          label={t("url")}
          error={checked && badUrl ? all("refusals.invalid_url") : undefined}
          hint={
            losesSignIn
              ? t("signInRemoved")
              : settings.url_hidden
                ? t("urlHidden", { host: settings.url_host ?? "" })
                : undefined
          }
        >
          <input
            type="url"
            dir="ltr"
            className={fieldClasses}
            value={form.url}
            onChange={(event) => patch({ url: event.target.value.trim() })}
          />
        </Field>
        <Field htmlFor="updates-mode" label={t("which")}>
          <select
            className={fieldClasses}
            value={form.status_mode}
            onChange={(event) => patch({ status_mode: event.target.value })}
          >
            {MODES.map((mode) => (
              <option key={mode} value={mode}>
                {t(`modes.${mode}`)}
              </option>
            ))}
          </select>
        </Field>
        {form.status_mode === "all" ? null : (
          <fieldset>
            <legend className="mb-1 font-medium">{t("statuses")}</legend>
            <div className="grid grid-cols-2 gap-x-4 sm:grid-cols-3">
              {settings.status_options.map((value) => (
                <React.Fragment key={value}>
                  {check(
                    shipmentStatus(value).label,
                    form.statuses.includes(value),
                    (on) =>
                      patch({
                        statuses: on
                          ? [...form.statuses, value]
                          : form.statuses.filter((entry) => entry !== value),
                      }),
                  )}
                </React.Fragment>
              ))}
            </div>
            {checked && noStatus ? (
              <p role="alert" className="text-[13px] text-ui-danger">
                {all("refusals.invalid_statuses")}
              </p>
            ) : null}
          </fieldset>
        )}
        {check(t("internal"), form.internal_changes, (internal_changes) =>
          patch({ internal_changes }),
        )}
        {error ? (
          <Notice tone="danger" role="alert">
            {error}
          </Notice>
        ) : null}
        <div className="flex flex-wrap items-center justify-end gap-3">
          <span role="status" className="text-ui-muted">
            {saved ? all("saved") : ""}
          </span>
          <ActionButton
            type="submit"
            kind="main"
            busy={saving}
            disabled={!changed}
            data-testid="portal-updates-save"
          >
            {all("save")}
          </ActionButton>
        </div>
      </form>
    </Card>
  );
}

function SigningKey({ settings }: { settings: Settings }) {
  const t = useTranslations("portal.account.updates");
  const all = useTranslations("portal.account");
  const refusal = useRefusal();
  const format = useFormat();
  const queries = useQueryClient();
  const [secret, setSecret] = React.useState<string | null>(null);
  const [asking, setAsking] = React.useState<"rotate" | "remove" | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const run = async (action: "rotate" | "remove") => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await createUiClient().rpc<{ secret?: string }>(
        `client_updates_${action}_key_v1`,
        undefined,
        { retries: 0 },
      );
      setSecret(result?.secret ?? null);
      setAsking(null);
      await queries.invalidateQueries({ queryKey: SETTINGS });
    } catch (cause) {
      setError(refusal(cause, all("saveFailed")));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card id="updates-signing" title={t("key.title")} data-testid="portal-updates-key">
      <div className="flex flex-col gap-3">
        <p className="text-ui-muted">{t("key.about")}</p>
        {settings.signing ? (
          <Facts
            items={[
              {
                label: t("key.since"),
                value: format.dateTime(settings.signing_since),
              },
              {
                label: t("key.oldUntil"),
                value: format.dateTime(settings.previous_key_until),
              },
            ].filter((fact) => fact.value)}
          />
        ) : null}
        {secret ? (
          <Notice tone="warning" role="status">
            <p className="font-medium">{t("key.once")}</p>
            <div className="mt-1 flex items-center gap-2">
              <code
                dir="ltr"
                className="min-w-0 break-all font-mono text-xs"
                data-evidence-mask="secret"
              >
                {secret}
              </code>
              <CopyFieldButton value={secret} label={t("key.title")} />
            </div>
          </Notice>
        ) : null}
        {error ? (
          <Notice tone="danger" role="alert">
            {error}
          </Notice>
        ) : null}
        {asking ? (
          <>
            <p>{t(`key.${asking}Ask`)}</p>
            <div className="flex flex-wrap gap-2">
              <ActionButton
                kind={asking === "remove" ? "danger" : "line"}
                busy={busy}
                onClick={() => void run(asking)}
              >
                {t(`key.${asking}`)}
              </ActionButton>
              <ActionButton onClick={() => setAsking(null)}>
                {t("cancel")}
              </ActionButton>
            </div>
          </>
        ) : settings.signing ? (
          <div className="flex flex-wrap gap-2">
            <ActionButton onClick={() => setAsking("rotate")}>
              {t("key.rotate")}
            </ActionButton>
            <ActionButton onClick={() => setAsking("remove")}>
              {t("key.remove")}
            </ActionButton>
          </div>
        ) : (
          <ActionButton
            icon="key"
            busy={busy}
            onClick={() => void run("rotate")}
          >
            {t("key.create")}
          </ActionButton>
        )}
      </div>
    </Card>
  );
}

function Deliveries({ canTest }: { canTest: boolean }) {
  const t = useTranslations("portal.account.updates");
  const refusal = useRefusal();
  const format = useFormat();
  const shipmentStatus = useShipmentStatus();
  const queries = useQueryClient();
  const [busy, setBusy] = React.useState<string | null>(null);
  const [message, setMessage] = React.useState<{
    tone: Tone;
    text: string;
  } | null>(null);
  const deliveries = useQuery({
    queryKey: DELIVERIES,
    queryFn: () =>
      createUiClient().rpc<{ total: number; items: Delivery[] }>(
        "client_updates_deliveries_v1",
        { p_args: { limit: SHOWN } },
      ),
  });
  const state = (row: Delivery) => ({
    label: t(`states.${row.state}`),
    tone: TONES[row.state],
  });
  const about = (row: Delivery) =>
    row.kind === "test"
      ? t("test")
      : row.shipment_status
        ? shipmentStatus(row.shipment_status).label
        : t("update");
  const problem = (row: Delivery) =>
    row.problem && t.has(`problems.${row.problem}`)
      ? t(`problems.${row.problem}`)
      : "";

  const run = async (key: string, name: string, args: object) => {
    if (busy) return;
    setBusy(key);
    setMessage(null);
    try {
      await createUiClient().rpc(name, { p_args: args }, { retries: 0 });
      setMessage({
        tone: "success",
        text: t(key === "test" ? "testSent" : "retrySent"),
      });
      await queries.invalidateQueries({ queryKey: DELIVERIES });
    } catch (cause) {
      setMessage({ tone: "danger", text: refusal(cause, t("sendFailed")) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <section
      aria-labelledby="updates-deliveries"
      className="flex flex-col gap-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h2
          id="updates-deliveries"
          className="min-w-0 flex-1 text-[15px] font-semibold"
        >
          {t("deliveries")}
        </h2>
        <ActionButton
          size="sm"
          icon="refresh"
          busy={deliveries.isRefetching}
          onClick={() => void deliveries.refetch()}
        >
          {t("refresh")}
        </ActionButton>
        <ActionButton
          size="sm"
          icon="send"
          busy={busy === "test"}
          disabled={!canTest}
          onClick={() => void run("test", "client_updates_test_v1", {})}
        >
          {t("sendTest")}
        </ActionButton>
      </div>
      {message ? (
        <Notice
          tone={message.tone}
          icon={message.tone === "success" ? "check" : "alert"}
          role={message.tone === "danger" ? "alert" : "status"}
        >
          {message.text}
        </Notice>
      ) : null}
      {(deliveries.data?.total ?? 0) > SHOWN ? (
        <p className="text-ui-muted">{t("latest", { count: SHOWN })}</p>
      ) : null}
      <Workbench<Delivery>
        id="client-update-deliveries"
        label={t("deliveries")}
        source={{
          rows: deliveries.data?.items ?? [],
          loading: deliveries.isPending,
          error: deliveries.error,
          onRetry: () => void deliveries.refetch(),
        }}
        rowId={(row) => row.id}
        title={about}
        status={state}
        sub={(row) => <bdi className="font-mono">{row.tracking_number}</bdi>}
        subEnd={(row) => format.dateTime(row.created_at)}
        alert={(row) => row.state === "failed"}
        views={[
          { key: "all", label: t("all") },
          ...(["failed", "sending", "delivered"] as const).map((key) => ({
            key,
            label: t(`states.${key}`),
            match: (row: Delivery) => row.state === key,
          })),
        ]}
        columns={[
          {
            key: "created_at",
            label: t("sentAt"),
            sortable: true,
            value: (row) => format.dateTime(row.created_at),
            order: (row) => row.created_at,
          },
          { key: "about", label: t("what"), value: about },
          { key: "tracking_number", label: t("shipment"), mono: true },
          {
            key: "state",
            label: t("result"),
            value: (row) => state(row).label,
            cell: (row) => (
              <Chip tone={state(row).tone}>{state(row).label}</Chip>
            ),
          },
          { key: "response_code", label: t("code"), mono: true },
          {
            key: "latency_ms",
            label: t("took"),
            hidden: true,
            value: (row) =>
              row.latency_ms === null
                ? ""
                : t("seconds", {
                    value: format.number(Math.round(row.latency_ms / 100) / 10),
                  }),
            order: (row) => row.latency_ms ?? 0,
          },
        ]}
        panel={(row) => (
          <div className="flex flex-col gap-4">
            <Facts
              items={[
                { label: t("sentAt"), value: format.dateTime(row.created_at) },
                { label: t("what"), value: about(row) },
                {
                  label: t("shipment"),
                  value: row.tracking_number,
                  mono: true,
                },
                { label: t("code"), value: row.response_code, mono: true },
                { label: t("problem"), value: problem(row) },
              ].filter((fact) => fact.value)}
            />
            {row.state === "failed" ? (
              <ActionButton
                icon="rotate"
                busy={busy === row.id}
                onClick={() =>
                  void run(row.id, "client_updates_retry_v1", {
                    delivery_id: row.id,
                  })
                }
              >
                {t("sendAgain")}
              </ActionButton>
            ) : null}
          </div>
        )}
        empty={t("none")}
        testId="portal-updates-deliveries"
      />
    </section>
  );
}
