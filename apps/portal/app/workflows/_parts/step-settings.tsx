"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { useSchemaRegistryEntry } from "../../../../../packages/ui/src/schema-registry-client";
import { ActionButton, Field, fieldClasses, Icon } from "../../_kit";
import { text, useWorkflows, type Rec } from "./data";
import { readable, useWorkflowNames } from "./names";
import { asCode, parseObject, type StepForm } from "./step-form";

const BASE = "workflow_template_step_metadata";
const object = (value: unknown): Rec => (value && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : {});
const simple = (value: unknown) => typeof value === "string" || typeof value === "number";
/** Where a step reads or writes a value. Right for whoever builds workflows, noise for everyone else. */
const isWiring = (key: string, value: unknown) => /(_|^)(path|jsonpath|key|event|system|source|when)$|^(label|kind|sub|icon)$/.test(key) || (typeof value === "string" && value.startsWith("$."));

/** The settings this action accepts: its own list, on top of the ones every step has. */
export function useStepSchema(category: string) {
  const own = useSchemaRegistryEntry(category || BASE, { staleTime: 10 * 60_000 });
  const parent = text(object(object(own.data?.schema)["x-masarx"]).extends);
  const base = useSchemaRegistryEntry(parent, { enabled: Boolean(parent), staleTime: 10 * 60_000 });
  const properties = { ...object(object(base.data?.schema).properties), ...object(object(own.data?.schema).properties) };
  return {
    properties,
    pending: own.isFetching || base.isFetching,
    schemas: [own.data?.schema, base.data?.schema].filter(Boolean) as Rec[],
    /** Without the list the settings cannot be checked, so they are not saved. */
    missing: !own.isFetching && !own.data?.schema,
  };
}

/** The first thing wrong with the settings, as the field and the rule. Null when they are right. */
export async function checkSettings(schemas: Rec[], settings: Rec): Promise<{ field: string; message: string } | null> {
  const [{ default: Ajv }, { default: addFormats }] = await Promise.all([import("ajv"), import("ajv-formats")]);
  for (const schema of schemas) {
    const ajv = new Ajv({ allErrors: true, strict: false, logger: false });
    addFormats(ajv);
    const valid = ajv.compile(schema);
    if (!valid(settings)) {
      const first = valid.errors?.[0];
      return { field: String(first?.instancePath ?? "").split("/")[1] ?? "", message: first?.message ?? "" };
    }
  }
  return null;
}

export function useSettingName() {
  const t = useTranslations("portal.templates.settings");
  return (key: string) => (/^[a-z0-9_]+$/.test(key) && t.has(`names.${key}`) ? t(`names.${key}`) : readable(key));
}

export function StepSettings({ id, form, set, locked, schema, error }: {
  id: string;
  form: StepForm;
  set: (change: Partial<StepForm>) => void;
  locked: boolean;
  schema: ReturnType<typeof useStepSchema>;
  error?: string | null;
}) {
  const t = useTranslations("portal.templates.settings");
  const name = useSettingName();
  const { settings, settingsCode } = form;
  const keys = Object.keys(settings);
  const wiring = keys.filter((key) => isWiring(key, settings[key]));
  const plain = keys.filter((key) => !wiring.includes(key));
  const more = Object.keys(schema.properties).filter((key) => !(key in settings) && ["integer", "number", "string", "boolean"].includes(text(object(schema.properties[key]).type)));
  const put = (key: string, value: unknown) => set({ settings: { ...settings, [key]: value } });
  const drop = (key: string) => set({ settings: Object.fromEntries(Object.entries(settings).filter(([entry]) => entry !== key)) });
  const row = (key: string) => (
    <SettingRow key={key} id={`${id}-${key}`} label={name(key)} settingKey={key} value={settings[key]} schema={object(schema.properties[key])} locked={locked} onChange={(value) => put(key, value)} onRemove={() => drop(key)} />
  );

  if (settingsCode !== null) {
    const wrong = parseObject(settingsCode) === null;
    return (
      <div className="flex flex-col gap-2">
        <Field label={t("code")} htmlFor={`${id}-settings-code`} error={wrong ? t("codeWrong") : error ?? undefined}>
          <textarea dir="ltr" spellCheck={false} readOnly={locked} rows={10} className={`${fieldClasses} py-2 font-mono md:text-xs`} value={settingsCode} onChange={(event) => set({ settingsCode: event.target.value })} />
        </Field>
        <div>
          <ActionButton kind="quiet" size="sm" disabled={wrong} onClick={() => set({ settings: parseObject(settingsCode) ?? {}, settingsCode: null })}>{t("asFields")}</ActionButton>
        </div>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      {plain.length ? plain.map(row) : <p className="text-ui-subtle">{t("none")}</p>}
      {wiring.length ? (
        <details>
          <summary className="inline-flex min-h-[44px] cursor-pointer items-center text-ui-muted md:min-h-[28px]">{t("wiring", { count: wiring.length })}</summary>
          <div className="mt-2 flex flex-col gap-3">{wiring.map(row)}</div>
        </details>
      ) : null}
      {error ? <p role="alert" className="text-[13px] text-ui-danger">{error}</p> : null}
      {locked ? null : (
        <div className="flex flex-wrap items-center gap-2">
          {more.length ? (
            <select
              aria-label={t("add")}
              className={`${fieldClasses} max-w-52 md:min-h-[32px]`}
              value=""
              onChange={(event) => {
                const kind = text(object(schema.properties[event.target.value]).type);
                put(event.target.value, kind === "boolean" ? true : "");
              }}
            >
              <option value="">{t("add")}</option>
              {more.map((key) => <option key={key} value={key}>{name(key)}</option>)}
            </select>
          ) : null}
          <ActionButton kind="quiet" size="sm" onClick={() => set({ settingsCode: asCode(settings) })}>{t("asCode")}</ActionButton>
        </div>
      )}
    </div>
  );
}

function SettingRow({ id, label, settingKey, value, schema, locked, onChange, onRemove }: {
  id: string;
  label: string;
  settingKey: string;
  value: unknown;
  schema: Rec;
  locked: boolean;
  onChange: (value: unknown) => void;
  onRemove: () => void;
}) {
  const t = useTranslations("portal.templates.settings");
  const kind = typeof value === "boolean" ? "boolean" : typeof value === "number" || ["integer", "number"].includes(text(schema.type)) ? "number" : "string";
  const list = Array.isArray(value) && value.every(simple);
  // Leaving out the button on a locked step keeps the fields the full width.
  const remove = locked ? null : (
    <button type="button" onClick={onRemove} aria-label={t("remove", { name: label })} title={t("remove", { name: label })} className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-[var(--ui-radius-control)] text-ui-subtle hover:bg-ui-highlight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent md:h-[38px] md:w-9">
      <Icon name="x" size={14} />
    </button>
  );
  if (kind === "boolean") {
    return (
      <div className="flex items-center gap-2">
        <label className="flex min-h-[44px] min-w-0 flex-1 items-center gap-3 md:min-h-[32px]">
          <input type="checkbox" checked={value === true} disabled={locked} onChange={(event) => onChange(event.target.checked)} className="h-5 w-5 accent-[rgb(var(--ui-accent))] md:h-4 md:w-4" />
          {label}
        </label>
        {remove}
      </div>
    );
  }
  if (value && typeof value === "object" && !list) {
    return (
      <div>
        <p className="font-medium">{label}</p>
        <p className="text-[13px] text-ui-subtle">{t("inCode")}</p>
      </div>
    );
  }
  const resource = settingKey === "child_workflow_template_id" || settingKey === "workflow_template_id" ? "workflow_templates" : settingKey === "operation_template_id" ? "operation_templates" : null;
  return (
    <div className="flex items-end gap-1">
      <Field label={label} htmlFor={id} className="flex-1">
        {resource ? (
          <RecordSelect resource={resource} value={String(value ?? "")} locked={locked} onChange={onChange} />
        ) : (
          <input
            dir="auto"
            className={fieldClasses}
            inputMode={kind === "number" ? "decimal" : undefined}
            disabled={locked}
            value={list ? (value as unknown[]).join(", ") : String(value ?? "")}
            onChange={(event) => {
              const next = event.target.value;
              if (list) onChange(next.split(",").map((item) => item.trim()).filter(Boolean));
              else onChange(kind === "number" && /^-?\d+(\.\d+)?$/.test(next.trim()) ? Number(next) : next);
            }}
          />
        )}
      </Field>
      {remove}
    </div>
  );
}

function RecordSelect({ resource, value, locked, onChange, ...props }: { resource: string; value: string; locked: boolean; onChange: (value: string) => void }) {
  const t = useTranslations("portal.templates.settings");
  const names = useWorkflowNames();
  const workflows = useWorkflows();
  const own = resource === "workflow_templates";
  const others = useQuery({
    queryKey: ["portal-step-records", resource],
    enabled: !own,
    staleTime: 5 * 60_000,
    queryFn: async () => (await createUiClient().listResource(resource, {}, 100, 0, { key: "name", direction: "asc" })).items ?? [],
  });
  const rows = (own ? (workflows.data ?? []).filter((row) => row.status === "active") : others.data ?? []).map((row) => ({ id: text(row.id), name: own ? names.workflow(row.name) : readable(row.name) }));
  return (
    <select {...props} className={fieldClasses} value={value} disabled={locked} onChange={(event) => onChange(event.target.value)}>
      <option value="">{t("choose")}</option>
      {value && !rows.some((row) => row.id === value) ? <option value={value}>{t("unavailable")}</option> : null}
      {rows.map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
    </select>
  );
}
