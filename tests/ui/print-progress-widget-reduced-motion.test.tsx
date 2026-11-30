import { screen, within } from "@testing-library/react";
import {
  PrintProgressWidget,
  type PrintProgressVisualStatus,
  resolvePrintProgressWidgetStateLabel,
} from "../../packages/ui/src/print-progress-widget";
import { renderWithIntl } from "./test-utils";
import * as en from "../../packages/config/messages/en.json";

// #489: motion-safe: lets the spinner, indeterminate bar and fill animate only when the user allows motion
// (WCAG 2.2 SC 2.2.2, DESIGN.md reduced motion); the state and progress text carry the progress either way.
const messages = en.ui.resourceActions.printProgress;
const ACTIVE: PrintProgressVisualStatus[] = ["queued", "checking", "generating", "bundling", "downloading"];
const CASES = [...ACTIVE, "completed", "failed"].flatMap((status) => [
  [status, "no counts", {}],
  [status, "1 of 4 ready", { freshExpectedCount: 4, freshReadyCount: 1 }],
] as const);
const motionClasses = (el: Element | null) =>
  (el?.getAttribute("class") || "").split(/\s+/).filter((token) => /(^|:)(animate|transition|duration)-/.test(token));

test.each(CASES)("print progress %s (%s) animates only under motion-safe and keeps its progress text", (status, _label, counts) => {
  const { container } = renderWithIntl(
    <PrintProgressWidget status={status as PrintProgressVisualStatus} workflowRunId="run-reduced-motion"
      selectionCount={4} elapsedMs={1200} targetDownloadMs={5000} targetMiss={false} statusSnapshot={counts}
      onExpand={() => undefined} onHide={() => undefined} onDismiss={() => undefined}
      onToggleTechnicalDetails={() => undefined} />
  );

  const spinner = container.querySelector("[class*='animate-spin']");
  if ((ACTIVE as string[]).includes(status)) expect(motionClasses(spinner)).toEqual(["motion-safe:animate-spin"]);
  else expect(spinner).toBeNull();

  const bar = screen.getByRole("progressbar");
  const percent = bar.getAttribute("aria-valuenow");
  if (percent === null) {
    expect(motionClasses(bar.firstElementChild)).toEqual(["motion-safe:animate-pulse"]);
    expect(within(bar.parentElement as HTMLElement).getByText(messages.progressLive)).toBeInTheDocument();
  } else {
    expect(motionClasses(bar.firstElementChild)).toEqual(["motion-safe:transition-[width]", "motion-safe:duration-300"]);
    expect(within(bar.parentElement as HTMLElement).getByText(messages.percent.replace("{percent}", percent))).toBeInTheDocument();
  }
  expect(screen.getAllByText(resolvePrintProgressWidgetStateLabel(status as PrintProgressVisualStatus, 4)).length).toBeGreaterThan(0);
});
