"use client";

import * as React from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { cn } from "@masarx/ui/client";
import { Field, fieldClasses } from "../../_kit";
import { ActionDialog } from "./dialog";
import {
  accepted,
  MarketplaceError,
  parseNumber,
  rec,
  recs,
  splitList,
  str,
  type Rec,
} from "./records";
import { useWords } from "./words";

/** Terms a person can read and change here. Anything else on the offer is kept as it is. */
const STANDARD = ["service_level", "proof_requirements", "notes"];
const editable = (value: unknown) =>
  ["string", "number"].includes(typeof value) ||
  (Array.isArray(value) && value.every((entry) => typeof entry === "string"));

export function termKeys(terms: Rec) {
  return [
    ...STANDARD,
    ...Object.keys(terms).filter(
      (key) =>
        !STANDARD.includes(key) && key !== "currency" && editable(terms[key]),
    ),
  ].filter((key) => terms[key] === undefined || editable(terms[key]));
}

type Label = (code: string) => string;

const asText = (value: unknown, label: Label = String) =>
  Array.isArray(value)
    ? value.map((entry) => label(String(entry))).join(", ")
    : value === undefined || value === null
      ? ""
      : String(value);

/** Typed text back into the shape the offer already uses; emptied terms are dropped, untouched ones stay exactly as they were. */
export function writeTerms(
  terms: Rec,
  typed: Record<string, string>,
  label: Label = String,
): Rec {
  const next = { ...terms };
  for (const [key, text] of Object.entries(typed)) {
    const before = terms[key];
    if (text === asText(before, label)) continue;
    const value = text.trim();
    if (!value) delete next[key];
    else if (Array.isArray(before) || key === "proof_requirements") {
      const codes = Array.isArray(before) ? before.map(String) : [];
      next[key] = splitList(value).map(
        (entry) => codes.find((code) => label(code) === entry) ?? entry,
      );
    } else if (typeof before === "number")
      next[key] = parseNumber(value) ?? value;
    else next[key] = value;
  }
  return next;
}

/** Awards the offer, or answers it with other terms. */
export function OfferDialog({
  mode,
  offer,
  partner,
  requestId,
  onClose,
  onDone,
  onStale,
}: {
  mode: "award" | "counter";
  offer: Rec;
  partner: string;
  requestId: string;
  onClose: () => void;
  onDone: () => void;
  onStale: () => void;
}) {
  const t = useTranslations("portal.marketplace");
  const words = useWords();
  const terms = rec(offer.terms);
  const pricing = rec(offer.pricing);
  const [typed, setTyped] = React.useState<Record<string, string>>({});
  const [note, setNote] = React.useState("");
  const [amount, setAmount] = React.useState(asText(pricing.amount));
  const [currency, setCurrency] = React.useState(
    str(pricing.currency) || str(terms.currency),
  );
  const [basis, setBasis] = React.useState(str(pricing.rate_basis));
  const [tried, setTried] = React.useState(false);
  const lookup = (category: string) => ({
    queryKey: ["marketplace-lookup", category],
    queryFn: () => createUiClient().listLookupValues(category),
  });
  const levels = useQuery(lookup("service_level"));
  const bases = useQuery({
    ...lookup("marketplace_rate_basis"),
    enabled: mode === "counter",
  });
  const options = (
    rows: { value: string; label: string }[] | undefined,
    current: string,
  ) => [
    ...(current && !rows?.some((row) => row.value === current)
      ? [{ value: current, label: "" }]
      : []),
    ...(rows ?? []),
  ];

  const price = parseNumber(amount);
  const errors = {
    amount: price === null || price <= 0 ? t("fieldErrors.price") : undefined,
    currency: /^[A-Za-z]{3}$/.test(currency.trim())
      ? undefined
      : t("fieldErrors.currency"),
  };
  const send = useMutation({
    mutationFn: async () => {
      const ui = createUiClient();
      const offerId = str(offer.id);
      // Never answer terms the partner has since changed. An award also names the version, so the server checks it again.
      const fresh = accepted(
        rec(await ui.marketplaceRequestWorkspace({ requestId })),
      );
      const now = recs(fresh.offers).find((entry) => entry.id === offerId);
      if (!now || now.updated_at !== offer.updated_at)
        throw new MarketplaceError("offer_changed", {});
      const metadata = {
        source: `portal.marketplace.request_workspace.${mode}`,
      };
      if (mode === "award") {
        return accepted(
          await ui.marketplaceAwardOffer({
            offerId,
            awardReason: note.trim() || null,
            awardTerms: writeTerms(terms, typed, words.value),
            expectedUpdatedAt: str(offer.updated_at) || null,
            metadata,
          }),
        );
      }
      return accepted(
        await ui.marketplaceOfferCounter({
          offerId,
          message: note.trim() || null,
          terms: writeTerms(terms, typed, words.value),
          pricing: {
            ...pricing,
            amount: price,
            currency: currency.trim().toUpperCase(),
            ...(basis ? { rate_basis: basis } : {}),
          },
          expiresAt: str(offer.expires_at) || null,
          metadata,
        }),
      );
    },
    onSuccess: onDone,
    onError: (error) => {
      if (error instanceof MarketplaceError && error.code === "offer_changed")
        onStale();
    },
  });

  const testId = `portal-marketplace-request-workspace-${mode}`;
  const id = (key: string) => `${testId}-${key.replace(/_/g, "-")}`;
  const changed =
    send.error instanceof MarketplaceError &&
    send.error.code === "offer_changed";
  const basisOptions = options(bases.data, basis);
  return (
    <ActionDialog
      testId={testId}
      title={t(`${mode}.title`, { partner })}
      note={
        mode === "award"
          ? t("award.note", {
              price:
                [words.price(offer), words.per(offer)]
                  .filter(Boolean)
                  .join(" ") || t("offers.noPrice"),
            })
          : t("counter.note")
      }
      action={t(`${mode}.confirm`)}
      busy={send.isPending}
      disabled={changed}
      error={send.isError ? words.error(send.error, t(`${mode}.failed`)) : null}
      onClose={onClose}
      onConfirm={() => {
        setTried(true);
        if (mode === "counter" && (errors.amount || errors.currency)) return;
        send.mutate();
      }}
    >
      {mode === "counter" ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field
            htmlFor={id("amount")}
            label={t("counter.price")}
            error={tried ? errors.amount : undefined}
          >
            <input
              inputMode="decimal"
              required
              value={amount}
              onChange={(event) => setAmount(event.target.value)}
              className={cn(fieldClasses, "tabular-nums")}
            />
          </Field>
          <Field
            htmlFor={id("currency")}
            label={t("counter.currency")}
            error={tried ? errors.currency : undefined}
          >
            <input
              required
              maxLength={3}
              dir="ltr"
              value={currency}
              onChange={(event) => setCurrency(event.target.value)}
              className={cn(fieldClasses, "uppercase")}
            />
          </Field>
          {basisOptions.length ? (
            <Field htmlFor={id("rate_basis")} label={t("counter.per")}>
              <select
                value={basis}
                onChange={(event) => setBasis(event.target.value)}
                className={fieldClasses}
              >
                {basis ? null : <option value="">{t("choose")}</option>}
                {basisOptions.map((row) => (
                  <option key={row.value} value={row.value}>
                    {words.per({ pricing: { rate_basis: row.value } }) ||
                      row.label}
                  </option>
                ))}
              </select>
            </Field>
          ) : null}
        </div>
      ) : null}
      <Field
        htmlFor={id(mode === "award" ? "award_reason" : "message")}
        label={t(`${mode}.message`)}
        optional={t("optional")}
      >
        <textarea
          rows={2}
          value={note}
          onChange={(event) => setNote(event.target.value)}
          className={cn(fieldClasses, "py-2")}
        />
      </Field>
      {termKeys(terms).map((key) => {
        const value = typed[key] ?? asText(terms[key], words.value);
        const set = (
          event: React.ChangeEvent<
            HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement
          >,
        ) => setTyped((current) => ({ ...current, [key]: event.target.value }));
        return (
          <Field
            key={key}
            htmlFor={id(key)}
            label={words.field(key)}
            hint={key === "proof_requirements" ? t("listHint") : undefined}
          >
            {key === "service_level" &&
            options(levels.data, str(terms[key])).length ? (
              <select value={value} onChange={set} className={fieldClasses}>
                <option value="">{t("choose")}</option>
                {options(levels.data, str(terms[key])).map((row) => (
                  <option key={row.value} value={row.value}>
                    {words.choice(row.value, row.label)}
                  </option>
                ))}
              </select>
            ) : (
              <input value={value} onChange={set} className={fieldClasses} />
            )}
          </Field>
        );
      })}
    </ActionDialog>
  );
}
