"use client";

import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import {
  apiKeyFacts,
  apiKeyLabels,
  ApiKeyUsage,
  type ApiKeyLimits,
  type ApiKeyScopeLabel,
} from "@masarx/ui/client-api-key-usage";
import { keyLimits, MAX_NETWORKS, MAX_QUOTA } from "./api-key-limits";
import { CopyFieldButton } from "@masarx/ui/client";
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
  Technical,
  type Tone,
} from "../../_kit";
import { useFormat, usePortal, Workbench } from "../../_kit/client";
import { AccountDenied, AccountHead, API_KEYS } from "./account-head";
import { useRefusal } from "./refusal";

type ApiKey = ApiKeyLimits & {
  client_id?: string;
  id: string;
  name: string;
  prefix: string;
  rights: string[];
  sender_name: string | null;
  owner_name: string | null;
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
  stopped_at: string | null;
  replaced: boolean;
  rate_limit_per_hour: number;
  /** Why the key does not work now; null when it works. */
  problem: string | null;
};
type KeyList = {
  enabled: boolean;
  max_active_keys: number;
  total: number;
  items: ApiKey[];
  rights: string[];
  scopes?: ApiKeyScopeLabel[];
  senders: { id: string; name: string }[];
};
type Secret = { name: string; value: string; replaces?: string };
type Made = { secret: string; key: ApiKey };

const KEY = ["portal-api-keys"];
const SHOWN = 200;
const OVERLAPS = ["0", "1", "24", "168"];
const ADDRESS = `${(process.env.NEXT_PUBLIC_SUPABASE_URL ?? "").replace(/\/+$/, "")}/functions/v1/api-gateway/api/v1/shipments`;
/** Message keys cannot hold a dot. */
const rightKey = (right: string) => `rightNames.${right.replaceAll(".", "_")}`;

/** The keys one client's own system uses to create shipments and read their status. */
export function ApiKeys() {
  const { can, userId, organization, scopeId } = usePortal();
  return can(API_KEYS) ? (
    <Keys key={JSON.stringify([userId, organization?.id, scopeId])} />
  ) : (
    <AccountDenied current="keys" />
  );
}

function Keys() {
  const t = useTranslations("portal.account.keys");
  const all = useTranslations("portal.account");
  const refusal = useRefusal();
  const format = useFormat();
  const [adding, setAdding] = React.useState(false);
  const [secret, setSecret] = React.useState<Secret | null>(null);
  const [stopped, setStopped] = React.useState<string | null>(null);
  const { userId, organization, scopeId } = usePortal();
  const locale = useLocale();
  const keys = useQuery({
    queryKey: [...KEY, userId, organization?.id, scopeId],
    queryFn: () =>
      createUiClient().rpc<KeyList>("client_api_keys_list_v1", {
        p_args: { limit: SHOWN },
      }),
  });
  const data = keys.isError ? undefined : keys.data;
  const scopeLabel = apiKeyLabels(data?.scopes, locale, (right) =>
    t.has(rightKey(right)) ? t(rightKey(right)) : right,
  );
  const eligible = new Set(data?.rights);
  const canMake = Boolean(data?.enabled && eligible.size);
  const state = (row: ApiKey): { label: string; tone: Tone } =>
    row.problem
      ? { label: t("notWorking"), tone: "neutral" }
      : row.replaced
        ? { label: t("replaced"), tone: "warning" }
        : { label: t("working"), tone: "success" };
  const rights = (row: ApiKey) => row.rights.map(scopeLabel).join(" · ");

  return (
    <Screen data-testid="portal-keys-ready">
      <AccountHead
        current="keys"
        actions={
          canMake && !adding && !secret ? (
            <ActionButton
              kind="main"
              icon="plus"
              data-testid="portal-keys-create"
              onClick={() => {
                setStopped(null);
                setAdding(true);
              }}
            >
              {t("create")}
            </ActionButton>
          ) : null
        }
      />
      {secret ? (
        <OnceOnly secret={secret} onDone={() => setSecret(null)} />
      ) : null}
      {stopped ? (
        <Notice tone="success" icon="check" role="status">
          {t("stoppedNow", { name: stopped })}
        </Notice>
      ) : null}
      {keys.isPending ? (
        <Card aria-busy="true" aria-label={all("loading")}>
          <LoadingRows rows={5} />
        </Card>
      ) : !data ? (
        <Notice
          tone="danger"
          role="alert"
          actions={
            <ActionButton size="sm" onClick={() => void keys.refetch()}>
              {all("retry")}
            </ActionButton>
          }
        >
          {refusal(keys.error, all("loadFailed"))}
        </Notice>
      ) : (
        <>
          {!data.enabled ? (
            <Notice role="status">{t("off")}</Notice>
          ) : !data.rights?.length ? (
            <Notice role="status">{t("noRights")}</Notice>
          ) : (
            <p className="text-ui-muted">{t("about")}</p>
          )}
          {adding && canMake ? (
            <CreateForm
              key={JSON.stringify([data.rights, Array.isArray(data.scopes)])}
              scopeLabel={scopeLabel}
              supportsLimits={Array.isArray(data.scopes)}
              rights={data.rights}
              senders={data.senders}
              onClose={(made) => {
                setAdding(false);
                setSecret(made);
              }}
            />
          ) : null}
          {data.enabled || data.items.length ? (
            <Workbench<ApiKey>
              id="client-api-keys"
              label={all("tabs.keys")}
              source={{ rows: data.items }}
              rowId={(row) => row.id}
              title={(row) => row.name}
              status={state}
              sub={rights}
              subEnd={(row) =>
                format.dateTime(row.last_used_at) || t("neverUsed")
              }
              views={[
                { key: "all", label: t("views.all") },
                {
                  key: "working",
                  label: t("views.working"),
                  match: (row) => !row.problem,
                },
                {
                  key: "stopped",
                  label: t("views.stopped"),
                  match: (row) => Boolean(row.problem),
                },
              ]}
              columns={[
                { key: "name", label: t("name"), sortable: true },
                { key: "prefix", label: t("starts"), mono: true },
                { key: "rights", label: t("rights"), value: rights },
                {
                  key: "sender_name",
                  label: t("sender"),
                  value: (row) => row.sender_name ?? t("anySender"),
                },
                {
                  key: "last_used_at",
                  label: t("lastUsed"),
                  sortable: true,
                  value: (row) =>
                    format.dateTime(row.last_used_at) || t("neverUsed"),
                  order: (row) => row.last_used_at ?? "",
                },
                {
                  key: "expires_at",
                  label: t("until"),
                  sortable: true,
                  value: (row) => format.dateTime(row.expires_at) || t("noEnd"),
                  order: (row) => row.expires_at ?? "9999",
                },
                {
                  key: "state",
                  label: t("state"),
                  value: (row) => state(row).label,
                  cell: (row) => (
                    <Chip tone={state(row).tone}>{state(row).label}</Chip>
                  ),
                },
              ]}
              panel={(row) => (
                <KeyPanel
                  key={JSON.stringify([row.id, data.rights, data.enabled])}
                  eligible={canMake && row.rights.every((r) => eligible.has(r))}
                  row={row}
                  rights={rights(row)}
                  scopeLabel={scopeLabel}
                  onReplaced={(made) => {
                    setStopped(null);
                    setSecret(made);
                  }}
                  onStopped={setStopped}
                  // On a phone the panel covers the page, so the new key shows here too.
                  notice={
                    secret?.replaces === row.id ? (
                      <OnceOnly
                        secret={secret}
                        onDone={() => setSecret(null)}
                      />
                    ) : null
                  }
                />
              )}
              empty={t("empty")}
              testId="portal-keys-table"
            />
          ) : null}
          {data.enabled ? <HowTo /> : null}
        </>
      )}
    </Screen>
  );
}

function OnceOnly({ secret, onDone }: { secret: Secret; onDone: () => void }) {
  const t = useTranslations("portal.account.keys");
  return (
    <Notice
      tone="warning"
      role="status"
      actions={
        <ActionButton size="sm" onClick={onDone}>
          {t("done")}
        </ActionButton>
      }
    >
      <p className="font-medium">{t("onceTitle", { name: secret.name })}</p>
      <div className="mt-1 flex items-center gap-2">
        <code
          dir="ltr"
          className="min-w-0 break-all font-mono text-xs"
          data-evidence-mask="secret"
        >
          {secret.value}
        </code>
        <CopyFieldButton value={secret.value} label={t("secret")} />
      </div>
    </Notice>
  );
}

function CreateForm({
  scopeLabel,
  supportsLimits,
  rights,
  senders,
  onClose,
}: {
  scopeLabel: (key: string) => string;
  supportsLimits: boolean;
  rights: string[];
  senders: KeyList["senders"];
  onClose: (made: Secret | null) => void;
}) {
  const t = useTranslations("portal.account.keys");
  const refusal = useRefusal();
  const queries = useQueryClient();
  const format = useFormat();
  const [input, setInput] = React.useState({ networks: "", hour: "", day: "" });
  const limits = React.useMemo(() => keyLimits(input), [input]);
  const [name, setName] = React.useState("");
  const [chosen, setChosen] = React.useState<string[]>([]);
  const [sender, setSender] = React.useState("");
  const [endDate, setEndDate] = React.useState("");
  const [checked, setChecked] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const networkError = limits.tooMany
    ? t("tooManyRanges", { max: format.number(MAX_NETWORKS) })
    : limits.invalid >= 0
      ? t("badRange", { index: format.number(limits.invalid + 1) })
      : undefined;

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setChecked(true);
    if (!limits.args) {
      const details = event.currentTarget.querySelector("details");
      if (details) details.open = true;
      return;
    }
    if (busy || !name.trim() || !chosen.length) return;
    setBusy(true);
    setError(null);
    try {
      // Not retried: a second try could make a second key that nobody has seen.
      const made = await createUiClient().rpc<Made>(
        "client_api_keys_create_v1",
        {
          p_args: {
            ...limits.args,
            name: name.trim(),
            rights: chosen,
            sender_id: sender || null,
            end_date: endDate || null,
          },
        },
        { retries: 0 },
      );
      onClose({ name: made.key.name, value: made.secret });
    } catch (cause) {
      setError(refusal(cause, t("failed")));
      setBusy(false);
    } finally {
      await queries.invalidateQueries({ queryKey: KEY });
    }
  };

  return (
    <Card title={t("create")}>
      <form
        className="grid gap-4 sm:grid-cols-2"
        onSubmit={submit}
        noValidate
        data-testid="portal-keys-form"
      >
        <Field
          htmlFor="key-name"
          label={t("name")}
          hint={t("nameHint")}
          error={checked && !name.trim() ? t("enterName") : undefined}
        >
          <input
            className={fieldClasses}
            dir="auto"
            autoComplete="off"
            maxLength={80}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <Field htmlFor="key-end" label={t("endDate")} optional={t("optional")}>
          <input
            type="date"
            className={fieldClasses}
            value={endDate}
            onChange={(event) => setEndDate(event.target.value)}
          />
        </Field>
        <fieldset>
          <legend className="mb-1 font-medium">{t("rights")}</legend>
          {rights.map((right) => (
            <label key={right} className="flex min-h-[44px] items-center gap-2">
              <input
                type="checkbox"
                className="h-4 w-4 accent-[rgb(var(--ui-accent))]"
                checked={chosen.includes(right)}
                onChange={(event) =>
                  setChosen(
                    event.target.checked
                      ? [...chosen, right]
                      : chosen.filter((entry) => entry !== right),
                  )
                }
              />
              <bdi className="min-w-0 break-words">{scopeLabel(right)}</bdi>
            </label>
          ))}
          {checked && !chosen.length ? (
            <p role="alert" className="text-[13px] text-ui-danger">
              {t("chooseRight")}
            </p>
          ) : null}
        </fieldset>
        <Field htmlFor="key-sender" label={t("sender")}>
          <select
            className={fieldClasses}
            value={sender}
            onChange={(event) => setSender(event.target.value)}
          >
            <option value="">{t("anySender")}</option>
            {senders.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.name}
              </option>
            ))}
          </select>
        </Field>
        {supportsLimits && (
          <div className="sm:col-span-2">
            <Technical label={t("limits")}>
              <div className="grid gap-4 pt-2 sm:grid-cols-2">
                <Field
                  htmlFor="key-networks"
                  className="sm:col-span-2"
                  label={t("allowedRanges")}
                  optional={t("optional")}
                  hint={t("networkHint")}
                  error={checked ? networkError : undefined}
                >
                  <textarea
                    rows={3}
                    autoComplete="off"
                    spellCheck={false}
                    dir="auto"
                    className={fieldClasses}
                    value={input.networks}
                    onChange={(event) =>
                      setInput({ ...input, networks: event.target.value })
                    }
                  />
                </Field>
                {(["hour", "day"] as const).map((period) => (
                  <Field
                    key={period}
                    htmlFor={`key-${period}`}
                    label={t(`${period}Quota`)}
                    optional={t("optional")}
                    error={
                      checked && limits[period] === null
                        ? t("badQuota", { max: format.number(MAX_QUOTA) })
                        : undefined
                    }
                  >
                    <input
                      inputMode="numeric"
                      autoComplete="off"
                      className={fieldClasses}
                      value={input[period]}
                      onChange={(event) =>
                        setInput({ ...input, [period]: event.target.value })
                      }
                    />
                  </Field>
                ))}
              </div>
            </Technical>
          </div>
        )}
        {error ? (
          <Notice tone="danger" role="alert" className="sm:col-span-2">
            {error}
          </Notice>
        ) : null}
        <div className="flex flex-wrap justify-end gap-2 sm:col-span-2">
          <ActionButton onClick={() => onClose(null)}>
            {t("cancel")}
          </ActionButton>
          <ActionButton type="submit" kind="main" busy={busy}>
            {t("make")}
          </ActionButton>
        </div>
      </form>
    </Card>
  );
}

function KeyPanel({
  eligible,
  scopeLabel,
  row,
  rights,
  onReplaced,
  onStopped,
  notice,
}: {
  scopeLabel: (key: string) => string;
  eligible: boolean;
  row: ApiKey;
  rights: string;
  onReplaced: (made: Secret) => void;
  onStopped: (name: string) => void;
  notice: React.ReactNode;
}) {
  const t = useTranslations("portal.account.keys");
  const refusal = useRefusal();
  const format = useFormat();
  const queries = useQueryClient();
  const { userId, organization, scopeId } = usePortal();
  const [asking, setAsking] = React.useState<"replace" | "stop" | null>(null);
  const [overlap, setOverlap] = React.useState("0");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  // Rotation requires all assigned rights even when the old key has reached its quota.
  const replaceable =
    eligible &&
    !row.replaced &&
    [null, "owner", "quota_hour", "quota_day"].includes(row.problem);

  const run = async (action: "replace" | "stop") => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const client = createUiClient();
      if (action === "replace") {
        const made = await client.rpc<Made>(
          "client_api_keys_replace_v1",
          { p_args: { key_id: row.id, overlap_hours: Number(overlap) } },
          { retries: 0 },
        );
        onReplaced({
          name: made.key.name,
          value: made.secret,
          replaces: row.id,
        });
      } else {
        await client.rpc("client_api_keys_stop_v1", {
          p_args: { key_id: row.id },
        });
        onStopped(row.name);
      }
      setAsking(null);
    } catch (cause) {
      setError(refusal(cause, t("failed")));
    } finally {
      setBusy(false);
      await queries.invalidateQueries({ queryKey: KEY });
    }
  };

  return (
    <div className="flex flex-col gap-4" data-testid="portal-keys-panel">
      {notice}
      {row.problem && t.has(`problems.${row.problem}`) ? (
        <Notice tone="warning">{t(`problems.${row.problem}`)}</Notice>
      ) : null}
      <Facts
        items={[
          { label: t("starts"), value: row.prefix, mono: true },
          { label: t("rights"), value: rights },
          { label: t("sender"), value: row.sender_name ?? t("anySender") },
          {
            label: t("lastUsed"),
            value: format.dateTime(row.last_used_at) || t("neverUsed"),
          },
          {
            label: t("until"),
            value: format.dateTime(row.expires_at) || t("noEnd"),
          },
          { label: t("stoppedAt"), value: format.dateTime(row.stopped_at) },
          { label: t("created"), value: format.dateTime(row.created_at) },
          { label: t("by"), value: row.owner_name },
          { label: t("limit"), value: format.number(row.rate_limit_per_hour) },
          ...apiKeyFacts(row, format.number, t),
        ].filter((fact) => fact.value)}
      />
      <ApiKeyUsage
        row={row}
        organizationId={organization?.id}
        clientId={row.client_id ?? scopeId ?? ""}
        userId={userId}
        load={(p_args) =>
          createUiClient().rpc(
            "client_api_keys_usage_v1",
            { p_args },
            { retries: 0 },
          )
        }
        scopeLabel={scopeLabel}
        t={t}
        number={format.number}
        dateTime={format.dateTime}
        button={(label, onClick, disabled) => (
          <ActionButton size="sm" disabled={disabled} onClick={onClick}>
            {label}
          </ActionButton>
        )}
      />
      {error ? (
        <Notice tone="danger" role="alert">
          {error}
        </Notice>
      ) : null}
      {asking === "replace" ? (
        <Field htmlFor="key-overlap" label={t("replaceAsk")}>
          <select
            className={fieldClasses}
            value={overlap}
            onChange={(event) => setOverlap(event.target.value)}
          >
            {OVERLAPS.map((hours) => (
              <option key={hours} value={hours}>
                {t(`overlaps.${hours}`)}
              </option>
            ))}
          </select>
        </Field>
      ) : asking === "stop" ? (
        <p>{t("stopAsk", { name: row.name })}</p>
      ) : null}
      {asking ? (
        <div className="flex flex-wrap gap-2">
          <ActionButton
            kind={asking === "stop" ? "danger" : "line"}
            busy={busy}
            onClick={() => void run(asking)}
          >
            {t(asking === "stop" ? "stopNow" : "makeNew")}
          </ActionButton>
          <ActionButton onClick={() => setAsking(null)}>
            {t("cancel")}
          </ActionButton>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          {replaceable ? (
            <ActionButton icon="rotate" onClick={() => setAsking("replace")}>
              {t("replace")}
            </ActionButton>
          ) : null}
          {row.stopped_at || row.problem === "ended" ? null : (
            <ActionButton onClick={() => setAsking("stop")}>
              {t("stop")}
            </ActionButton>
          )}
        </div>
      )}
    </div>
  );
}

function HowTo() {
  const t = useTranslations("portal.account.keys");
  const lines = [
    { label: t("howCreate"), value: `POST ${ADDRESS}` },
    { label: t("howRead"), value: `GET ${ADDRESS}/REFERENCE` },
    { label: t("howHeader"), value: "Authorization: Bearer <key>" },
  ];
  return (
    <Technical label={t("how")}>
      <div className="flex flex-col gap-3 p-4">
        {lines.map(({ label, value }) => (
          <div key={label}>
            <p className="font-medium">{label}</p>
            <div className="flex items-center gap-2">
              <code dir="ltr" className="min-w-0 break-all font-mono text-xs">
                {value}
              </code>
              <CopyFieldButton value={value} label={label} />
            </div>
          </div>
        ))}
        <p className="text-ui-muted">{t("howReference")}</p>
        <p className="text-ui-muted">{t("howOnly")}</p>
      </div>
    </Technical>
  );
}
