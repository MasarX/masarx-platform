"use client";

import { usePathname, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { cn } from "@masarx/ui/client";
import { LoadingRows, Pulse } from "../_kit";
import { titleKey } from "./titles";

/** Pages laid out as one narrow column of cards. */
const FORMS =
  /^\/(tracking|help|releases|help\/requests\/new|imports\/new|settings\/request|operations\/shipment-amend-cancel|resources\/shipments\/(new|change)|resources\/warehouse_transfers\/new|marketplace\/requests\/new|workflows\/templates\/new)$/;
const RECORDS = /^\/(marketplace\/(contracts|requests)|workflows\/(queue|runs|templates)|observability\/trace)\/[^/]+$/;
/** Their title depends on what is being opened. */
const OPEN_TITLE = new Set(["home", "records", "import", "notFound"]);

type Shape = "home" | "form" | "record" | "list";

export function loadingShape(path: string, hasId: boolean): Shape {
  if (path === "/") return "home";
  if (FORMS.test(path)) return "form";
  return RECORDS.test(path) || (hasId && path.startsWith("/resources/")) ? "record" : "list";
}

const card = "rounded-2xl border border-ui-border bg-ui-surface";

const FakeCard = ({ lines, className }: { lines: number; className?: string }) => (
  <div className={cn(card, "flex flex-col gap-5 p-4", className)}>
    <Pulse className="h-4 w-32" />
    {Array.from({ length: lines }, (_, line) => (
      <Pulse key={line} className="h-3" style={{ width: `${88 - ((line * 17) % 45)}%` }} />
    ))}
  </div>
);

/** The outline of the page being opened, with its name when that is already known. */
export function PageLoading() {
  const t = useTranslations("portal.frame");
  const path = (usePathname() ?? "/").replace(/\/+$/, "") || "/";
  const shape = loadingShape(path, Boolean(useSearchParams()?.get("id")));
  const key = titleKey(path, true);
  const named = shape !== "record" && !OPEN_TITLE.has(key);
  return (
    <div role="status" aria-busy="true" className={cn("flex flex-col gap-4", shape === "form" && "mx-auto w-full max-w-3xl")} data-testid="route-loading-page">
      <span className="sr-only">{t("states.loading")}</span>
      <div aria-hidden className="flex min-h-[40px] items-center" data-testid="loading-state-header">
        {named ? <div className="text-[22px] font-semibold leading-tight text-ui-ink md:text-2xl">{t(`titles.${key}`)}</div> : <Pulse className="h-7 w-52" />}
      </div>
      <div aria-hidden className="contents">
        {shape === "home" ? (
          <>
            <div className={cn(card, "grid grid-cols-2 gap-6 p-4 md:grid-cols-4")}>
              {[0, 1, 2, 3].map((index) => (
                <div key={index} className="flex flex-col gap-3 py-1">
                  <Pulse className="h-3 w-20" />
                  <Pulse className="h-6 w-12" />
                </div>
              ))}
            </div>
            <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_340px]">
              <FakeCard lines={7} />
              <FakeCard lines={3} />
            </div>
          </>
        ) : shape === "record" ? (
          <>
            <FakeCard lines={2} />
            <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
              <FakeCard lines={7} />
              <FakeCard lines={5} />
            </div>
          </>
        ) : shape === "form" ? (
          <FakeCard lines={6} />
        ) : (
          <div className={cn(card, "overflow-hidden")}>
            <div className="flex h-[51px] items-center border-b border-ui-border px-3">
              <Pulse className="h-[34px] w-60 rounded-[var(--ui-radius-control)]" />
            </div>
            <LoadingRows />
          </div>
        )}
      </div>
    </div>
  );
}
