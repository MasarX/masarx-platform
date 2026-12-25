"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import type { Tone } from "../../_kit";

const CODE = /^[a-z0-9]+([_.-]+[a-z0-9]+)*$/;

/** Codes become words; anything a person typed stays as typed. */
export function readable(value: unknown): string {
  const text = String(value ?? "").trim();
  if (!CODE.test(text)) return text;
  const words = text.replace(/[_.-]+/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export type WorkflowNameParts =
  | { kind: "event"; event: string; stage: string }
  | { kind: "code"; code: string; version: number }
  | { kind: "typed"; text: string };

/** Copies made for one organization carry its id, and system workflows carry a version: neither belongs in the name. */
export function splitWorkflowName(raw: unknown): WorkflowNameParts {
  const text = String(raw ?? "").trim();
  const base = text.replace(/__(tenant|client|sender)__[0-9a-f]+$/, "");
  const event = /^workflow_binding\.([a-z0-9_]+)\.([a-z0-9_]+)\./.exec(base);
  if (event) return { kind: "event", event: event[1]!, stage: event[2]! };
  if (!CODE.test(base)) return { kind: "typed", text };
  const versioned = /^(.+)_v(\d+)$/.exec(base);
  return versioned
    ? { kind: "code", code: versioned[1]!, version: Number(versioned[2]) }
    : { kind: "code", code: base, version: 1 };
}

const TONES: Record<string, Tone> = {
  completed: "success",
  succeeded: "success",
  failed: "danger",
  error: "danger",
  timed_out: "danger",
  timeout: "danger",
  in_progress: "info",
  running: "info",
  continue: "info",
  pending: "neutral",
};

export const FAILED_RUNS = ["failed", "timed_out", "timeout"];

export function useWorkflowNames() {
  const t = useTranslations("portal.templates.names");
  const status = useTranslations("portal.runs.status");
  return React.useMemo(() => {
    const word = (group: string, value: unknown) => {
      const key = String(value ?? "").trim();
      return /^[a-z0-9_]+$/.test(key) && t.has(`${group}.${key}`) ? t(`${group}.${key}`) : readable(key);
    };
    return {
      event: (value: unknown) => word("events", value),
      stage: (value: unknown) => word("stages", value),
      step: (value: unknown) => {
        const versioned = /^(.+)_v\d+$/.exec(String(value ?? ""));
        return word("steps", versioned ? versioned[1] : value);
      },
      workflow: (raw: unknown) => {
        const name = splitWorkflowName(raw);
        if (name.kind === "typed") return name.text;
        if (name.kind === "event") return t("eventStage", { event: word("events", name.event), stage: word("stages", name.stage) });
        const label = word("workflows", name.code);
        return name.version > 1 ? t("version", { name: label, version: name.version }) : label;
      },
      run: (value: unknown): { label: string; tone: Tone } => {
        const key = String(value ?? "").toLowerCase();
        return { label: key && status.has(key) ? status(key) : readable(key), tone: TONES[key] ?? "neutral" };
      },
    };
  }, [t, status]);
}
