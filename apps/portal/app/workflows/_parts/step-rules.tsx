"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import { ActionButton, Field, fieldClasses, Icon } from "../../_kit";
import { useShipmentStatus } from "../../_kit/client";
import { emptyRule, needsValue, OPERATORS, readCondition, writeCondition, type Condition, type Operator } from "./conditions";
import { asCode, parseObject, type StepForm, type StepProblem } from "./step-form";
import { readable, useWorkflowNames } from "./names";
import { useSay } from "./say";

export const WHENS = ["success", "failure", "always", "custom"];

/** Details people usually check, offered while typing. */
const FIELDS = ["shipment.status", "shipment.service_type", "shipment.city", "shipment.zone", "shipment.attempts", "shipment.weight", "cod.amount", "client.name", "sender.name", "task.outcome"];

/** A condition as one sentence, for the flow and the list. */
export function useConditionWords() {
  const t = useTranslations("portal.templates.rules");
  const format = useSay();
  const status = useShipmentStatus();
  return (condition: Condition | null) => {
    if (!condition) return t("byCode");
    const parts = condition.rules.map((rule) => {
      const key = rule.field.replace(/^\$\.?/, "").split(".").filter((part) => part !== "context").slice(-2).join("_");
      const said = (value: string) => (/status$/.test(key) ? status(value).label : readable(value));
      const words = readable(key);
      return t(`sentence.${rule.operator}`, {
        field: /^[a-z_]+$/.test(key) && t.has(`fields.${key}`) ? t(`fields.${key}`) : words.charAt(0).toLowerCase() + words.slice(1),
        value: rule.operator === "oneOf" ? format.list(rule.value.split(/[,،]/).map((item) => said(item.trim())), "disjunction") : said(rule.value),
      });
    });
    return parts.length ? format.list(parts, condition.match === "any" ? "disjunction" : "conjunction") : "";
  };
}

/** Seconds as the largest whole unit. */
export function useWait() {
  const t = useTranslations("portal.templates.rules.wait");
  return (value: unknown) => {
    const seconds = Number(value);
    if (!Number.isFinite(seconds) || seconds <= 0) return "";
    const [unit, size] = seconds % 3600 === 0 ? (["hours", 3600] as const) : seconds % 60 === 0 ? (["minutes", 60] as const) : (["seconds", 1] as const);
    return t(unit, { count: seconds / size });
  };
}

export function StepRules({ id, form, set, locked, targets, problems }: {
  id: string;
  form: StepForm;
  set: (change: Partial<StepForm>) => void;
  locked: boolean;
  targets: string[];
  problems: StepProblem[];
}) {
  const t = useTranslations("portal.templates.rules");
  const steps = useTranslations("portal.templates.steps");
  const names = useWorkflowNames();
  return (
    <div className="flex flex-col gap-4">
      <p className="text-[13px] text-ui-subtle">{t("note")}</p>
      <Field label={steps("runs")} htmlFor={`${id}-when`}>
        <select className={fieldClasses} value={form.when} disabled={locked} onChange={(event) => set({ when: event.target.value })}>
          {[...new Set([form.when, ...WHENS])].filter(Boolean).map((value) => (
            <option key={value} value={value}>{steps.has(`when.${value}`) ? steps(`when.${value}`) : readable(value)}</option>
          ))}
        </select>
      </Field>
      <ConditionEditor id={id} form={form} set={set} locked={locked} wrong={problems.includes("conditionCode")} />
      <Field label={steps("next")} htmlFor={`${id}-next`}>
        <select className={fieldClasses} value={form.next} disabled={locked} onChange={(event) => set({ next: event.target.value })}>
          <option value="">{steps("nextInList")}</option>
          {targets.map((value) => <option key={value} value={value}>{names.step(value)}</option>)}
        </select>
      </Field>
      <div className="grid grid-cols-2 items-start gap-3">
        <Field label={steps("wait")} htmlFor={`${id}-wait`} error={problems.includes("wait") ? steps("waitInvalid") : undefined} hint={steps("seconds")}>
          <input className={fieldClasses} inputMode="numeric" value={form.wait} disabled={locked} onChange={(event) => set({ wait: event.target.value })} />
        </Field>
        <Field label={t("priority")} htmlFor={`${id}-priority`} error={problems.includes("priority") ? t("priorityInvalid") : undefined}>
          <input className={fieldClasses} inputMode="numeric" value={form.priority} disabled={locked} onChange={(event) => set({ priority: event.target.value })} />
        </Field>
      </div>
      <label className="flex min-h-[44px] items-center gap-3 md:min-h-[32px]">
        <input type="checkbox" checked={form.person} disabled={locked} onChange={(event) => set({ person: event.target.checked })} className="h-5 w-5 accent-[rgb(var(--ui-accent))] md:h-4 md:w-4" />
        {steps("person")}
      </label>
    </div>
  );
}

function ConditionEditor({ id, form, set, locked, wrong }: { id: string; form: StepForm; set: (change: Partial<StepForm>) => void; locked: boolean; wrong: boolean }) {
  const t = useTranslations("portal.templates.rules");
  const { condition, conditionCode } = form;
  const rules = condition.rules;
  const put = (next: Condition["rules"]) => set({ condition: { ...condition, rules: next } });
  const change = (index: number, patch: Partial<Condition["rules"][number]>) => put(rules.map((rule, at) => (at === index ? { ...rule, ...patch } : rule)));

  if (conditionCode !== null) {
    const parsed = parseObject(conditionCode);
    const readBack = parsed ? readCondition(parsed) : null;
    return (
      <div className="flex flex-col gap-2">
        <Field label={t("code")} htmlFor={`${id}-condition-code`} error={wrong ? t("codeWrong") : undefined} hint={readBack ? undefined : t("codeOnly")}>
          <textarea dir="ltr" spellCheck={false} rows={6} readOnly={locked} className={`${fieldClasses} py-2 font-mono md:text-xs`} value={conditionCode} onChange={(event) => set({ conditionCode: event.target.value })} />
        </Field>
        {readBack && !locked ? <div><ActionButton kind="quiet" size="sm" onClick={() => set({ condition: readBack, conditionCode: null })}>{t("asRules")}</ActionButton></div> : null}
      </div>
    );
  }
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-1.5 font-medium">{t("onlyIf")}</legend>
      {rules.length > 1 ? (
        <select aria-label={t("match")} className={fieldClasses} disabled={locked} value={condition.match} onChange={(event) => set({ condition: { ...condition, match: event.target.value as Condition["match"] } })}>
          <option value="all">{t("all")}</option>
          <option value="any">{t("any")}</option>
        </select>
      ) : null}
      {rules.map((rule, index) => (
        <div key={index} className="flex flex-col gap-2 rounded-xl bg-ui-highlight/60 p-2" role="group" aria-label={t("rule", { number: index + 1 })}>
          <div className="flex gap-1">
            <input aria-label={t("field")} placeholder={t("fieldExample")} list={`${id}-fields`} dir="ltr" className={fieldClasses} disabled={locked} value={rule.field} onChange={(event) => change(index, { field: event.target.value })} />
            {locked ? null : (
              <button type="button" aria-label={t("removeRule", { number: index + 1 })} onClick={() => put(rules.filter((_, at) => at !== index))} className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-[var(--ui-radius-control)] text-ui-subtle hover:bg-ui-highlight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent md:h-[38px] md:w-9">
                <Icon name="x" size={14} />
              </button>
            )}
          </div>
          <div className="flex gap-2">
            <select aria-label={t("operator")} className={fieldClasses} disabled={locked} value={rule.operator} onChange={(event) => change(index, { operator: event.target.value as Operator })}>
              {OPERATORS.map((key) => <option key={key} value={key}>{t(`operators.${key}`)}</option>)}
            </select>
            {needsValue(rule.operator) ? (
              <input aria-label={t("value")} dir="auto" className={fieldClasses} disabled={locked} value={rule.value} placeholder={rule.operator === "oneOf" ? t("listHint") : undefined} onChange={(event) => change(index, { value: event.target.value })} />
            ) : null}
          </div>
        </div>
      ))}
      <datalist id={`${id}-fields`}>{FIELDS.map((field) => <option key={field} value={field}>{t(`fields.${field.replace(".", "_")}`)}</option>)}</datalist>
      {rules.length ? null : <p className="text-[13px] text-ui-subtle">{t("noCondition")}</p>}
      {locked ? null : (
        <div className="flex flex-wrap gap-1">
          <ActionButton kind="quiet" size="sm" icon="plus" onClick={() => put([...rules, emptyRule()])}>{t("add")}</ActionButton>
          <ActionButton kind="quiet" size="sm" onClick={() => set({ conditionCode: asCode(writeCondition(condition)) })}>{t("asCode")}</ActionButton>
        </div>
      )}
    </fieldset>
  );
}
