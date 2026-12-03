import { cn } from "./utils";
import { createUiTranslator } from "./i18n";

type SkeletonProps = {
  className?: string;
  "aria-hidden"?: boolean;
};

/**
 * Skeleton block used for loading placeholders.
 */
export function Skeleton({ className, "aria-hidden": ariaHidden }: SkeletonProps) {
  return (
    <div
      role={ariaHidden ? undefined : "status"}
      aria-label={ariaHidden ? undefined : createUiTranslator("ui.skeleton")("loading")}
      aria-hidden={ariaHidden}
      className={cn(
        "ui-shimmer rounded bg-ui-border/60",
        className ?? "h-4 w-full"
      )}
    />
  );
}
