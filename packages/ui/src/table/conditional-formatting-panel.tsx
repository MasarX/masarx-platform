"use client";

import * as React from "react";
import { Button } from "../button";
import { Input } from "../input";
import { Select } from "../select";
import type { ResourceColumn } from "./columns";
import { resolveColumnLabel } from "./columns";
import type { ConditionalFormattingRule } from "./view-types";
import type { TranslateFn } from "./types";

type ConditionalFormattingPanelProps = {
  t: TranslateFn;
  columns: ResourceColumn[];
  rules: ConditionalFormattingRule[];
  onRulesChange: (rules: ConditionalFormattingRule[]) => void;
};

// Labels are catalog keys under conditionalFormatting.operators in the table's namespace.
const OPERATORS: ConditionalFormattingRule["operator"][] = [
  "eq",
  "ne",
  "gt",
  "gte",
  "lt",
  "lte",
  "contains",
  "empty",
  "notEmpty",
];

function makeRuleId() {
  return globalThis.crypto?.randomUUID?.() ?? `rule_${Date.now()}`;
}

export function ConditionalFormattingPanel({
  t,
  columns,
  rules,
  onRulesChange,
}: ConditionalFormattingPanelProps) {
  const handleAddRule = () => {
    const firstColumn = columns[0];
    if (!firstColumn) return;
    onRulesChange([
      ...rules,
      {
        id: makeRuleId(),
        field: firstColumn.key,
        operator: "eq",
        value: "",
        style: { bgColor: "#fef3c7", textColor: null, bold: null },
        scope: "row",
      },
    ]);
  };

  const handleRemoveRule = (id: string) => {
    onRulesChange(rules.filter((r) => r.id !== id));
  };

  const handleUpdateRule = (
    id: string,
    patch: Partial<ConditionalFormattingRule>
  ) => {
    onRulesChange(
      rules.map((r) => (r.id === id ? { ...r, ...patch } : r))
    );
  };

  return (
    <div className="space-y-3">
      <div className="text-xs font-medium text-ui-muted">
        {t("conditionalFormatting.title")}
      </div>
      {rules.map((rule) => (
        <div key={rule.id} className="flex flex-wrap items-center gap-2 text-xs">
          <Select
            value={rule.field}
            onChange={(e) => handleUpdateRule(rule.id, { field: e.target.value })}
            className="h-7 min-h-0 w-auto min-w-[100px] text-xs"
          >
            {columns.map((col) => (
              <option key={col.key} value={col.key}>
                {resolveColumnLabel(col)}
              </option>
            ))}
          </Select>
          <Select
            value={rule.operator}
            onChange={(e) =>
              handleUpdateRule(rule.id, {
                operator: e.target.value as ConditionalFormattingRule["operator"],
              })
            }
            className="h-7 min-h-0 w-auto min-w-[80px] text-xs"
          >
            {OPERATORS.map((op) => (
              <option key={op} value={op}>
                {t(`conditionalFormatting.operators.${op}`)}
              </option>
            ))}
          </Select>
          {rule.operator !== "empty" && rule.operator !== "notEmpty" ? (
            <Input
              value={String(rule.value ?? "")}
              onChange={(e) => handleUpdateRule(rule.id, { value: e.target.value })}
              className="h-7 min-h-0 w-20 text-xs"
              placeholder={t("conditionalFormatting.valuePlaceholder")}
            />
          ) : null}
          <Input
            type="color"
            value={rule.style.bgColor ?? "#fef3c7"}
            onChange={(e) =>
              handleUpdateRule(rule.id, {
                style: { ...rule.style, bgColor: e.target.value },
              })
            }
            className="h-7 min-h-0 w-8 cursor-pointer p-0"
            title={t("conditionalFormatting.backgroundColor")}
          />
          <Select
            value={rule.scope}
            onChange={(e) =>
              handleUpdateRule(rule.id, {
                scope: e.target.value as "row" | "cell",
              })
            }
            className="h-7 min-h-0 w-auto text-xs"
          >
            <option value="row">{t("conditionalFormatting.scopeRow")}</option>
            <option value="cell">{t("conditionalFormatting.scopeCell")}</option>
          </Select>
          <Button
            type="button"
            variant="ghost"
            className="h-7 px-2 text-xs text-ui-muted"
            onClick={() => handleRemoveRule(rule.id)}
          >
            ×
          </Button>
        </div>
      ))}
      <Button
        type="button"
        variant="ghost"
        className="h-7 px-3 text-xs"
        onClick={handleAddRule}
      >
        {t("conditionalFormatting.addRule")}
      </Button>
    </div>
  );
}
