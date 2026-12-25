"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { formatUiError, Modal, ModalContent, ModalTitle, resolveCapabilitySet, useToast } from "@masarx/ui/client";
import { buildEditConfigByKey } from "../../../../../packages/ui/src/table/edit-config";
import { hasCapability } from "../../../../../packages/ui/src/capabilities";
import { isUuidValue } from "../../../../../packages/ui/src/resource-utils";
import { ActionButton, Field, fieldClasses, Notice } from "../../_kit";
import { usePortal, type Row } from "../../_kit/client";
import { TypedTimeNote } from "../../_kit/typed-time-note";
import { changedFields, type ResourceSpec } from "./resource-spec";
import type { Fields } from "./use-fields";
import { fromZonedInput, toZonedInput } from "./zoned";

export function useEditable(spec: ResourceSpec) {
  const { capabilities } = usePortal();
  return React.useMemo(() => {
    // Every relation in the api schema is a read-only view, and the server refuses an update to it.
    if (String((spec.resource as { relation?: string }).relation ?? "").startsWith("api.")) return new Map() as ReturnType<typeof buildEditConfigByKey>;
    const set = resolveCapabilitySet(capabilities);
    const write = spec.resource.capability_write ?? spec.resource.capability_read ?? null;
    return buildEditConfigByKey(spec.columns, hasCapability(set, write), set);
  }, [capabilities, spec]);
}

/** Changes the fields the registry marks as editable; sends only the ones that changed. */
export function EditDialog({ spec, row, fields, onClose, onDone }: { spec: ResourceSpec; row: Row; fields: Fields; onClose: () => void; onDone: () => Promise<void> }) {
  const t = useTranslations("portal.operations.edit");
  const kit = useTranslations("portal.kit.list");
  const { timeZone } = usePortal();
  const { toast } = useToast();
  const editable = [...useEditable(spec)];
  const start = (key: string, type: string): string | string[] => {
    const value = row[key];
    if (type === "multiselect") return Array.isArray(value) ? value.map(String) : value ? [String(value)] : [];
    if (type === "boolean") return value === true ? "true" : value === false ? "false" : "";
    if (type === "datetime") return toZonedInput(value, timeZone);
    if (type === "date") return value ? String(value).slice(0, 10) : "";
    return value === null || value === undefined ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
  };
  const [initial] = React.useState(() => Object.fromEntries(editable.map(([key, config]) => [key, start(key, config.editType)])));
  const [values, setValues] = React.useState(initial);
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const [error, setError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  // The registry marks many fields as plain text; what the record holds says what they are.
  const typeOf = (key: string, type: string) =>
    type !== "text" ? type
      : typeof row[key] === "boolean" ? "boolean"
        : typeof row[key] === "number" || /(^|_)(order|count)$/.test(key) ? "number"
          : isUuidValue(String(row[key] ?? "")) ? "uuid"
            : type;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const nextErrors: Record<string, string> = {};
    const patch: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(changedFields(initial, values)) as [string, string | string[]][]) {
      const type = typeOf(key, String(editable.find(([entry]) => entry === key)![1].editType));
      if (Array.isArray(value)) patch[key] = value.length ? value : null;
      else if (type === "boolean") patch[key] = value === "" ? null : value === "true";
      else if (type === "number") {
        patch[key] = value.trim() ? Number(value) : null;
        if (value.trim() && !Number.isFinite(Number(value))) nextErrors[key] = t("number");
      } else if (type === "uuid") {
        patch[key] = value.trim().toLowerCase() || null;
        if (value.trim() && !isUuidValue(value)) nextErrors[key] = t("reference");
      } else if (type === "datetime") patch[key] = value ? fromZonedInput(value, timeZone) : null;
      else if (type === "date" || type === "select") patch[key] = value || null;
      else patch[key] = value;
    }
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length) return;
    if (!Object.keys(patch).length) return onClose();
    setSaving(true);
    setError(null);
    try {
      await createUiClient().updateResource({ resource: spec.key, id: String(row[spec.idKey]), patch });
      toast({ tone: "success", title: t("saved") });
      onClose();
      await onDone();
    } catch (cause) {
      setError(formatUiError(cause, t("failed")));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal open onOpenChange={(open: boolean) => (open || saving ? undefined : onClose())}>
      <ModalContent aria-describedby={undefined} className="text-sm text-ui-ink" data-testid="portal-resource-edit">
        <ModalTitle>{t("title")}</ModalTitle>
        <form onSubmit={submit} noValidate className="mt-4 flex flex-col gap-4">
          <div className="grid max-h-[60vh] gap-4 overflow-y-auto p-1 sm:grid-cols-2">
            {editable.map(([key, config]) => {
              const type = typeOf(key, config.editType);
              const column = spec.columns.find((entry) => entry.key === key) ?? { key };
              const value = values[key]!;
              const set = (next: string | string[]) => setValues((current) => ({ ...current, [key]: next }));
              const options = type === "boolean"
                ? [{ value: "true", label: t("yes") }, { value: "false", label: t("no") }]
                : (config.options ?? []).map((option) => ({ value: String(option.value), label: fields.word(option.label) || String(option.label) }));
              return (
                <Field key={key} htmlFor={`edit-${key}`} label={fields.label(column)} error={errors[key]} className={type === "textarea" ? "sm:col-span-2" : undefined}>
                  {type === "textarea" ? (
                    <textarea rows={3} className={fieldClasses} value={value as string} onChange={(event) => set(event.target.value)} />
                  ) : type === "multiselect" ? (
                    <select multiple className={fieldClasses} value={value as string[]} onChange={(event) => set([...event.target.selectedOptions].map((option) => option.value))}>
                      {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                    </select>
                  ) : options.length ? (
                    <select className={fieldClasses} value={value as string} onChange={(event) => set(event.target.value)}>
                      <option value="">{t("empty")}</option>
                      {value && !options.some((option) => option.value === value) ? <option value={value as string}>{fields.word(value)}</option> : null}
                      {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                    </select>
                  ) : (
                    <input
                      type={type === "datetime" ? "datetime-local" : type === "date" ? "date" : "text"}
                      inputMode={type === "number" ? "decimal" : undefined}
                      className={fieldClasses}
                      value={value as string}
                      onChange={(event) => set(event.target.value)}
                    />
                  )}
                </Field>
              );
            })}
          </div>
          {editable.some(([key, config]) => typeOf(key, config.editType) === "datetime") ? <TypedTimeNote /> : null}
          {error ? <Notice tone="danger" role="alert">{error}</Notice> : null}
          <div className="flex flex-wrap justify-end gap-2">
            <ActionButton onClick={onClose} disabled={saving}>{kit("cancel")}</ActionButton>
            <ActionButton type="submit" kind="main" busy={saving}>{kit("save")}</ActionButton>
          </div>
        </form>
      </ModalContent>
    </Modal>
  );
}
