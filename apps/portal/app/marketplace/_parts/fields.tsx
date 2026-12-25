"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { cn } from "@masarx/ui/client";
import { JsonSchemaForm } from "../../../../../packages/ui/src/json-schema-form";
import { ActionButton, Field, fieldClasses } from "../../_kit";
import { useFormat, usePortal } from "../../_kit/client";
import {
  allowedVisibility,
  rec,
  str,
  type Rec,
  type Visibility,
} from "./records";
import { choicesOf, type FieldError, type SchemaField } from "./schema";
import type { Words } from "./words";

const optionClasses = (on: boolean) =>
  cn(
    "flex min-h-[44px] cursor-pointer items-start gap-2.5 rounded-[var(--ui-radius-control)] border px-3 py-2.5 focus-within:ring-2 focus-within:ring-ui-accent",
    on
      ? "border-ui-accent bg-ui-accent-soft text-ui-accent-soft-ink"
      : "border-ui-border-strong bg-ui-surface hover:bg-ui-highlight",
  );

/** A question answered by picking one card. */
export function Choices<V extends string>({
  name,
  label,
  options,
  value,
  onChange,
  disabled,
  className,
  labelHidden,
}: {
  name: string;
  label: string;
  /** When the dialog's title already asks the question. */
  labelHidden?: boolean;
  options: { value: V; label: string; note?: string }[];
  value: V;
  onChange: (value: V) => void;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <fieldset disabled={disabled} className="min-w-0">
      <legend className={labelHidden ? "sr-only" : "mb-1.5 font-medium"}>
        {label}
      </legend>
      <div className={cn("grid gap-2", className)}>
        {options.map((option) => (
          <label
            key={option.value}
            className={optionClasses(option.value === value)}
          >
            <input
              type="radio"
              name={name}
              value={option.value}
              checked={option.value === value}
              onChange={() => onChange(option.value)}
              className="mt-0.5 h-4 w-4 shrink-0 accent-[rgb(var(--ui-accent))] focus-visible:outline-none"
            />
            <span className="min-w-0">
              <span className="block font-medium">{option.label}</span>
              {option.note ? (
                <span className="mt-0.5 block text-[13px] text-ui-muted">
                  {option.note}
                </span>
              ) : null}
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

const NUMERIC = { number: "decimal", integer: "numeric" } as const;

/** The fields of the chosen request kind, whatever the organization configured. */
export function SchemaFields({
  fields,
  values,
  errors,
  onChange,
  disabled,
  words,
  idPrefix,
}: {
  fields: SchemaField[];
  values: Rec;
  errors: Record<string, FieldError>;
  onChange: (key: string, value: unknown) => void;
  disabled?: boolean;
  words: Words;
  idPrefix: string;
}) {
  const t = useTranslations("portal.marketplace");
  const format = useFormat();
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      {fields.map(({ key, schema, kind, required }) => {
        const id = `${idPrefix}-${key}`;
        const label = words.field(key, schema.title);
        const code = errors[key];
        const error = code
          ? t(`fieldErrors.${code}`, {
              min: format.number(schema.minimum),
              max: format.number(schema.maximum),
            })
          : undefined;
        const optional = required ? undefined : t("optional");
        const set = (
          event: React.ChangeEvent<
            HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
          >,
        ) => onChange(key, event.target.value);
        const text =
          typeof values[key] === "string" ? (values[key] as string) : "";
        const common = {
          value: text,
          onChange: set,
          disabled,
          required,
          className: fieldClasses,
          "data-testid": id,
        };
        if (kind === "check") {
          return (
            <label
              key={key}
              className="flex min-h-[44px] items-center gap-2.5 font-medium sm:self-end"
            >
              <input
                id={id}
                data-testid={id}
                type="checkbox"
                checked={Boolean(values[key])}
                disabled={disabled}
                onChange={(event) => onChange(key, event.target.checked)}
                className="h-4 w-4 accent-[rgb(var(--ui-accent))]"
              />
              {label}
            </label>
          );
        }
        if (kind === "custom") {
          return (
            <div key={key} className="sm:col-span-2">
              <JsonSchemaForm
                schema={{
                  type: "object",
                  properties: { [key]: { ...schema, title: label } },
                  required: required ? [key] : [],
                }}
                value={values[key] === undefined ? {} : { [key]: values[key] }}
                onChange={(next) => onChange(key, rec(next)[key])}
                disabled={disabled}
                testIdPrefix={idPrefix}
                labels={{
                  selectRequired: t("choose"),
                  selectOptional: t("choose"),
                  addItem: t("add"),
                  removeItem: t("remove"),
                  noItems: t("nothingAdded"),
                  noEditableFields: t("nothingAdded"),
                }}
              />
              {error ? (
                <p role="alert" className="mt-1.5 text-[13px] text-ui-danger">
                  {error}
                </p>
              ) : null}
            </div>
          );
        }
        return (
          <Field
            key={key}
            htmlFor={id}
            label={label}
            optional={optional}
            error={error}
            hint={
              str(schema.description) ||
              (kind === "list" ? t("listHint") : undefined)
            }
            className={kind === "long" ? "sm:col-span-2" : undefined}
          >
            {kind === "choice" ? (
              <select {...common}>
                <option value="">{t("choose")}</option>
                {choicesOf(schema).map((choice) => (
                  <option key={choice.value} value={choice.value}>
                    {words.choice(choice.value, choice.label)}
                  </option>
                ))}
              </select>
            ) : kind === "long" ? (
              <textarea
                {...common}
                rows={3}
                className={cn(fieldClasses, "py-2")}
              />
            ) : (
              <input
                {...common}
                type={
                  kind === "date"
                    ? "date"
                    : kind === "datetime"
                      ? "datetime-local"
                      : "text"
                }
                inputMode={
                  kind === "number" || kind === "integer"
                    ? NUMERIC[kind]
                    : undefined
                }
              />
            )}
          </Field>
        );
      })}
    </div>
  );
}

export type Audience = { visibility: Visibility; partners: string[] };

export function useAllowedVisibility(kindKey: string) {
  const { organization } = usePortal();
  const { data } = useQuery({
    queryKey: ["marketplace-visibility", organization?.id, kindKey],
    enabled: Boolean(kindKey),
    queryFn: () =>
      createUiClient().marketplaceVisibilityPolicy({
        organization_id: organization?.id ?? null,
        request_kind_key: kindKey,
      }),
  });
  // While it is unknown the usual two are offered; the server refuses what is turned off.
  return allowedVisibility(data);
}

/** Who can see a request: chosen partners, all partners or anyone, as far as the organization allows. */
export function AudienceFields({
  value,
  onChange,
  allowed,
  disabled,
  error,
  name,
  labelHidden,
}: {
  value: Audience;
  onChange: (value: Audience) => void;
  allowed: Visibility[];
  disabled?: boolean;
  error?: string;
  name: string;
  labelHidden?: boolean;
}) {
  const t = useTranslations("portal.marketplace");
  const options = allowed.includes(value.visibility)
    ? allowed
    : [value.visibility, ...allowed];
  return (
    <div className="flex flex-col gap-3">
      <Choices
        name={name}
        labelHidden={labelHidden}
        label={t("audience.label")}
        value={value.visibility}
        disabled={disabled}
        onChange={(visibility) => onChange({ ...value, visibility })}
        className="sm:grid-cols-2"
        options={options.map((option) => ({
          value: option,
          label: t(`audience.${option}`),
          note:
            option === "private_pool"
              ? t("audience.chosen", { count: value.partners.length })
              : t(`audience.${option}Note`),
        }))}
      />
      {value.visibility === "private_pool" ? (
        <PartnerPicker
          value={value.partners}
          disabled={disabled}
          error={error}
          onChange={(partners) => onChange({ ...value, partners })}
        />
      ) : null}
    </div>
  );
}

function PartnerPicker({
  value,
  onChange,
  disabled,
  error,
}: {
  value: string[];
  onChange: (value: string[]) => void;
  disabled?: boolean;
  error?: string;
}) {
  const t = useTranslations("portal.marketplace");
  const { organization } = usePortal();
  const [search, setSearch] = React.useState("");
  const partners = useQuery({
    queryKey: ["marketplace-partners"],
    queryFn: async () => {
      const page = await createUiClient().listResource(
        "marketplace_participants",
        {},
        200,
        0,
        { key: "display_name", direction: "asc" },
      );
      const byId = new Map<string, string>();
      for (const row of page.items ?? []) {
        const id = str(row.organization_id);
        if (id && (str(row.status) === "approved" || value.includes(id)))
          byId.set(id, str(row.display_name) || str(row.name));
      }
      return [...byId]
        .map(([id, name]) => ({ id, name }))
        .filter((partner) => partner.name);
    },
  });
  const all = (partners.data ?? []).filter(
    (partner) => partner.id !== organization?.id,
  );
  const shown = all.filter((partner) =>
    partner.name
      .toLocaleLowerCase()
      .includes(search.trim().toLocaleLowerCase()),
  );
  const errorId = React.useId();
  return (
    <fieldset
      disabled={disabled}
      aria-describedby={error ? errorId : undefined}
      className="min-w-0 rounded-[var(--ui-radius-control)] border border-ui-border-strong"
    >
      <legend className="sr-only">{t("audience.partners")}</legend>
      {all.length > 8 ? (
        <div className="border-b border-ui-border p-2">
          <input
            type="search"
            aria-label={t("audience.search")}
            placeholder={t("audience.search")}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            className={fieldClasses}
          />
        </div>
      ) : null}
      {partners.isPending ? (
        <p role="status" className="p-3 text-ui-muted">
          {t("loading")}
        </p>
      ) : null}
      {partners.isError ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 p-3">
          <span className="flex-1">{t("audience.failed")}</span>
          <ActionButton
            size="sm"
            icon="refresh"
            onClick={() => void partners.refetch()}
          >
            {t("retry")}
          </ActionButton>
        </div>
      ) : null}
      {partners.isSuccess && !shown.length ? (
        <p className="p-3 text-ui-muted">
          {search ? t("audience.noMatch") : t("audience.none")}
        </p>
      ) : null}
      <div className="max-h-56 overflow-y-auto">
        {shown.map((partner) => (
          <label
            key={partner.id}
            className="flex min-h-[44px] cursor-pointer items-center gap-2.5 px-3 hover:bg-ui-highlight"
          >
            <input
              type="checkbox"
              checked={value.includes(partner.id)}
              onChange={() =>
                onChange(
                  value.includes(partner.id)
                    ? value.filter((id) => id !== partner.id)
                    : [...value, partner.id],
                )
              }
              className="h-4 w-4 accent-[rgb(var(--ui-accent))]"
            />
            <bdi>{partner.name}</bdi>
          </label>
        ))}
      </div>
      {error ? (
        <p
          id={errorId}
          role="alert"
          className="border-t border-ui-border p-3 text-[13px] text-ui-danger"
        >
          {error}
        </p>
      ) : null}
    </fieldset>
  );
}
