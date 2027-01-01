"use client";

import { useTranslations } from "next-intl";
import { ActionButton, Card } from "../../../_kit";
import { useBrowserExport } from "@masarx/ui/client";
import { saveCsv } from "./shipment-file";
import type { LeftOut } from "./use-upload";

/** Rows taken out of the file before it was created, to download, correct and upload on their own. */
export function LeftOutCard({
  rows,
  headings,
  name,
  why,
}: {
  rows: LeftOut[];
  headings: string[];
  name: string;
  why: (row: LeftOut) => string;
}) {
  const t = useTranslations("portal.import");
  const requestExport = useBrowserExport();
  if (!rows.length) return null;
  return (
    <Card
      title={t("rows.leftOut", { count: rows.length })}
      actions={
        <ActionButton
          size="sm"
          icon="download"
          onClick={async () => {
            if (!(await requestExport("import_excluded_csv"))) return;
            saveCsv(
              `${name.replace(/\.\w+$/, "")}-${t("run.fileSuffix")}.csv`,
              [
                [...headings, t("run.why")],
                ...rows.map((entry) => [
                  ...headings.map((key) => entry.row[key]),
                  why(entry),
                ]),
              ],
            );
          }}
        >
          {t("run.download")}
        </ActionButton>
      }
    >
      <p className="text-ui-subtle">{t("rows.leftOutNext")}</p>
    </Card>
  );
}
