import { cn } from "@masarx/ui/client";
import { Icon } from "./icons";

export type Step = {
  key: string;
  label: string;
  done?: boolean;
  go?: () => void;
};

/** Where the person is in a task with a fixed order. A finished step can be opened again. */
export function Steps({
  label,
  steps,
  current,
}: {
  label: string;
  steps: Step[];
  current: string;
}) {
  return (
    <nav aria-label={label}>
      <ol className="flex gap-2 md:grid md:auto-cols-fr md:grid-flow-col">
        {steps.map((step, index) => {
          const on = step.key === current;
          const body = (
            <>
              <span
                className={cn(
                  "inline-flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full text-xs font-semibold",
                  step.done && !on
                    ? "bg-ui-success-soft text-ui-success-soft-ink"
                    : "bg-ui-highlight text-ui-ink",
                )}
              >
                {step.done && !on ? <Icon name="check" size={13} /> : index + 1}
              </span>
              <span className={cn("min-w-0 truncate", !on && "max-md:sr-only")}>
                {step.label}
              </span>
            </>
          );
          const box = cn(
            "flex min-h-[44px] w-full items-center gap-2 rounded-[var(--ui-radius-control)] border px-3 text-start md:min-h-[40px]",
            on
              ? "border-ui-accent bg-ui-accent-soft font-medium text-ui-accent-soft-ink"
              : "border-ui-border bg-ui-surface text-ui-muted",
          );
          return (
            <li
              key={step.key}
              aria-current={on ? "step" : undefined}
              className={cn(on && "min-w-0 max-md:flex-1")}
            >
              {step.go && !on ? (
                <button
                  type="button"
                  onClick={step.go}
                  className={cn(
                    box,
                    "hover:bg-ui-highlight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent focus-visible:ring-offset-2 focus-visible:ring-offset-ui-paper",
                  )}
                >
                  {body}
                </button>
              ) : (
                <span className={box}>{body}</span>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
