"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { Card, Field, fieldClasses, Notice } from "../../_kit";
import { timeZoneName } from "../../_kit/format";
import { usePortal } from "../../_kit/portal-context";

type Zones = { timezone: string | null; organization_timezone: string };
const KEY = ["portal-my-timezone"];

/** The zone the person reads times in. A choice is saved at once and the page is drawn again with it. */
export function MyTimeZone() {
  const t = useTranslations("portal.time");
  const locale = useLocale();
  const { timeZone } = usePortal();
  const router = useRouter();
  const queries = useQueryClient();
  const own = useQuery({
    queryKey: KEY,
    queryFn: () => createUiClient().rpc<Zones>("my_timezone_v1"),
  });
  const [zones] = React.useState(() => [
    "UTC",
    ...Intl.supportedValuesOf("timeZone").filter((zone) => zone !== "UTC"),
  ]);
  const [saving, setSaving] = React.useState<string | null>(null);
  const [state, setState] = React.useState<"saved" | "failed" | null>(null);
  if (!own.data) return null;
  const chosen = saving ?? own.data.timezone ?? "";

  const choose = async (zone: string) => {
    setSaving(zone);
    setState(null);
    try {
      const saved = await createUiClient().rpc<Zones>("my_timezone_set_v1", {
        p_timezone: zone || null,
      });
      queries.setQueryData(KEY, saved);
      setState("saved");
      router.refresh();
    } catch {
      setState("failed");
    } finally {
      setSaving(null);
    }
  };

  return (
    <Card title={t("title")}>
      <div className="flex flex-col gap-3">
        <Field
          htmlFor="account-time-zone"
          label={t("label")}
          hint={t("hint")}
          className="sm:max-w-[50%]"
        >
          <select
            className={fieldClasses}
            value={chosen}
            disabled={saving !== null}
            onChange={(event) => void choose(event.target.value)}
          >
            <option value="">
              {t("same", { zone: timeZoneName(timeZone, locale) })}
            </option>
            {chosen && !zones.includes(chosen) ? (
              <option value={chosen} translate="no">
                {chosen}
              </option>
            ) : null}
            {zones.map((zone) => (
              <option key={zone} value={zone} translate="no">
                {zone}
              </option>
            ))}
          </select>
        </Field>
        <span role="status" className="text-ui-muted empty:hidden">
          {state === "saved" ? t("saved") : ""}
        </span>
        {state === "failed" ? (
          <Notice tone="danger" role="alert">
            {t("failed")}
          </Notice>
        ) : null}
      </div>
    </Card>
  );
}
