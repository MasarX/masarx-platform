"use client";

import * as React from "react";
import type { NodeProps } from "@xyflow/react";
import type { WorkflowStepData } from "../workflow-canvas-types";
import { NodeHandle } from "./node-handle";
import { NodeStatusBadge } from "./node-status-badge";
import { createUiTranslator } from "../../i18n";

/* ---------------------------------------------------------------------------
 * Helpers.
 * -------------------------------------------------------------------------*/

/** Convert snake_case handler key to a readable label. */
function humanizeKey(key: string): string {
  return key
    .replace(/_v\d+$/i, "")
    .replace(/_/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Derive a two-letter initial from the operation name. */
function initials(name: string): string {
  const clean = name.replace(/_v\d+$/i, "");
  const parts = clean.split(/[_\-\s]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0]![0]! + parts[1]![0]!).toUpperCase();
  return (clean.slice(0, 2) || "ST").toUpperCase();
}

type NodeColor = { bg: string; text: string; border: string; accent: string };

/** Pick an accent color from a stable hash of the operation name. The `--tag-*` pairs are contrast-tested in both themes. */
const NODE_COLORS: readonly NodeColor[] = [
  { bg: "bg-[var(--tag-purple-bg)]", text: "text-[var(--tag-purple-text)]", border: "border-[var(--tag-purple-bg)]", accent: "var(--tag-purple-text)" },
  { bg: "bg-[var(--tag-blue-bg)]", text: "text-[var(--tag-blue-text)]", border: "border-[var(--tag-blue-bg)]", accent: "var(--tag-blue-text)" },
  { bg: "bg-[var(--tag-green-bg)]", text: "text-[var(--tag-green-text)]", border: "border-[var(--tag-green-bg)]", accent: "var(--tag-green-text)" },
  { bg: "bg-[var(--tag-yellow-bg)]", text: "text-[var(--tag-yellow-text)]", border: "border-[var(--tag-yellow-bg)]", accent: "var(--tag-yellow-text)" },
  { bg: "bg-[var(--tag-red-bg)]", text: "text-[var(--tag-red-text)]", border: "border-[var(--tag-red-bg)]", accent: "var(--tag-red-text)" },
  { bg: "bg-[var(--tag-pink-bg)]", text: "text-[var(--tag-pink-text)]", border: "border-[var(--tag-pink-bg)]", accent: "var(--tag-pink-text)" },
  { bg: "bg-[var(--tag-brown-bg)]", text: "text-[var(--tag-brown-text)]", border: "border-[var(--tag-brown-bg)]", accent: "var(--tag-brown-text)" },
  { bg: "bg-[var(--tag-orange-bg)]", text: "text-[var(--tag-orange-text)]", border: "border-[var(--tag-orange-bg)]", accent: "var(--tag-orange-text)" },
];

// A disabled step stays at full opacity so its "Off" badge keeps 4.5:1; the dashed neutral border marks it instead.
const DISABLED_COLOR: NodeColor = { bg: "bg-ui-highlight", text: "text-ui-muted", border: "border-dashed border-ui-border", accent: "rgb(var(--ui-border))" };

function colorForKey(key: string | null, index?: number): NodeColor {
  if (!key) return NODE_COLORS[(index ?? 0) % NODE_COLORS.length]!;
  // Use operation name (without version suffix) for better distribution
  const clean = key.replace(/_v\d+$/i, "");
  let hash = 0;
  for (let i = 0; i < clean.length; i++) {
    hash = ((hash << 7) - hash + clean.charCodeAt(i) * 31) | 0;
  }
  return NODE_COLORS[Math.abs(hash) % NODE_COLORS.length]!;
}

/* ---------------------------------------------------------------------------
 * Component.
 * -------------------------------------------------------------------------*/

type WorkflowStepNodeProps = NodeProps & {
  data: WorkflowStepData;
};

export const WorkflowStepNode = React.memo(function WorkflowStepNode({
  data,
  selected,
}: WorkflowStepNodeProps) {
  const t = createUiTranslator("ui.workflowStudio.steps.flow");
  const {
    stepId,
    operationName,
    handlerKey,
    enabled,
    runStatus,
    runDurationMs,
    stepIndex,
  } = data;

  const title = operationName ? humanizeKey(operationName) : handlerKey ? humanizeKey(handlerKey) : t("canvas.nodes.stepFallback");
  const subtitle = handlerKey ? humanizeKey(handlerKey) : null;
  const color = enabled ? colorForKey(operationName || handlerKey) : DISABLED_COLOR;

  return (
    <div
      data-testid="workflow-step-node"
      data-flow-node
      data-flow-node-id={stepId}
      className={[
        "group relative w-[240px] rounded-2xl border bg-ui-surface transition-all duration-200",
        selected
          ? "border-transparent ring-2 ring-ui-accent"
          : `${color.border} hover:-translate-y-0.5`,
      ]
        .filter(Boolean)
        .join(" ")}
    >
      {/* Left accent stripe */}
      <div
        className="absolute start-0 top-0 h-full w-1 rounded-s-2xl"
        style={{ backgroundColor: color.accent }}
      />

      {/* Step number badge */}
      {stepIndex > 0 ? (
        <div className="absolute -right-2 -top-2 z-10 flex h-5 w-5 items-center justify-center rounded-full bg-ui-highlight text-xs font-bold text-ui-muted ring-2 ring-ui-surface">
          {stepIndex}
        </div>
      ) : null}

      <NodeHandle type="target" visible={selected} />

      <div className="py-3.5 ps-5 pe-3.5">
        <div className="flex items-center gap-3">
          {/* Icon circle */}
          <div
            className={[
              "flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-xs font-bold tracking-wide",
              color.bg,
              color.text,
            ].join(" ")}
          >
            {initials(operationName || handlerKey || "ST")}
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-sm font-semibold leading-snug text-ui-ink">
                {title}
              </span>
              {!enabled ? (
                <span
                  data-testid="workflow-step-node-off"
                  className="shrink-0 rounded bg-ui-highlight px-1.5 py-0.5 text-xs font-semibold uppercase tracking-wider text-ui-muted"
                >
                  {t("canvas.nodes.stepOff")}
                </span>
              ) : null}
            </div>
            {subtitle ? (
              <div className="mt-0.5 truncate text-xs leading-snug text-ui-muted">
                {subtitle}
              </div>
            ) : null}
          </div>
        </div>

        <NodeStatusBadge status={runStatus} durationMs={runDurationMs} className="mt-2.5 ml-[52px]" />
      </div>

      <NodeHandle type="source" visible={selected} />
    </div>
  );
});
