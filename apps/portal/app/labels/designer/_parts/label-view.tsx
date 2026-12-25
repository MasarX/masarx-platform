"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import { cn } from "@masarx/ui/client";
import { loadBarcodeRenderer } from "../../../../../../packages/ui/src/label-designer/canvas/barcode-encoders";
import {
  getBarcodeConfig,
  normalizeBarcodeType,
} from "../../../../../../packages/ui/src/label-designer/canvas/barcode-types";
import { ActionButton } from "../../../_kit";
import { useFormat } from "../../../_kit/client";
import {
  boxOf,
  isBold,
  KINDS,
  moved,
  placed,
  sampleOf,
  type Box,
  type Item,
  type Kind,
  type Size,
} from "./label-model";

/** What is dragged from the list of things to add. */
export const DRAG_TYPE = "application/x-masarx-label-item";
const GRID = 4;
const ZOOMS = [0.75, 1, 1.25, 1.5, 2, 2.5, 3];
const HANDLES = ["nw", "n", "ne", "e", "se", "s", "sw", "w"] as const;
type Handle = (typeof HANDLES)[number];
type Drag =
  | { kind: "move"; x: number; y: number; from: Item[]; picked: number[] }
  | { kind: "size"; x: number; y: number; from: Item[]; index: number; handle: Handle }
  | { kind: "box"; x: number; y: number; toX: number; toY: number };

/** The label as it prints, with sample values. Items are picked, moved and sized in place. */
export function LabelView({
  items,
  size,
  examples,
  picked,
  readOnly,
  names,
  onPick,
  onItems,
  onDropItem,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  testId,
}: {
  items: Item[];
  size: Size;
  examples: Map<string, string>;
  picked: number[];
  readOnly: boolean;
  names: (item: Item) => string;
  onPick: (picked: number[]) => void;
  onItems: (items: Item[]) => void;
  onDropItem: (kind: Kind, extra: Partial<Item>, at: { x: number; y: number }) => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  testId: string;
}) {
  const t = useTranslations("portal.designer.view");
  const format = useFormat();
  const frame = React.useRef<HTMLDivElement>(null);
  const svg = React.useRef<SVGSVGElement>(null);
  const clipboard = React.useRef<Item[]>([]);
  const [fit, setFit] = React.useState(1);
  const [zoom, setZoom] = React.useState<number | null>(null);
  const [snap, setSnap] = React.useState(false);
  const [drag, setDrag] = React.useState<Drag | null>(null);
  // While an item moves only this copy changes, so one move is one step to undo.
  const [draft, setDraft] = React.useState<Item[] | null>(null);
  const shown = draft ?? items;
  const scale = zoom ?? fit;

  React.useEffect(() => {
    const element = frame.current;
    if (!element) return;
    const measure = () =>
      setFit(
        Math.min(2, Math.max(0.5, Math.min((element.clientWidth - 48) / size.w, 640 / size.h))),
      );
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [size.h, size.w]);

  const point = (event: { clientX: number; clientY: number }) => {
    const rect = svg.current!.getBoundingClientRect();
    return {
      x: ((event.clientX - rect.left) / rect.width) * size.w,
      y: ((event.clientY - rect.top) / rect.height) * size.h,
    };
  };
  const step = (value: number) => (snap ? Math.round(value / GRID) * GRID : value);

  const start = (event: React.PointerEvent, next: Drag) => {
    svg.current?.setPointerCapture?.(event.pointerId);
    setDrag(next);
  };
  const onItemDown = (event: React.PointerEvent, index: number) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    if (event.shiftKey || event.ctrlKey || event.metaKey) {
      onPick(picked.includes(index) ? picked.filter((entry) => entry !== index) : [...picked, index]);
      return;
    }
    const next = picked.includes(index) ? picked : [index];
    if (next !== picked) onPick(next);
    if (!readOnly) start(event, { kind: "move", ...point(event), from: items, picked: next });
  };
  const onMove = (event: React.PointerEvent) => {
    if (!drag) return;
    const at = point(event);
    if (drag.kind === "box") {
      setDrag({ ...drag, toX: at.x, toY: at.y });
      return;
    }
    const dx = at.x - drag.x;
    const dy = at.y - drag.y;
    if (drag.kind === "move") {
      const lead = drag.from[drag.picked[0]!];
      if (!lead) return;
      const box = boxOf(lead, size);
      const right = step(box.x + dx) - box.x;
      const down = step(box.y + dy) - box.y;
      setDraft(
        drag.from.map((item, index) =>
          drag.picked.includes(index) && !item.locked ? moved(item, right, down, size) : item,
        ),
      );
      return;
    }
    const item = drag.from[drag.index]!;
    const box = boxOf(item, size);
    const next: Box = { ...box };
    if (drag.handle.includes("e")) next.w = Math.max(0, step(box.x + box.w + dx) - box.x);
    if (drag.handle.includes("s")) next.h = Math.max(0, step(box.y + box.h + dy) - box.y);
    if (drag.handle.includes("w")) {
      next.x = Math.min(step(box.x + dx), box.x + box.w);
      next.w = box.x + box.w - next.x;
    }
    if (drag.handle.includes("n")) {
      next.y = Math.min(step(box.y + dy), box.y + box.h);
      next.h = box.y + box.h - next.y;
    }
    setDraft(drag.from.map((entry, index) => (index === drag.index ? placed(entry, next, size) : entry)));
  };
  const onUp = () => {
    if (drag?.kind === "box") {
      const left = Math.min(drag.x, drag.toX);
      const top = Math.min(drag.y, drag.toY);
      const right = Math.max(drag.x, drag.toX);
      const bottom = Math.max(drag.y, drag.toY);
      onPick(
        right - left < 3 && bottom - top < 3
          ? []
          : items.flatMap((item, index) => {
              const box = boxOf(item, size);
              return box.x >= left && box.y >= top && box.x + box.w <= right && box.y + box.h <= bottom ? [index] : [];
            }),
      );
    } else if (draft && draft.some((item, index) => item !== items[index])) onItems(draft);
    setDrag(null);
    setDraft(null);
  };
  const cancel = () => {
    setDrag(null);
    setDraft(null);
  };

  const add = (copies: Item[]) => {
    onItems([...items, ...copies.map((item) => moved(item, 10, 10, size))]);
    onPick(copies.map((_, index) => items.length + index));
  };
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.target !== event.currentTarget) return;
    const chosen = picked.flatMap((index) => (items[index] ? [items[index]!] : []));
    const key = event.key.toLowerCase();
    if (event.key === "Escape") {
      if (drag) cancel();
      else onPick([]);
      return;
    }
    if (event.metaKey || event.ctrlKey) {
      if (key === "a") onPick(items.map((_, index) => index));
      else if (key === "c" && chosen.length) clipboard.current = chosen;
      else if (key === "v" && clipboard.current.length && !readOnly) add(clipboard.current);
      else if (key === "d" && chosen.length && !readOnly) add(chosen);
      else return;
      event.preventDefault();
      return;
    }
    if (!chosen.length || readOnly) return;
    if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      onItems(items.filter((item, index) => !picked.includes(index) || item.locked));
      onPick([]);
      return;
    }
    const by = event.shiftKey ? 10 : 1;
    const dx = event.key === "ArrowLeft" ? -by : event.key === "ArrowRight" ? by : 0;
    const dy = event.key === "ArrowUp" ? -by : event.key === "ArrowDown" ? by : 0;
    if (!dx && !dy) return;
    event.preventDefault();
    onItems(items.map((item, index) => (picked.includes(index) && !item.locked ? moved(item, dx, dy, size) : item)));
  };

  const single = picked.length === 1 ? shown[picked[0]!] : undefined;
  const nextZoom = (up: boolean) =>
    up
      ? ZOOMS.find((entry) => entry > scale + 0.01)
      : [...ZOOMS].reverse().find((entry) => entry < scale - 0.01);

  return (
    <div className="flex min-w-0 flex-col" data-testid={`${testId}-container`}>
      <div role="toolbar" aria-label={t("tools")} className="flex flex-wrap items-center gap-1 border-b border-ui-border px-3 py-1.5">
        <ActionButton kind="quiet" size="sm" disabled={readOnly || !canUndo} onClick={onUndo} data-testid={`${testId}-undo`}>{t("undo")}</ActionButton>
        <ActionButton kind="quiet" size="sm" disabled={readOnly || !canRedo} onClick={onRedo} data-testid={`${testId}-redo`}>{t("redo")}</ActionButton>
        <ActionButton kind="quiet" size="sm" aria-pressed={snap} className={snap ? "bg-ui-accent-soft text-ui-accent-soft-ink" : undefined} onClick={() => setSnap(!snap)} data-testid={`${testId}-snap-toggle`}>{t("snap")}</ActionButton>
        <span className="ms-auto flex items-center gap-1">
          <ActionButton kind="quiet" size="sm" aria-label={t("smaller")} disabled={!nextZoom(false)} onClick={() => setZoom(nextZoom(false) ?? scale)}><span aria-hidden="true">−</span></ActionButton>
          <span role="status" className="min-w-12 text-center text-[13px] text-ui-muted"><bdi>{format.number(Math.round(scale * 100))}%</bdi></span>
          <ActionButton kind="quiet" size="sm" icon="plus" aria-label={t("larger")} disabled={!nextZoom(true)} onClick={() => setZoom(nextZoom(true) ?? scale)} />
          <ActionButton kind="quiet" size="sm" disabled={zoom === null} onClick={() => setZoom(null)}>{t("fit")}</ActionButton>
        </span>
      </div>
      {/* A label is measured from its left edge in every language. */}
      <div
        ref={frame}
        dir="ltr"
        role="group"
        tabIndex={0}
        aria-label={t("label")}
        aria-describedby={`${testId}-help`}
        onKeyDown={onKeyDown}
        className="flex max-h-[72vh] min-h-[420px] flex-1 overflow-auto bg-ui-highlight/50 p-6 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ui-accent"
        data-testid={`${testId}-viewport`}
        onDragOver={(event) => {
          if (!readOnly && event.dataTransfer.types.includes(DRAG_TYPE)) event.preventDefault();
        }}
        onDrop={(event) => {
          const dropped = readDrop(event.dataTransfer.getData(DRAG_TYPE));
          if (!dropped || readOnly) return;
          event.preventDefault();
          onDropItem(dropped.kind, dropped.extra, point(event));
        }}
      >
        <p id={`${testId}-help`} className="sr-only">{t("help")}</p>
        <svg
          ref={svg}
          width={size.w * scale}
          height={size.h * scale}
          viewBox={`0 0 ${size.w} ${size.h}`}
          className="m-auto block shrink-0 select-none shadow-md"
          style={{ background: "#fff", touchAction: "none" }}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
                    const at = point(event);
            start(event, { kind: "box", ...at, toX: at.x, toY: at.y });
          }}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={cancel}
          data-testid={`${testId}-svg`}
        >
          {shown.map((item, index) => (
            <ItemShape
              key={index}
              item={item}
              box={boxOf(item, size)}
              text={sampleOf(item, examples)}
              name={names(item)}
              picked={picked.includes(index)}
              locked={readOnly || Boolean(item.locked)}
              onDown={(event) => onItemDown(event, index)}
              testId={`${testId}-item-${index}`}
            />
          ))}
          {single && !readOnly && !single.locked ? (
            <Handles
              item={single}
              box={boxOf(single, size)}
              scale={scale}
              onDown={(event, handle) => {
                if (event.button !== 0) return;
                event.stopPropagation();
                start(event, { kind: "size", ...point(event), from: items, index: picked[0]!, handle });
              }}
            />
          ) : null}
          {drag?.kind === "box" ? (
            <rect
              x={Math.min(drag.x, drag.toX)}
              y={Math.min(drag.y, drag.toY)}
              width={Math.abs(drag.toX - drag.x)}
              height={Math.abs(drag.toY - drag.y)}
              fill="rgb(37 99 235 / 0.08)"
              stroke="#2563eb"
              strokeWidth={1 / scale}
            />
          ) : null}
        </svg>
      </div>
    </div>
  );
}

function readDrop(value: string): { kind: Kind; extra: Partial<Item> } | null {
  try {
    const parsed = JSON.parse(value) as { kind?: Kind; extra?: Partial<Item> };
    return parsed.kind && KINDS.includes(parsed.kind) ? { kind: parsed.kind, extra: parsed.extra ?? {} } : null;
  } catch {
    return null;
  }
}

const CURSORS: Record<Handle, string> = { nw: "nwse-resize", se: "nwse-resize", ne: "nesw-resize", sw: "nesw-resize", n: "ns-resize", s: "ns-resize", e: "ew-resize", w: "ew-resize" };

function Handles({ item, box, scale, onDown }: { item: Item; box: Box; scale: number; onDown: (event: React.PointerEvent, handle: Handle) => void }) {
  const handles = item.type !== "line" ? HANDLES : box.w >= box.h ? (["w", "e"] as const) : (["n", "s"] as const);
  const side = 8 / scale;
  return (
    <>
      {handles.map((handle) => {
        const x = box.x + (handle.includes("w") ? 0 : handle.includes("e") ? box.w : box.w / 2);
        const y = box.y + (handle.includes("n") ? 0 : handle.includes("s") ? box.h : box.h / 2);
        return (
          <g key={handle} onPointerDown={(event) => onDown(event, handle)} style={{ cursor: CURSORS[handle] }}>
            <rect x={x - side} y={y - side} width={side * 2} height={side * 2} fill="transparent" />
            <rect x={x - side / 2} y={y - side / 2} width={side} height={side} fill="#fff" stroke="#2563eb" strokeWidth={1.5 / scale} />
          </g>
        );
      })}
    </>
  );
}

const ink = (value: string | undefined, fallback: string) => {
  const color = value?.trim();
  return !color ? fallback : /^[0-9a-f]{3,8}$/i.test(color) ? `#${color}` : color;
};

function ItemShape({ item, box, text, name, picked, locked, onDown, testId }: {
  item: Item;
  box: Box;
  text: string;
  name: string;
  picked: boolean;
  locked: boolean;
  onDown: (event: React.PointerEvent) => void;
  testId: string;
}) {
  const color = ink(item.color, "#000");
  const thick = item.stroke_width ?? 1;
  // The printer turns an item the other way round, about the corner it is placed by.
  const turn =
    item.rotation && item.type !== "line" && item.type !== "rect"
      ? `rotate(${-item.rotation} ${item.x} ${box.y + box.h})`
      : undefined;
  return (
    <g onPointerDown={onDown} transform={turn} style={{ cursor: locked ? "default" : "move" }} className="group" data-testid={testId}>
      <title>{name}</title>
      {item.type === "line" ? (
        <line
          x1={item.x}
          y1={box.y + (item.y >= (item.height ?? item.y) ? 0 : box.h)}
          x2={item.width ?? item.x}
          y2={box.y + (item.y >= (item.height ?? item.y) ? box.h : 0)}
          stroke={color}
          strokeWidth={thick}
        />
      ) : item.type === "rect" ? (
        <rect x={box.x} y={box.y} width={box.w} height={box.h} fill={ink(item.fill_color, "none")} stroke={color} strokeWidth={thick} />
      ) : item.type === "barcode" ? (
        <Bars item={item} box={box} value={text} />
      ) : item.type === "image" ? (
        <Picture box={box} name={name} quiet={Boolean(item.render_if)} />
      ) : (
        <Words item={item} box={box} text={text || name} faint={!text} color={color} />
      )}
      <rect
        x={box.x - 2}
        y={box.y - 2}
        width={box.w + 4}
        height={box.h + 4}
        fill="transparent"
        strokeWidth={1}
        className={cn(picked ? "stroke-[#2563eb]" : "stroke-transparent group-hover:stroke-[#93c5fd]")}
        vectorEffect="non-scaling-stroke"
      />
    </g>
  );
}

let pen: CanvasRenderingContext2D | null | undefined;
/** Width of a text at size 1, as close to the printer's Helvetica as the browser has. */
function measured(text: string, bold: boolean) {
  if (pen === undefined) {
    try {
      pen = typeof document === "undefined" ? null : document.createElement("canvas").getContext("2d");
    } catch {
      pen = null;
    }
  }
  if (!pen) return text.length * 0.55;
  pen.font = `${bold ? 700 : 400} 100px Helvetica, Arial, sans-serif`;
  return pen.measureText(text).width / 100;
}

function Words({ item, box, text, faint, color }: { item: Item; box: Box; text: string; faint: boolean; color: string }) {
  const bold = isBold(item.font);
  const wanted = item.font_size ?? 12;
  const lines: string[] = [];
  let size = wanted;
  if (item.wrap) {
    for (const word of text.split(/\s+/)) {
      const last = lines.at(-1);
      if (last !== undefined && measured(`${last} ${word}`, bold) * size <= box.w) lines[lines.length - 1] = `${last} ${word}`;
      else lines.push(word);
    }
  } else lines.push(text);
  // Text that does not fit prints smaller.
  const widest = Math.max(...lines.map((line) => measured(line, bold)), 0.01);
  size = Math.max(1, Math.min(size, box.w / widest, box.h / (lines.length * 1.1)));
  const tall = lines.length * size * 1.1;
  const top = item.valign === "top" ? box.y : item.valign === "middle" ? box.y + (box.h - tall) / 2 : box.y + box.h - tall;
  const x = item.align === "right" ? box.x + box.w : item.align === "center" ? box.x + box.w / 2 : box.x;
  return (
    <text
      fontSize={size}
      fontFamily="Helvetica, Arial, sans-serif"
      fontWeight={bold ? 700 : 400}
      fill={faint ? "#64748b" : color}
      textAnchor={item.align === "right" ? "end" : item.align === "center" ? "middle" : "start"}
      style={{ pointerEvents: "none" }}
    >
      {lines.map((line, index) => (
        <tspan key={index} x={x} y={top + size * 0.9 + index * size * 1.1}>{line}</tspan>
      ))}
    </text>
  );
}

function Picture({ box, name, quiet }: { box: Box; name: string; quiet: boolean }) {
  return (
    <>
      <rect x={box.x} y={box.y} width={box.w} height={box.h} fill={quiet ? "none" : "#f1f5f9"} stroke="#94a3b8" strokeDasharray="4 3" strokeWidth={0.75} />
      {quiet ? null : (
        <text x={box.x + box.w / 2} y={box.y + box.h / 2 + 3} fontSize={Math.min(9, box.h * 0.6)} fill="#475569" textAnchor="middle" fontFamily="Helvetica, Arial, sans-serif" style={{ pointerEvents: "none" }}>{name}</text>
      )}
    </>
  );
}

const drawn = new Map<string, { view: string; shape: string } | null>();

/** The real symbol for the sample value, not a picture of one. */
function Bars({ item, box, value }: { item: Item; box: Box; value: string }) {
  const kind = normalizeBarcodeType(item.barcode_type || "code128");
  const key = `${kind}:${value}`;
  const [, ready] = React.useReducer((count: number) => count + 1, 0);
  React.useEffect(() => {
    const config = getBarcodeConfig(kind);
    if (drawn.has(key) || !config || !value) return;
    let live = true;
    void loadBarcodeRenderer()
      .then((render) => {
        const image = render(config.encoder, { text: value, scale: 2, includetext: false });
        const parts = /viewBox="([^"]+)"[^>]*>([\s\S]*)<\/svg>/.exec(image);
        drawn.set(key, parts ? { view: parts[1]!, shape: parts[2]! } : null);
      })
      .catch(() => drawn.set(key, null))
      .finally(() => {
        if (live) ready();
      });
    return () => {
      live = false;
    };
  }, [key, kind, value]);
  const symbol = drawn.get(key);
  const digits = item.human_readable !== false;
  const height = Math.max(4, box.h - (item.reserve_bottom ?? 0) - (digits ? 9 : 0));
  const flat = !getBarcodeConfig(kind)?.is2D;
  return (
    <>
      {symbol ? (
        <svg
          x={box.x}
          y={box.y}
          width={box.w}
          height={height}
          viewBox={symbol.view}
          preserveAspectRatio={flat ? "none" : item.align === "right" ? "xMaxYMid" : item.align === "center" ? "xMidYMid" : "xMinYMid"}
          dangerouslySetInnerHTML={{ __html: symbol.shape }}
        />
      ) : (
        <rect x={box.x} y={box.y} width={box.w} height={height} fill="#f1f5f9" stroke="#94a3b8" strokeWidth={0.75} />
      )}
      {digits && value ? (
        <text x={box.x + box.w / 2} y={box.y + height + 8} fontSize={8} textAnchor="middle" fontFamily="Helvetica, Arial, sans-serif">{value}</text>
      ) : null}
    </>
  );
}

