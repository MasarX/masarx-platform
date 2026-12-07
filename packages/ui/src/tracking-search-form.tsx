"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Button } from "./button";
import { Input } from "./input";
import { createUiTranslator } from "./i18n";

type TrackingSearchFormProps = {
  actionHref: string;
  defaultValue?: string | null;
  paramKey: string;
  label?: string | null;
  placeholder?: string | null;
  searchLabel?: string | null;
  clearLabel?: string | null;
  emptySearchMessage?: string | null;
  resourceKey?: string | null;
  filterKey?: string | null;
  testIdPrefix?: string;
};

const t = createUiTranslator("ui.tracking");

/**
 * Tracking search form with reference input and submit action.
 */
export function TrackingSearchForm({
  actionHref,
  defaultValue,
  paramKey,
  label,
  placeholder,
  searchLabel,
  clearLabel,
  emptySearchMessage,
  resourceKey,
  filterKey,
  testIdPrefix,
}: TrackingSearchFormProps) {
  const router = useRouter();
  const normalizedDefaultValue = defaultValue ?? "";
  const inputRef = React.useRef<HTMLInputElement>(null);
  const prevDefaultValueRef = React.useRef(normalizedDefaultValue);
  const [emptySearch, setEmptySearch] = React.useState(false);
  const [hasValue, setHasValue] = React.useState(Boolean(normalizedDefaultValue));
  const [syncedDefaultValue, setSyncedDefaultValue] = React.useState(normalizedDefaultValue);
  if (syncedDefaultValue !== normalizedDefaultValue) {
    setSyncedDefaultValue(normalizedDefaultValue);
    setEmptySearch(false);
    setHasValue(Boolean(normalizedDefaultValue));
  }
  const errorId = React.useId();
  const resolvedEmptySearchMessage = emptySearchMessage ?? t("form.emptySearch");
  const testId = testIdPrefix ? `${testIdPrefix}-form` : undefined;
  const resolvedLabel = label ?? t("form.label");
  const resolvedPlaceholder = placeholder ?? t("form.placeholder");
  const resolvedSearchLabel = searchLabel ?? t("form.search");
  const resolvedClearLabel = clearLabel ?? t("form.clear");
  const resolvedTestIdPrefix = testIdPrefix?.trim() || "";

  React.useEffect(() => {
    if (prevDefaultValueRef.current === normalizedDefaultValue) return;
    prevDefaultValueRef.current = normalizedDefaultValue;
    if (inputRef.current) {
      inputRef.current.value = normalizedDefaultValue;
    }
  }, [normalizedDefaultValue]);

  const handleSubmit = React.useCallback(
    (event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const formValue = new FormData(event.currentTarget).get(paramKey);
      const rawValue =
        typeof formValue === "string"
          ? formValue
          : (inputRef.current?.value ?? "");
      const trimmed = rawValue.trim();
      if (!trimmed) {
        setEmptySearch(true);
        return;
      }
      setEmptySearch(false);
      const separator = actionHref.includes("?") ? "&" : "?";
      const nextUrl = `${actionHref}${separator}${encodeURIComponent(paramKey)}=${encodeURIComponent(trimmed)}`;
      router.push(nextUrl);
    },
    [actionHref, paramKey, router]
  );

  const handleClear = React.useCallback(() => {
    if (inputRef.current) {
      inputRef.current.value = "";
    }
    setHasValue(false);
    setEmptySearch(false);
    router.push(actionHref);
  }, [actionHref, router]);

  return (
    <form
      action={actionHref}
      method="get"
      onSubmit={handleSubmit}
      className="flex flex-wrap items-end gap-4 rounded-2xl border border-ui-border bg-ui-surface/70 p-4"
      data-testid={testId}
      data-tracking-resource={resourceKey ?? undefined}
      data-tracking-filter={filterKey ?? undefined}
      data-tracking-param={paramKey}
    >
      <label className="flex w-full min-w-0 flex-1 flex-col gap-2 text-sm text-ui-ink sm:w-auto sm:min-w-[220px]">
        <span className="text-xs ltr:tracking-wide text-ui-muted">
          {resolvedLabel}
        </span>
        <Input
          ref={inputRef}
          type="search"
          name={paramKey}
          defaultValue={normalizedDefaultValue}
          onChange={(event) => {
            if (emptySearch) setEmptySearch(false);
            setHasValue(Boolean(event.currentTarget.value));
          }}
          aria-invalid={emptySearch || undefined}
          aria-describedby={emptySearch ? errorId : undefined}
          placeholder={resolvedPlaceholder}
          data-testid={
            resolvedTestIdPrefix ? `${resolvedTestIdPrefix}-input` : undefined
          }
        />
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="submit"
          data-testid={
            resolvedTestIdPrefix ? `${resolvedTestIdPrefix}-submit` : undefined
          }
        >
          {resolvedSearchLabel}
        </Button>
        {defaultValue || hasValue ? (
          <Button
            type="button"
            variant="ghost"
            className="min-w-[44px]"
            onClick={handleClear}
            data-testid={
              resolvedTestIdPrefix ? `${resolvedTestIdPrefix}-clear` : undefined
            }
          >
            {resolvedClearLabel}
          </Button>
        ) : null}
      </div>
      {emptySearch ? <p id={errorId} role="alert" className="text-sm text-ui-danger">{resolvedEmptySearchMessage}</p> : null}
    </form>
  );
}
