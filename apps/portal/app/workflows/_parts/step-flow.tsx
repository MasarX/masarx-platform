"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import { cn } from "@masarx/ui/client";
import { Chip, Icon, type IconName } from "../../_kit";
import { readCondition } from "./conditions";
import { text, type Rec } from "./data";
import { useWorkflowNames } from "./names";
import { useConditionWords, useWait } from "./step-rules";

const PREFIX = "portal-workflow-template-studio-steps-flow";
const ring = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent focus-visible:ring-offset-2 focus-visible:ring-offset-ui-paper";

/** What a step does, at a glance. */
const ICONS: [RegExp, IconName][] = [
  [/wait|delay/, "clock"],
  [/notif|comms|message|reply|whatsapp|sms/, "message"],
  [/review|task|approval|manual/, "user"],
  [/geo|address|coordinate|zone|location|short_code/, "pin"],
  [/label|barcode|print/, "tag"],
  [/settlement|finance|deposit|cash|cod_|bank|variance/, "cash"],
  [/route|dispatch|driver/, "route"],
  [/start_workflow|workflow_control/, "workflow"],
  [/http|api|provider|outbound|webhook/, "plug"],
  [/complete|finalize|record/, "check"],
  [/shipment|basket|warehouse/, "package"],
];
export const stepIcon = (step: Rec): IconName => {
  const key = `${text(step.handler_key)} ${text(step.operation_name)}`;
  return ICONS.find(([words]) => words.test(key))?.[1] ?? "settings";
};

const Line = ({ tall }: { tall?: boolean }) => <span aria-hidden className={cn("w-0.5 bg-ui-border-strong", tall ? "h-6" : "h-3")} />;

/** The steps from top to bottom, with what starts them above and the rules between them. */
export function StepFlow({ steps, openId, results, starts, startsKnown, onOpen, onOpenStarts, onInsert }: {
  steps: Rec[];
  openId: string | null;
  /** Step states of the run being shown, by step id. */
  results: Map<string, Rec> | null;
  starts: string[];
  startsKnown: boolean;
  onOpen: (id: string) => void;
  onOpenStarts: () => void;
  onInsert: ((at: number) => void) | null;
}) {
  const t = useTranslations("portal.templates.flow");
  const words = useTranslations("portal.templates.steps");
  const names = useWorkflowNames();
  const say = useConditionWords();
  const wait = useWait();
  const card = cn("flex w-full items-center gap-3 rounded-2xl border bg-ui-surface px-4 py-3 text-start", ring);

  return (
    <div
      className="flex flex-col items-center px-4 py-6"
      style={{ backgroundImage: "radial-gradient(rgb(var(--ui-border) / 0.6) 1px, transparent 1px)", backgroundSize: "18px 18px" }}
      data-testid={PREFIX}
    >
      <button type="button" onClick={onOpenStarts} className={cn(card, "max-w-sm border-dashed border-ui-border-strong hover:bg-ui-highlight")} data-testid={`${PREFIX}-starts`}>
        <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-ui-accent-soft text-ui-accent-soft-ink"><Icon name="flag" /></span>
        <span className="min-w-0 flex-1">
          <span className="block font-semibold">{t("starts")}</span>
          <span className="block text-[13px] text-ui-subtle">{starts.length ? starts.slice(0, 2).join(" · ") : t(startsKnown ? "byHand" : "startsUnknown")}</span>
          {starts.length > 2 ? <span className="block text-[13px] text-ui-subtle">{t("more", { count: starts.length - 2 })}</span> : null}
        </span>
        <Icon name="chevronEnd" size={14} className="text-ui-subtle" />
      </button>
      <ol className="flex w-full max-w-sm flex-col items-center">
        {steps.map((step, index) => {
          const id = text(step.id);
          const off = step.enabled !== true;
          const condition = say(readCondition(step.condition_jsonlogic));
          const when = text(step.transition_condition);
          const before = [when === "failure" ? words("when.failure") : "", condition ? t("onlyIf", { condition }) : when === "custom" ? words("when.custom") : ""].filter(Boolean);
          const pause = wait(step.next_operation_delay_seconds);
          const next = text(step.next_operation_name);
          const target = next ? steps.findIndex((entry) => text(entry.operation_name) === next) : -1;
          const jumps = next && target !== index + 1;
          const result = results?.get(id);
          const state = result ? names.run(result.step_status) : null;
          return (
            <li key={id} className="flex w-full flex-col items-center">
              <Line />
              {onInsert ? (
                <>
                  <button type="button" onClick={() => onInsert(index)} aria-label={t("insert", { number: index + 1 })} title={t("insertHere")} className={cn("inline-flex h-11 w-11 items-center justify-center rounded-full text-ui-muted hover:text-ui-ink md:h-7 md:w-7", ring)}>
                    <span className="inline-flex h-7 w-7 items-center justify-center rounded-full border border-ui-border-strong bg-ui-surface hover:bg-ui-highlight"><Icon name="plus" size={13} /></span>
                  </button>
                  <Line />
                </>
              ) : <Line />}
              {before.map((line) => (
                <React.Fragment key={line}>
                  <span className="max-w-full rounded-full bg-ui-info-soft px-3 py-1 text-center text-[13px] text-ui-info-soft-ink">{line}</span>
                  <Line />
                </React.Fragment>
              ))}
              <button
                type="button"
                aria-pressed={openId === id}
                onClick={() => onOpen(id)}
                className={cn(card, openId === id ? "border-ui-accent ring-1 ring-ui-accent" : "border-ui-border-strong hover:bg-ui-highlight", off && "border-dashed")}
                data-testid={`${PREFIX}-step-card-${id}`}
              >
                <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-ui-highlight text-ui-ink"><Icon name={stepIcon(step)} /></span>
                <span className="min-w-0 flex-1">
                  <span className={cn("block font-semibold", off && "text-ui-muted")}>{names.step(step.operation_name)}</span>
                  {step.manual_action_required === true ? <span className="block text-[13px] text-ui-subtle">{words("needsPerson")}</span> : null}
                </span>
                {state ? <Chip tone={state.tone}>{state.label}</Chip> : off ? <Chip>{words("off")}</Chip> : null}
              </button>
              {pause ? (
                <>
                  <Line />
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-ui-highlight px-3 py-1 text-[13px] text-ui-muted"><Icon name="clock" size={13} />{t("wait", { time: pause })}</span>
                </>
              ) : null}
              {jumps ? (
                <div className="flex w-full items-stretch">
                  <span aria-hidden className="ms-8 h-7 w-6 rounded-es-xl border-b-2 border-s-2 border-ui-border-strong" />
                  <button
                    type="button"
                    disabled={target < 0}
                    onClick={() => onOpen(text(steps[target]?.id))}
                    className={cn("mt-2 inline-flex min-h-[44px] items-center gap-1.5 rounded-full border border-ui-border-strong bg-ui-surface px-3 text-[13px] enabled:hover:bg-ui-highlight md:min-h-[32px]", ring)}
                  >
                    {target < 0 ? t("goesNowhere", { step: names.step(next) }) : t("goesTo", { number: target + 1, step: names.step(next) })}
                  </button>
                </div>
              ) : null}
            </li>
          );
        })}
      </ol>
      <Line tall />
      {onInsert ? (
        <button type="button" onClick={() => onInsert(steps.length)} className={cn("inline-flex min-h-[44px] items-center gap-2 rounded-full border border-dashed border-ui-border-strong bg-ui-surface px-4 font-medium hover:bg-ui-highlight md:min-h-[36px]", ring)} data-testid={`${PREFIX}-insert-end`}>
          <Icon name="plus" size={14} />{words("add")}
        </button>
      ) : (
        <span className="rounded-full border border-ui-border-strong bg-ui-surface px-4 py-1.5 text-ui-muted">{t("end")}</span>
      )}
    </div>
  );
}
