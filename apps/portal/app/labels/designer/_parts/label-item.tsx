"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import { cn } from "@masarx/ui/client";
import { assessBarcodeQuality } from "../../../../../../packages/ui/src/label-designer/canvas/barcode-quality";
import {
  BARCODE_REGISTRY,
  normalizeBarcodeType,
  validateBarcodeData,
} from "../../../../../../packages/ui/src/label-designer/canvas/barcode-types";
import {
  bringToFront,
  sendToBack,
} from "../../../../../../packages/ui/src/label-designer/canvas/canvas-utils";
import type { AssetItem } from "../../../../../../packages/ui/src/label-designer/types";
import { ActionButton, Field, fieldClasses, Icon, Notice } from "../../../_kit";
import { useFormat } from "../../../_kit/client";
import {
  aligned,
  boxOf,
  isBold,
  linedUp,
  MM,
  moved,
  placed,
  withBold,
  type Edge,
  type Item,
  type Size,
} from "./label-model";
import type { LabelField, useLabelWords } from "./label-words";

const EDGES: Edge[] = ["left", "center", "right", "top", "middle", "bottom"];
const foldClasses =
  "flex min-h-[44px] cursor-pointer items-center rounded font-medium text-ui-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent";

type Props = {
  items: Item[];
  picked: number[];
  size: Size;
  dpi: number | undefined;
  fields: LabelField[];
  assets: Pick<AssetItem, "name" | "path">[];
  words: ReturnType<typeof useLabelWords>;
  readOnly: boolean;
  onItems: (items: Item[]) => void;
  onPick: (picked: number[]) => void;
  testId: string;
};

/** The picked item, or the list of everything on the label when nothing is picked. */
export function ItemPanel(props: Props) {
  const { items, picked, size, words, readOnly, onItems, onPick, testId } = props;
  const t = useTranslations("portal.designer.item");
  const item = picked.length === 1 ? items[picked[0]!] : undefined;
  const change = (next: Item[]) => {
    if (!readOnly) onItems(next);
  };
  if (!picked.length) {
    return (
      <div data-testid={`${testId}-items`}>
        <h2 className="mb-1 font-semibold">{t("all")}</h2>
        {items.length ? (
          <ul className="-mx-2">
            {items.map((entry, index) => (
              <li key={index}>
                <button
                  type="button"
                  onClick={() => onPick([index])}
                  className="flex min-h-[36px] w-full items-center gap-2 rounded px-2 py-1 text-start text-[13px] hover:bg-ui-highlight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ui-accent max-md:min-h-[44px]"
                  data-testid={`${testId}-item-${index}`}
                >
                  <bdi className="min-w-0 flex-1 truncate">{words.item(entry, items)}</bdi>
                  {entry.locked ? <span className="text-xs text-ui-subtle">{t("locked")}</span> : null}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-ui-muted">{t("none")}</p>
        )}
      </div>
    );
  }
  const locked = picked.every((index) => items[index]?.locked);
  const remove = () => {
    change(items.filter((entry, index) => !picked.includes(index) || entry.locked));
    onPick([]);
  };
  const duplicate = () => {
    const copies = picked.flatMap((index) => (items[index] ? [moved(items[index]!, 10, 10, size)] : []));
    change([...items, ...copies]);
    onPick(copies.map((_, index) => items.length + index));
  };
  return (
    <div className="flex flex-col gap-4" data-testid={`${testId}-panel`}>
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <h2 className="break-words font-semibold">
            <bdi>{item ? words.item(item, items) : t("many", { count: picked.length })}</bdi>
          </h2>
          {item ? <p className="text-[13px] text-ui-muted">{words.kind(item)}</p> : null}
        </div>
        <ActionButton kind="quiet" size="sm" onClick={() => onPick([])}>{t("back")}</ActionButton>
      </div>
      {item ? <One key={picked[0]} {...props} item={item} index={picked[0]!} /> : null}
      <fieldset disabled={readOnly || locked}>
        <legend className="mb-1 text-[13px] font-medium">{t(item ? "lineUpOne" : "lineUp")}</legend>
        <div className="grid grid-cols-3 gap-1.5">
          {EDGES.map((edge) => (
            <ActionButton key={edge} size="sm" disabled={readOnly || locked} onClick={() => change(linedUp(items, picked, edge, size))}>{t(`edges.${edge}`)}</ActionButton>
          ))}
        </div>
      </fieldset>
      <div className="flex flex-wrap gap-1.5 border-t border-ui-border/60 pt-3">
        <ActionButton size="sm" icon="copy" disabled={readOnly} onClick={duplicate}>{t("duplicate")}</ActionButton>
        <ActionButton size="sm" icon="key" disabled={readOnly} aria-pressed={locked} onClick={() => change(items.map((entry, index) => (picked.includes(index) ? { ...entry, locked: !locked } : entry)))}>{t(locked ? "unlock" : "lock")}</ActionButton>
        <ActionButton size="sm" icon="x" disabled={readOnly || locked} onClick={remove} data-testid={`${testId}-remove`}>{t("remove")}</ActionButton>
        {item ? (
          <>
            <ActionButton size="sm" disabled={readOnly || picked[0] === items.length - 1} onClick={() => { change(bringToFront(items, picked[0]!)); onPick([items.length - 1]); }}>{t("front")}</ActionButton>
            <ActionButton size="sm" disabled={readOnly || picked[0] === 0} onClick={() => { change(sendToBack(items, picked[0]!)); onPick([0]); }}>{t("behind")}</ActionButton>
          </>
        ) : null}
      </div>
    </div>
  );
}

function One({ items, item, index, size, dpi, fields, assets, words, readOnly, onItems, testId }: Props & { item: Item; index: number }) {
  const t = useTranslations("portal.designer.item");
  const format = useFormat();
  const id = (name: string) => `${testId}-${name}`;
  const off = readOnly || Boolean(item.locked);
  const put = (next: Item) => {
    if (!off) onItems(items.map((entry, at) => (at === index ? next : entry)));
  };
  const set = (updates: Partial<Item>) => put({ ...item, ...updates });
  const box = boxOf(item, size);
  const mm = (value: number) => Math.round(value * MM * 10) / 10;
  const place = (updates: Partial<typeof box>) => put(placed(item, { ...box, ...updates }, size));
  const barcode = normalizeBarcodeType(item.barcode_type || "code128");
  const flat = item.type === "barcode" && !BARCODE_REGISTRY[barcode]?.is2D;
  const quality = item.type === "barcode" ? assessBarcodeQuality(box.w, barcode, dpi) : "ok";
  const groups = [...new Set(fields.map((field) => field.group))];
  const known = !item.value_path || fields.some((field) => field.path === item.value_path);
  const small = `${fieldClasses} md:min-h-[36px]`;

  const shows = (
    <Field label={t("shows")} htmlFor={id("shows")}>
      <select className={small} value={item.value_path ?? ""} disabled={off} onChange={(event) => set({ value_path: event.target.value || undefined, ...(event.target.value || item.fallback ? {} : { fallback: t("sampleText") }) })} data-testid={id("shows")}>
        {item.type === "text" || !item.value_path ? <option value="">{t(item.type === "image" ? "fixedImage" : "fixedText")}</option> : null}
        {known ? null : <option value={item.value_path}>{words.field(item.value_path!)}</option>}
        {groups.map((group) => (
          <optgroup key={group} label={words.group(group)}>
            {fields.filter((field) => field.group === group).map((field) => <option key={field.path} value={field.path}>{words.field(field.path)}</option>)}
          </optgroup>
        ))}
      </select>
    </Field>
  );

  return (
    <>
      {item.render_if ? <Notice tone="neutral">{t("sometimes")}</Notice> : null}
      {quality === "ok" ? null : <Notice tone="warning">{t(quality === "at_risk" ? "narrow" : "tooNarrow")}</Notice>}
      {item.type === "text" || item.type === "barcode" ? (
        <>
          {shows}
          <Field
            label={t(item.value_path ? "ifEmpty" : "text")}
            hint={item.value_path ? t("ifEmptyHint") : undefined}
            htmlFor={id("text")}
            error={item.type === "barcode" && !item.value_path && !validateBarcodeData(barcode, item.fallback ?? "") ? t("badCode") : undefined}
          >
            <input className={small} dir="auto" value={item.fallback ?? ""} disabled={off} onChange={(event) => set({ fallback: event.target.value })} data-testid={id("text")} />
          </Field>
        </>
      ) : null}
      {item.type === "text" ? (
        <>
          <div className="grid grid-cols-2 gap-3">
            <Amount label={t("textSize")} value={item.font_size ?? 12} least={4} most={96} step={0.5} disabled={off} id={id("size")} onChange={(value) => set({ font_size: value })} />
            <Field label={t("across")} htmlFor={id("align")}>
              <select className={small} value={item.align ?? "left"} disabled={off} onChange={(event) => put(aligned(item, event.target.value as Item["align"], size))}>
                {(["left", "center", "right"] as const).map((value) => <option key={value} value={value}>{t(`edges.${value}`)}</option>)}
              </select>
            </Field>
            <Field label={t("down")} htmlFor={id("valign")}>
              <select className={small} value={item.valign ?? "bottom"} disabled={off} onChange={(event) => set({ valign: event.target.value as Item["valign"] })}>
                {(["top", "middle", "bottom"] as const).map((value) => <option key={value} value={value}>{t(`edges.${value}`)}</option>)}
              </select>
            </Field>
            <Colour label={t("colour")} value={item.color} disabled={off} id={id("colour")} onChange={(color) => set({ color })} />
          </div>
          <div className="flex flex-wrap gap-x-5">
            <Tick label={t("bold")} checked={isBold(item.font)} disabled={off} onChange={(bold) => set({ font: withBold(item.font, bold) })} />
            <Tick label={t("wrap")} checked={item.wrap ?? false} disabled={off} onChange={(wrap) => set({ wrap })} />
          </div>
        </>
      ) : null}
      {item.type === "barcode" ? (
        <>
          <Field label={t("kind")} htmlFor={id("kind")}>
            <select className={small} value={barcode} disabled={off} onChange={(event) => set({ barcode_type: event.target.value })}>
              {BARCODE_REGISTRY[barcode] ? null : <option value={barcode}>{item.barcode_type}</option>}
              {Object.entries(BARCODE_REGISTRY).map(([key, entry]) => <option key={key} value={key}>{entry.label}</option>)}
            </select>
          </Field>
          {flat ? <Tick label={t("digits")} checked={item.human_readable !== false} disabled={off} onChange={(human_readable) => set({ human_readable })} /> : null}
        </>
      ) : null}
      {item.type === "image" ? (
        <Field label={t("image")} hint={assets.length ? undefined : t("noImages")} htmlFor={id("image")}>
          <select className={small} value={item.asset_ref ?? ""} disabled={off} onChange={(event) => set({ asset_ref: event.target.value || undefined })}>
            <option value="">{t("pickImage")}</option>
            {item.asset_ref && !assets.some((asset) => asset.name === item.asset_ref) ? <option value={item.asset_ref}>{item.asset_ref}</option> : null}
            {assets.map((asset) => <option key={asset.path} value={asset.name}>{asset.name}</option>)}
          </select>
        </Field>
      ) : null}
      {item.type === "line" || item.type === "rect" ? (
        <div className="grid grid-cols-2 gap-3">
          <Amount label={t("thickness")} value={item.stroke_width ?? 1} least={0.25} most={20} step={0.25} disabled={off} id={id("thickness")} onChange={(value) => set({ stroke_width: value })} />
          <Colour label={t("colour")} value={item.color} disabled={off} id={id("colour")} onChange={(color) => set({ color })} />
          {item.type === "rect" ? <Colour label={t("fill")} value={item.fill_color} none={t("noFill")} disabled={off} id={id("fill")} onChange={(fill_color) => set({ fill_color })} /> : null}
        </div>
      ) : null}
      <details className="border-t border-ui-border/60 pt-1" data-testid={id("place")}>
        <summary className={foldClasses}>{t("place")}</summary>
        <div className="grid grid-cols-2 gap-3 pb-1">
          <Amount label={t("fromLeft")} value={mm(box.x)} disabled={off} id={id("x")} step={0.5} onChange={(value) => place({ x: value / MM })} />
          <Amount label={t("fromTop")} value={mm(box.y)} disabled={off} id={id("y")} step={0.5} onChange={(value) => place({ y: value / MM })} />
          <Amount label={t("width")} value={mm(box.w)} disabled={off} id={id("w")} step={0.5} onChange={(value) => place({ w: value / MM })} />
          <Amount label={t("height")} value={mm(box.h)} disabled={off} id={id("h")} step={0.5} onChange={(value) => place({ h: value / MM })} />
          {item.type === "line" || item.type === "rect" ? null : <Amount label={t("turn")} value={-(item.rotation ?? 0)} least={-360} most={360} step={90} disabled={off} id={id("turn")} onChange={(value) => set({ rotation: -value || undefined })} />}
        </div>
      </details>
      <details>
        <summary className={foldClasses}>{t("more")}</summary>
        <div className="flex flex-col gap-3 pb-1">
          <Field label={t("name")} hint={t("nameHint")} htmlFor={id("name")}>
            <input className={small} dir="auto" value={item.name ?? ""} disabled={off} onChange={(event) => set({ name: event.target.value || undefined })} />
          </Field>
          {item.type === "barcode" ? (
            <div className="grid grid-cols-2 gap-3">
              <Amount label={t("bar")} value={item.module_width} least={0} most={10} step={0.1} disabled={off} id={id("bar")} onChange={(value) => set({ module_width: value || undefined })} />
              <Amount label={t("margin")} value={item.quiet_zone_modules} least={0} most={40} step={1} disabled={off} id={id("margin")} onChange={(value) => set({ quiet_zone_modules: value })} />
            </div>
          ) : null}
          {item.type === "image" && fields.length ? shows : null}
        </div>
      </details>
      <p className="sr-only" role="status">{t("at", { x: format.number(mm(box.x)), y: format.number(mm(box.y)) })}</p>
    </>
  );
}

function Tick({ label, checked, disabled, onChange }: { label: string; checked: boolean; disabled: boolean; onChange: (value: boolean) => void }) {
  return (
    <label className="flex min-h-[36px] cursor-pointer items-center gap-2 max-md:min-h-[44px]">
      <input type="checkbox" className="h-4 w-4 accent-[rgb(var(--ui-accent))]" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />
      {label}
    </label>
  );
}

/** Keeps what is being typed and uses it once it is a number in range. */
function Amount({ label, value, least = 0, most = 1000, step, disabled, id, onChange }: { label: string; value: number | undefined; least?: number; most?: number; step: number; disabled: boolean; id: string; onChange: (value: number) => void }) {
  const [typed, setTyped] = React.useState<string | null>(null);
  return (
    <Field label={label} htmlFor={id}>
      <input
        type="number"
        dir="ltr"
        inputMode="decimal"
        min={least}
        max={most}
        step={step}
        className={cn(fieldClasses, "md:min-h-[36px]")}
        value={typed ?? value ?? ""}
        disabled={disabled}
        onBlur={() => setTyped(null)}
        onChange={(event) => {
          setTyped(event.target.value);
          const next = event.target.valueAsNumber;
          if (Number.isFinite(next) && next >= least && next <= most) onChange(next);
        }}
        data-testid={id}
      />
    </Field>
  );
}

const hex = (value: string | undefined) => {
  const digits = (value ?? "").replace("#", "");
  return /^[0-9a-f]{6}$/i.test(digits) ? `#${digits}` : null;
};

function Colour({ label, value, none, disabled, id, onChange }: { label: string; value: string | undefined; none?: string; disabled: boolean; id: string; onChange: (value: string | undefined) => void }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <label htmlFor={id} className="font-medium">{label}</label>
      <span className="flex items-center gap-2">
        <input id={id} type="color" className={cn(fieldClasses, "h-11 w-16 cursor-pointer p-1 md:h-9 md:min-h-0")} value={hex(value) ?? (none ? "#ffffff" : "#000000")} disabled={disabled} onChange={(event) => onChange(event.target.value)} />
        {none && value ? (
          <button type="button" disabled={disabled} aria-label={none} title={none} onClick={() => onChange(undefined)} className="inline-flex h-9 w-9 items-center justify-center rounded hover:bg-ui-highlight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent max-md:h-11 max-md:w-11"><Icon name="x" /></button>
        ) : none ? <span className="text-[13px] text-ui-muted">{none}</span> : null}
      </span>
    </div>
  );
}
