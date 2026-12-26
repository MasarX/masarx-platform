"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { cn } from "@masarx/ui/client";
import { useUnsavedChangesGuard } from "../../../../../packages/ui/src/use-unsaved-changes";
import {
  ActionButton,
  Blank,
  Card,
  Chip,
  Facts,
  Field,
  fieldClasses,
  Notice,
  PageHead,
  Screen,
  Technical,
} from "../../_kit";
import { usePortal } from "../../_kit/client";
import { SearchBox } from "../../access/_parts/my-access";
import { useAccessWords } from "../../access/_parts/use-access-words";
import { NOT_SENT } from "./request";
import { SendCard, SentCard } from "./send-card";
import {
  badContacts,
  GROUP_ORDER,
  hasHidden,
  HIDDEN,
  settingChanges,
  settingFields,
  settingGroup,
  valueAt,
  withValue,
  type Path,
  type SettingField,
} from "./settings-model";
import { submitSettingsChange } from "./submit-settings";

export type SettingCategory = {
  key: string;
  label: string | null;
  scopes: string[];
};
export type CurrentSetting = {
  state: "ready" | "choose" | "noScopes" | "tenantOnly" | "denied" | "failed";
  value: unknown;
  /** Only for the printing service: whether it is set up. */
  configured: boolean | null;
  detail: string | null;
  from: string | null;
  versionId: string | null;
  resolutionId: string | null;
};

const PREFIX = "portal-settings-request";
const readable = (key: string | number) => {
  const words = String(key).replace(/[_.]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

export function SettingsRequest({
  categories,
  category,
  scopeType,
  scopeId,
  organizationId,
  current,
}: {
  categories: SettingCategory[];
  category: string;
  scopeType: string;
  scopeId: string;
  organizationId: string;
  current: CurrentSetting;
}) {
  const t = useTranslations("portal.settings.change");
  const words = useAccessWords();
  const router = useRouter();
  const { href } = usePortal();
  const [waiting, go] = React.useTransition();
  const [result, send, busy] = React.useActionState(
    submitSettingsChange,
    NOT_SENT,
  );
  const [draft, setDraft] = React.useState<unknown>(current.value);
  const [code, setCode] = React.useState<string | null>(null);
  const [reason, setReason] = React.useState("");
  const [start, setStart] = React.useState("");
  const [search, setSearch] = React.useState("");
  const [address, setAddress] = React.useState("");
  const [secret, setSecret] = React.useState("");

  const provider = category === "label_provider";
  const ready = current.state === "ready";
  const sent = result.status === "success";
  const changes = React.useMemo(
    () => (provider ? [] : settingChanges(current.value, draft)),
    [provider, current.value, draft],
  );
  const badCode = code !== null && !parses(code);
  const wrongContacts = badContacts(category, draft);
  const providerChanges = [
    address.trim() ? t("provider.newAddress") : "",
    secret.trim() ? t("provider.newKey") : "",
  ].filter(Boolean);
  const count = provider ? providerChanges.length : changes.length;
  const dirty = !sent && (count > 0 || badCode || Boolean(reason || start));

  useUnsavedChangesGuard({
    enabled: true,
    isSubmitting: busy,
    hasChanges: dirty,
    warningMessage: t("leave"),
  });

  const name = (entry: SettingCategory) => {
    if (t.has(`names.${entry.key.replace(/\./g, "_")}`))
      return t(`names.${entry.key.replace(/\./g, "_")}`);
    return entry.label ?? readable(entry.key.replace(/_policy$/, ""));
  };
  const label = (part: string | number) =>
    t.has(`fields.${part}`) ? t(`fields.${part}`) : readable(part);
  const pathLabel = (path: Path) => path.map(label).join(t("then"));
  const show = (value: unknown): string =>
    value === undefined || value === ""
      ? t("empty")
      : typeof value === "boolean"
        ? t(value ? "on" : "off")
        : value === HIDDEN
          ? t("hidden")
          : Array.isArray(value) &&
              value.every((entry) => typeof entry !== "object")
            ? value.join(t("comma")) || t("empty")
            : typeof value === "object"
              ? t("severalValues")
              : String(value);

  const chosen = categories.find((entry) => entry.key === category)!;
  const query = search.trim().toLowerCase();
  const groups = GROUP_ORDER.map((group) => ({
    group,
    entries: categories.filter(
      (entry) =>
        settingGroup(entry.key) === group &&
        (!query ||
          `${name(entry)} ${t(`groups.${group}`)}`
            .toLowerCase()
            .includes(query)),
    ),
  })).filter((entry) => entry.entries.length > 0);

  const open = (next: {
    category?: string;
    scopeType?: string;
    scopeId?: string;
  }) => {
    if (dirty && !window.confirm(t("leave"))) return;
    const params = new URLSearchParams({ category: next.category ?? category });
    const type = next.scopeType ?? (next.category ? "" : scopeType);
    if (type) params.set("scope_type", type);
    if (next.scopeId ?? (type === scopeType ? scopeId : ""))
      params.set("scope_id", next.scopeId ?? scopeId);
    go(() => router.push(`${href("/settings/request")}?${params}`));
  };

  const edit = (path: Path, value: unknown) => {
    const next = withValue(draft, path, value);
    setDraft(next);
    if (code !== null) setCode(JSON.stringify(next, null, 2));
  };

  // The current values decide which rows exist; a value added in the code view shows after the change is approved.
  const fields = settingFields(current.value);
  const editable = fields.filter((field) => field.kind !== "code");
  const sections = [
    ...new Set(
      editable.map((field) =>
        field.path.length > 1 ? String(field.path[0]) : "",
      ),
    ),
  ];

  if (sent) {
    return (
      <Screen narrow data-testid={`${PREFIX}-ready`}>
        <PageHead
          title={t("title")}
          back={{ href: href("/settings/readiness"), label: t("back") }}
        />
        <SentCard result={result} prefix={PREFIX} again="/settings/request" />
      </Screen>
    );
  }

  const nav = (
    <Card className="max-lg:hidden">
      <SearchBox value={search} onChange={setSearch} label={t("search")} />
      <nav
        aria-label={t("choose")}
        className="mt-2 max-h-[65vh] overflow-y-auto"
      >
        {groups.length === 0 ? (
          <p className="py-3 text-ui-muted">{t("noMatch")}</p>
        ) : null}
        {groups.map(({ group, entries }) => (
          <details
            key={`${group}-${Boolean(query)}`}
            open={Boolean(query) || group === settingGroup(category)}
          >
            <summary className="flex min-h-[36px] cursor-pointer items-center rounded text-[13px] font-semibold text-ui-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent">
              {t(`groups.${group}`)}
            </summary>
            <ul>
              {entries.map((entry) => (
                <li key={entry.key}>
                  <button
                    type="button"
                    aria-current={entry.key === category ? "true" : undefined}
                    onClick={() => open({ category: entry.key })}
                    className={cn(
                      "min-h-[34px] w-full rounded-[var(--ui-radius-control)] px-3 py-1.5 text-start hover:bg-ui-highlight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ui-accent",
                      entry.key === category &&
                        "bg-ui-accent-soft font-semibold text-ui-accent-soft-ink",
                    )}
                  >
                    {name(entry)}
                  </button>
                </li>
              ))}
            </ul>
          </details>
        ))}
      </nav>
    </Card>
  );

  return (
    <Screen data-testid={`${PREFIX}-ready`} aria-busy={waiting}>
      <PageHead
        title={t("title")}
        back={{ href: href("/settings/readiness"), label: t("back") }}
      />
      <div className="grid items-start gap-4 lg:grid-cols-[230px_minmax(0,1fr)] xl:grid-cols-[230px_minmax(0,1fr)_320px]">
        {nav}
        <div
          className={cn("flex min-w-0 flex-col gap-4", waiting && "opacity-60")}
        >
          <Card title={name(chosen)}>
            <div
              data-testid={`${PREFIX}-preview`}
              className="grid gap-4 border-b border-ui-border/60 pb-4 sm:grid-cols-2"
            >
              <Field
                label={t("setting")}
                htmlFor={`${PREFIX}-category`}
                className="sm:col-span-2 lg:hidden"
              >
                <select
                  value={category}
                  onChange={(event) => open({ category: event.target.value })}
                  className={fieldClasses}
                  data-testid={`${PREFIX}-preview-category`}
                >
                  {GROUP_ORDER.map((group) => {
                    const entries = categories.filter(
                      (entry) => settingGroup(entry.key) === group,
                    );
                    return entries.length ? (
                      <optgroup key={group} label={t(`groups.${group}`)}>
                        {entries.map((entry) => (
                          <option key={entry.key} value={entry.key}>
                            {name(entry)}
                          </option>
                        ))}
                      </optgroup>
                    ) : null;
                  })}
                </select>
              </Field>
              <Field
                label={t("appliesTo")}
                htmlFor={`${PREFIX}-scope-type`}
                className={
                  scopeType === "tenant" || scopeType === "global" || !scopeType
                    ? "sm:col-span-2"
                    : undefined
                }
              >
                <select
                  value={scopeType}
                  disabled={chosen.scopes.length === 0 || busy}
                  onChange={(event) =>
                    open({
                      scopeType: event.target.value,
                      scopeId:
                        event.target.value === "tenant" ? organizationId : "",
                    })
                  }
                  className={fieldClasses}
                  data-testid={`${PREFIX}-preview-scope-type`}
                >
                  {chosen.scopes.map((type) => (
                    <option key={type} value={type}>
                      {words.scope(type)}
                    </option>
                  ))}
                </select>
              </Field>
              {scopeType && scopeType !== "global" && scopeType !== "tenant" ? (
                <ScopePicker
                  type={scopeType}
                  value={scopeId}
                  onPick={(id) => open({ scopeId: id })}
                />
              ) : null}
            </div>
            {current.state === "choose" ? (
              <Blank>{t("chooseScope")}</Blank>
            ) : null}
            {current.state === "noScopes" || current.state === "tenantOnly" ? (
              <Blank>{t(current.state)}</Blank>
            ) : null}
            {current.state === "denied" || current.state === "failed" ? (
              <Notice
                className="mt-4"
                tone={current.state === "denied" ? "info" : "danger"}
                data-testid={`${PREFIX}-preview-error`}
                actions={
                  current.state === "failed" ? (
                    <ActionButton
                      size="sm"
                      icon="refresh"
                      busy={waiting}
                      onClick={() => go(() => router.refresh())}
                    >
                      {t("retry")}
                    </ActionButton>
                  ) : null
                }
              >
                <p className="font-medium">
                  {t(current.state === "denied" ? "readDenied" : "readFailed")}
                </p>
                {current.detail ? (
                  <p className="mt-1 text-[13px]">{current.detail}</p>
                ) : null}
              </Notice>
            ) : null}
            {ready && provider ? (
              <div className="flex flex-col gap-4 pt-4">
                <p>
                  {t(current.configured ? "provider.set" : "provider.notSet")}
                </p>
                <Field
                  label={t("provider.address")}
                  htmlFor={`${PREFIX}-address`}
                  hint={t("provider.keep")}
                >
                  <input
                    type="url"
                    dir="ltr"
                    value={address}
                    onChange={(event) => setAddress(event.target.value)}
                    disabled={busy}
                    className={fieldClasses}
                    form={`${PREFIX}-send`}
                    name="invoke_url"
                  />
                </Field>
                <Field
                  label={t("provider.key")}
                  htmlFor={`${PREFIX}-key`}
                  hint={t("provider.keep")}
                >
                  <input
                    type="password"
                    dir="ltr"
                    autoComplete="off"
                    value={secret}
                    onChange={(event) => setSecret(event.target.value)}
                    disabled={busy}
                    className={fieldClasses}
                    form={`${PREFIX}-send`}
                    name="invoke_secret"
                  />
                </Field>
              </div>
            ) : null}
            {ready && !provider ? (
              <div className="pt-1">
                {editable.length === 0 ? <Blank>{t("codeOnly")}</Blank> : null}
                {sections.map((section) => (
                  <div key={section}>
                    {section ? (
                      <h3 className="pb-1 pt-4 text-[13px] font-semibold text-ui-muted">
                        {label(section)}
                      </h3>
                    ) : null}
                    {section === "portal_contacts" ? (
                      <p className="text-[13px] text-ui-subtle">
                        {t(
                          scopeType === "client" || scopeType === "sender"
                            ? "contactsHint.other"
                            : "contactsHint.organization",
                        )}
                      </p>
                    ) : null}
                    <div className="divide-y divide-ui-border/60">
                      {editable
                        .filter(
                          (field) =>
                            (field.path.length > 1
                              ? String(field.path[0])
                              : "") === section,
                        )
                        .map((field) => (
                          <SettingRow
                            key={field.path.join(".")}
                            field={field}
                            label={pathLabel(
                              section ? field.path.slice(1) : field.path,
                            )}
                            value={valueAt(draft, field.path)}
                            was={show(field.value)}
                            own={current.from === scopeType}
                            disabled={busy || badCode}
                            onChange={(value) => edit(field.path, value)}
                          />
                        ))}
                    </div>
                  </div>
                ))}
                {fields.length > editable.length && editable.length > 0 ? (
                  <p className="pt-3 text-[13px] text-ui-subtle">
                    {t("moreInCode", {
                      count: fields.length - editable.length,
                    })}
                  </p>
                ) : null}
              </div>
            ) : null}
          </Card>
          {current.versionId ? (
            <Technical label={t("technical")}>
              <Facts
                items={[
                  { label: t("comesFrom"), value: words.scope(current.from) },
                  {
                    label: t("versionId"),
                    value: current.versionId,
                    mono: true,
                  },
                  {
                    label: t("resolutionId"),
                    value: current.resolutionId,
                    mono: true,
                  },
                ].filter((item) => item.value)}
              />
            </Technical>
          ) : null}
        </div>
        <form
          id={`${PREFIX}-send`}
          action={send}
          data-testid={`${PREFIX}-form`}
          className="min-w-0 lg:max-xl:col-start-2"
        >
          <input type="hidden" name="category" value={category} />
          <input type="hidden" name="scope_type" value={scopeType} />
          <input type="hidden" name="scope_id" value={scopeId} />
          {provider ? null : (
            <input
              type="hidden"
              name="settings_json"
              value={code ?? (draft === null ? "" : JSON.stringify(draft))}
            />
          )}
          <SendCard
            changes={
              provider
                ? providerChanges
                : changes.map((change) =>
                    t("becomes", {
                      name: pathLabel(change.path),
                      from: show(change.from),
                      to: show(change.to),
                    }),
                  )
            }
            count={count}
            blocked={
              !ready
                ? t("blocked.notRead")
                : badCode
                  ? t("blocked.badCode")
                  : !provider && hasHidden(draft)
                    ? t("blocked.hidden")
                    : wrongContacts.length
                      ? t(`blocked.${wrongContacts[0]!}`)
                      : null
            }
            busy={busy}
            result={result}
            prefix={PREFIX}
            reasonTestId={`${PREFIX}-request-reason`}
            startTestId={`${PREFIX}-request-effective`}
            submitTestId={`${PREFIX}-request-submit`}
            reason={reason}
            onReason={setReason}
            start={start}
            onStart={setStart}
          >
            {provider || !ready ? null : (
              <>
                <ActionButton
                  kind="quiet"
                  size="sm"
                  className="self-start"
                  aria-expanded={code !== null}
                  onClick={() =>
                    setCode(
                      code === null
                        ? JSON.stringify(draft, null, 2)
                        : badCode
                          ? code
                          : null,
                    )
                  }
                >
                  {code === null ? t("code.show") : t("code.hide")}
                </ActionButton>
                {code !== null ? (
                  <Field
                    label={t("code.label")}
                    htmlFor={`${PREFIX}-code`}
                    error={badCode ? t("blocked.badCode") : undefined}
                  >
                    <textarea
                      value={code}
                      dir="ltr"
                      rows={14}
                      spellCheck={false}
                      disabled={busy}
                      onChange={(event) => {
                        setCode(event.target.value);
                        if (parses(event.target.value))
                          setDraft(JSON.parse(event.target.value));
                      }}
                      className={`${fieldClasses} py-2 font-mono text-xs`}
                      data-testid={`${PREFIX}-request-json`}
                    />
                  </Field>
                ) : null}
              </>
            )}
          </SendCard>
        </form>
      </div>
    </Screen>
  );
}

function parses(value: string) {
  try {
    return JSON.parse(value) !== null;
  } catch {
    return false;
  }
}

function SettingRow({
  field,
  label,
  value,
  was,
  own,
  disabled,
  onChange,
}: {
  field: SettingField;
  label: string;
  value: unknown;
  was: string;
  own: boolean;
  disabled: boolean;
  onChange: (value: unknown) => void;
}) {
  const t = useTranslations("portal.settings.change");
  const id = React.useId();
  const changed = JSON.stringify(value) !== JSON.stringify(field.value);
  // What is typed stays on screen while it is not a number yet.
  const [typed, setTyped] = React.useState<string | null>(null);
  const common = { id, disabled, "aria-describedby": `${id}-note` };
  let control: React.ReactNode;
  if (field.kind === "switch") {
    control = (
      <select
        {...common}
        value={String(value === true)}
        onChange={(event) => onChange(event.target.value === "true")}
        className={fieldClasses}
      >
        <option value="true">{t("on")}</option>
        <option value="false">{t("off")}</option>
      </select>
    );
  } else if (field.kind === "number") {
    control = (
      <input
        {...common}
        inputMode="decimal"
        dir="ltr"
        value={typed ?? String(value ?? "")}
        aria-invalid={
          typed !== null && !Number.isFinite(asNumber(typed)) ? true : undefined
        }
        onChange={(event) => {
          setTyped(event.target.value);
          const number = asNumber(event.target.value);
          onChange(Number.isFinite(number) ? number : field.value);
        }}
        onBlur={() => setTyped(null)}
        className={fieldClasses}
      />
    );
  } else if (field.kind === "list") {
    const lines = Array.isArray(value) ? value.join("\n") : "";
    control = (
      <textarea
        {...common}
        dir="auto"
        rows={Math.min(4, Math.max(2, lines.split("\n").length))}
        value={typed ?? lines}
        onChange={(event) => {
          setTyped(event.target.value);
          onChange(
            event.target.value
              .split("\n")
              .map((line) => line.trim())
              .filter(Boolean),
          );
        }}
        onBlur={() => setTyped(null)}
        className={`${fieldClasses} py-2`}
      />
    );
  } else {
    const hidden = field.kind === "hidden";
    control = (
      <input
        {...common}
        type={hidden ? "password" : "text"}
        autoComplete="off"
        dir="auto"
        value={value === HIDDEN ? "" : String(value ?? "")}
        placeholder={hidden ? t("hiddenPlaceholder") : undefined}
        onChange={(event) =>
          onChange(
            hidden ? typedSecret(event.target.value) : event.target.value,
          )
        }
        className={fieldClasses}
      />
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3">
      <div className="min-w-0 flex-1 basis-44">
        <label htmlFor={id} className="break-words font-medium">
          {label}
        </label>
        <p id={`${id}-note`} className="text-[13px] text-ui-subtle">
          {changed
            ? t("was", { value: was })
            : field.kind === "list"
              ? t("onePerLine")
              : own
                ? t("own")
                : t("inherited")}
        </p>
      </div>
      {changed ? <Chip tone="info">{t("changed")}</Chip> : null}
      <div className="w-full sm:w-52">{control}</div>
    </div>
  );
}

/** The type of a hidden value is not known here; the two words a switch uses are sent as a switch. */
const typedSecret = (value: string) =>
  !value ? HIDDEN : value === "true" ? true : value === "false" ? false : value;
const asNumber = (value: string) => (value.trim() ? Number(value) : Number.NaN);

/** Which client or sender: by name when this person can see the list, by ID when not. */
function ScopePicker({
  type,
  value,
  onPick,
}: {
  type: string;
  value: string;
  onPick: (id: string) => void;
}) {
  const t = useTranslations("portal.settings.change");
  const words = useAccessWords();
  const { can } = usePortal();
  const [id, setId] = React.useState(value);
  const resource =
    type === "client" ? "clients" : type === "sender" ? "senders" : null;
  const listed = Boolean(resource && can(`${resource}.read`));
  const list = useQuery({
    queryKey: ["portal-setting-scopes", resource],
    enabled: listed,
    queryFn: () =>
      createUiClient().listResource(resource!, {}, 200, 0, {
        key: "created_at",
        direction: "desc",
      }),
  });
  const items = (list.data?.items ?? []).map((item) => ({
    id: String(item.id ?? ""),
    name: String(item.name ?? item.brand_name ?? item.id ?? ""),
  }));
  if (listed && !list.isError) {
    return (
      <Field label={words.scope(type)} htmlFor={`${PREFIX}-scope-id`}>
        <select
          value={value}
          disabled={list.isPending}
          onChange={(event) => event.target.value && onPick(event.target.value)}
          className={fieldClasses}
          data-testid={`${PREFIX}-preview-scope-id`}
        >
          <option value="">{list.isPending ? t("loading") : t("pick")}</option>
          {value && !items.some((item) => item.id === value) ? (
            <option value={value}>{value}</option>
          ) : null}
          {items.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </select>
      </Field>
    );
  }
  return (
    <div className="flex items-end gap-2">
      <Field
        label={t("scopeId")}
        htmlFor={`${PREFIX}-scope-id`}
        className="flex-1"
      >
        <input
          dir="ltr"
          value={id}
          onChange={(event) => setId(event.target.value)}
          className={fieldClasses}
          data-testid={`${PREFIX}-preview-scope-id`}
        />
      </Field>
      <ActionButton
        onClick={() => onPick(id.trim())}
        disabled={!id.trim()}
        data-testid={`${PREFIX}-preview-submit`}
      >
        {t("load")}
      </ActionButton>
    </div>
  );
}
