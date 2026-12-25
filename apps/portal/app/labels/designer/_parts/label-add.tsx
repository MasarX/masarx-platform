"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import { ActionButton, fieldClasses, Icon, type IconName } from "../../../_kit";
import type { Item, Kind } from "./label-model";
import { DRAG_TYPE } from "./label-view";
import type { LabelField, useLabelWords } from "./label-words";

const ICONS: Record<Kind, IconName> = {
  text: "edit",
  barcode: "scan",
  qr: "dashboard",
  line: "menu",
  rect: "package",
  image: "tag",
};

/** Things to put on the label: click to add in the middle, or drag to a place. */
export function AddList({
  fields,
  words,
  disabled,
  onAdd,
  testId,
}: {
  fields: LabelField[];
  words: ReturnType<typeof useLabelWords>;
  disabled: boolean;
  onAdd: (kind: Kind, extra: Partial<Item>) => void;
  testId: string;
}) {
  const t = useTranslations("portal.designer");
  const [q, setQ] = React.useState("");
  const needle = q.trim().toLocaleLowerCase();
  const found = fields
    .map((field) => ({ ...field, name: words.field(field.path) }))
    .filter((field) => !needle || `${field.name} ${field.path}`.toLocaleLowerCase().includes(needle));
  const groups = [...new Set(found.map((field) => field.group))];
  const drag = (kind: Kind, extra: Partial<Item>) => ({
    draggable: !disabled,
    onDragStart: (event: React.DragEvent) => {
      event.dataTransfer.setData(DRAG_TYPE, JSON.stringify({ kind, extra }));
      event.dataTransfer.effectAllowed = "copy";
    },
  });
  const value = (field: LabelField): Partial<Item> => ({ value_path: field.path, fallback: "" });
  return (
    <div className="flex flex-col gap-4" data-testid={`${testId}-sidebar`}>
      <section>
        <h2 className="mb-2 text-[13px] font-semibold text-ui-muted">{t("add")}</h2>
        <div className="grid grid-cols-2 gap-1.5 lg:grid-cols-1 xl:grid-cols-2">
          {(Object.keys(ICONS) as Kind[]).map((kind) => (
            <ActionButton
              key={kind}
              size="sm"
              icon={ICONS[kind]}
              className="!justify-start"
              disabled={disabled}
              onClick={() => onAdd(kind, kind === "text" ? { fallback: t("newText") } : {})}
              data-testid={`${testId}-add-${kind}`}
              {...drag(kind, kind === "text" ? { fallback: t("newText") } : {})}
            >
              {t(`kinds.${kind}`)}
            </ActionButton>
          ))}
        </div>
      </section>
      {fields.length ? (
        <section>
          <h2 className="mb-2 text-[13px] font-semibold text-ui-muted">{t("shipmentData")}</h2>
          <input
            type="search"
            value={q}
            aria-label={t("searchData")}
            placeholder={t("searchData")}
            onChange={(event) => setQ(event.target.value)}
            className={`${fieldClasses} md:min-h-[36px]`}
            data-testid={`${testId}-search`}
          />
          <div className="mt-2">
            {groups.map((group, index) => (
              <details key={`${group}-${Boolean(needle)}`} className="group" open={needle ? true : index === 0}>
                <summary className="flex min-h-[36px] cursor-pointer list-none items-center gap-1.5 rounded text-[13px] font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent">
                  <Icon name="chevronDown" className="shrink-0 text-ui-subtle transition-transform group-open:rotate-180" />
                  {words.group(group)}
                </summary>
                <ul className="pb-1">
                  {found
                    .filter((field) => field.group === group)
                    .map((field) => (
                      <li key={field.path}>
                        <button
                          type="button"
                          disabled={disabled}
                          aria-label={t("addNamed", { name: field.name })}
                          onClick={() => onAdd("text", value(field))}
                          className="flex min-h-[32px] w-full items-center gap-1.5 rounded px-1.5 py-1 text-start text-[13px] hover:bg-ui-highlight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ui-accent disabled:opacity-60"
                          {...drag("text", value(field))}
                        >
                          <Icon name="plus" className="shrink-0 text-ui-subtle" />
                          <span className="min-w-0 break-words">{field.name}</span>
                        </button>
                      </li>
                    ))}
                </ul>
              </details>
            ))}
            {found.length ? null : <p className="py-2 text-[13px] text-ui-muted">{t("noData")}</p>}
          </div>
        </section>
      ) : null}
    </div>
  );
}
