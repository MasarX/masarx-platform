"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { createUiClient, type UiReadRegistry } from "@masarx/api";
import { cn, Modal, ModalContent, ModalTitle, reportUiEvent } from "@masarx/ui/client";
import { hasCapability } from "../../../../packages/ui/src/capabilities";
import { useCommandRegistry } from "../../../../packages/ui/src/command-registry-client";
import { Chip, fieldClasses, Icon, isIconName, type IconName } from "../_kit";
import { useShipmentStatus } from "../_kit/client";
import { buildListFilters } from "../_kit/workbench-state";
import { detailSearch, shipmentList } from "../resources/shipments/_parts/shipment-source";
import type { MenuSection } from "./menu";
import { bestMatches, runnableActions } from "./search-match";

type Hit = { id: string; label: string; href: string; icon: IconName; note?: string; end?: React.ReactNode; navigationId?: string };
type HitGroup = { key: string; label: string; hits: Hit[] };

const SHIPMENTS = 5;
/** What people start most, always offered; the organization's own actions join them when they match. */
const STARTS: { key: string; can: string[]; href: string; icon: IconName }[] = [
  { key: "createShipment", can: ["shipments.create", "shipments.write"], href: "/resources/shipments/new", icon: "plus" },
  { key: "import", can: ["shipments.create", "shipments.write"], href: "/imports/new", icon: "upload" },
  { key: "newTransfer", can: ["warehouse_transfers.write"], href: "/resources/warehouse_transfers/new", icon: "plus" },
];
const text = (value: unknown) => (typeof value === "string" ? value : "");

/** One box for everything: a shipment by number or name, any page this person can open, any action they can start. */
export function Search({
  onClose,
  menu,
  searchOnly,
  recents,
  onRecordRecent,
  capabilities,
  registry,
  basePath,
}: {
  onClose: () => void;
  menu: MenuSection[];
  searchOnly: MenuSection[];
  recents: string[];
  onRecordRecent: (id: string) => void;
  capabilities: Set<string>;
  registry: UiReadRegistry | null | undefined;
  basePath: string;
}) {
  const t = useTranslations("portal.frame.palette");
  const titles = useTranslations("portal.frame.titles");
  const locale = useLocale();
  const router = useRouter();
  const status = useShipmentStatus();
  const listId = React.useId();
  const [query, setQuery] = React.useState("");
  const [asked, setAsked] = React.useState("");
  const [active, setActive] = React.useState(0);
  const q = query.trim();
  const canFind = hasCapability(capabilities, "shipments.read");

  React.useEffect(() => {
    const timer = window.setTimeout(() => setAsked(q), 200);
    return () => window.clearTimeout(timer);
  }, [q]);

  const commands = useCommandRegistry({ staleTime: 60_000 });
  const lookUp = canFind && asked.length > 2;
  const found = useQuery({
    queryKey: ["portal-search-shipments", asked],
    enabled: lookUp,
    staleTime: 30_000,
    queryFn: () =>
      createUiClient().listResource(
        shipmentList.resource,
        buildListFilters({ picked: {}, q: asked, searchKeys: shipmentList.searchKeys }),
        SHIPMENTS,
        0,
        shipmentList.sort
      ),
  });

  const groups = React.useMemo<HitGroup[]>(() => {
    const page = (section: MenuSection, item: MenuSection["items"][number]): Hit => ({
      id: `nav-${item.id}`,
      navigationId: item.id,
      label: item.label,
      note: section.label === item.label ? undefined : section.label,
      href: item.href ?? "/",
      icon: isIconName(item.icon) ? item.icon : "list",
    });
    const pages = menu.flatMap((section) => section.items.map((item) => page(section, item)));
    const all = [...pages, ...searchOnly.flatMap((section) => section.items.map((item) => page(section, item)))];
    const starts = STARTS.filter((start) => start.can.some((capability) => hasCapability(capabilities, capability))).map(
      ({ key, href, icon }): Hit => ({ id: `cmd-${key}`, label: titles(key), href, icon })
    );
    if (!q) {
      const recent = recents.flatMap((id) => all.find((hit) => hit.navigationId === id) ?? []).slice(0, 4);
      return [
        { key: "recent", label: t("recent"), hits: recent },
        { key: "actions", label: t("actions"), hits: starts },
        { key: "pages", label: t("pages"), hits: pages.filter((hit) => !recent.includes(hit)) },
      ].filter((group) => group.hits.length);
    }
    const actions = runnableActions(commands.data ?? [], { capabilities, registry, basePath, locale, taken: new Set([...all, ...starts].map((hit) => hit.href)) });
    const shipments = (lookUp ? (found.data?.items ?? []) : []).map((row): Hit => {
      const chip = status(row.status);
      const name = text(row.recipient_label);
      const number = text(row.tracking_number);
      return {
        id: `shipment-${text(row.id)}`,
        label: number || name,
        note: number ? name : undefined,
        href: `/resources/shipments${detailSearch("", text(row.id))}`,
        icon: "package",
        end: <Chip tone={chip.tone}>{chip.label}</Chip>,
      };
    });
    if (shipments.length && (found.data?.total ?? 0) > shipments.length) {
      shipments.push({ id: "shipment-all", label: t("allShipments", { count: found.data?.total ?? 0 }), href: `/resources/shipments?q=${encodeURIComponent(asked)}`, icon: "list" });
    }
    return [
      { key: "shipments", label: t("shipments"), hits: shipments },
      { key: "pages", label: t("pages"), hits: bestMatches(all, q).slice(0, 8) },
      { key: "actions", label: t("actions"), hits: bestMatches([...starts, ...actions.map((action): Hit => ({ id: `cmd-${action.key}`, label: action.label, href: action.href, icon: "edit" }))], q).slice(0, 6) },
    ].filter((group) => group.hits.length);
  }, [asked, basePath, capabilities, commands.data, found.data, locale, lookUp, menu, q, recents, registry, searchOnly, status, t, titles]);

  const hits = groups.flatMap((group) => group.hits);
  const at = Math.min(active, Math.max(hits.length - 1, 0));
  const waiting = Boolean(q) && canFind && q.length > 2 && (asked !== q || found.isFetching);

  const optionId = (index: number) => `${listId}-${index}`;
  const move = (index: number) => {
    setActive(index);
    document.getElementById(optionId(index))?.scrollIntoView?.({ block: "nearest" });
  };
  const go = (hit: Hit | undefined) => {
    if (!hit) return;
    if (hit.navigationId) onRecordRecent(hit.navigationId);
    reportUiEvent({ type: "ui.command_palette.execute", timestamp: new Date().toISOString(), context: "portal", name: hit.id.split("-")[0] });
    onClose();
    router.push(hit.href);
  };
  React.useEffect(() => {
    reportUiEvent({ type: "ui.command_palette.open", timestamp: new Date().toISOString(), context: "portal" });
  }, []);

  let index = -1;
  return (
    <Modal open onOpenChange={(open: boolean) => (open ? undefined : onClose())}>
      <ModalContent
        aria-describedby={undefined}
        data-testid="portal-command-palette-modal"
        className="top-3 flex max-h-[min(560px,calc(100dvh-1.5rem))] w-[calc(100vw-1.5rem)] max-w-xl translate-y-0 flex-col overflow-hidden p-0 text-sm text-ui-ink md:top-[12vh]"
      >
        <ModalTitle className="sr-only">{t("title")}</ModalTitle>
        <div className="relative border-b border-ui-border p-2 pe-14 md:pe-2">
          <Icon name="search" size={18} className="pointer-events-none absolute start-5 top-1/2 -translate-y-1/2 text-ui-subtle" />
          <input
            autoFocus
            role="combobox"
            aria-expanded={hits.length > 0}
            aria-controls={listId}
            aria-activedescendant={hits.length ? optionId(at) : undefined}
            aria-autocomplete="list"
            aria-label={t(canFind ? "placeholder" : "placeholderPages")}
            placeholder={t(canFind ? "placeholder" : "placeholderPages")}
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActive(0);
            }}
            onKeyDown={(event) => {
              const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
              if (step && hits.length) {
                event.preventDefault();
                move((at + step + hits.length) % hits.length);
              } else if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                go(hits[at]);
              }
            }}
            className={cn(fieldClasses, "border-transparent bg-transparent ps-10 focus-visible:ring-0 focus-visible:ring-offset-0")}
            data-testid="portal-command-palette-search"
          />
          <button type="button" aria-label={t("close")} onClick={onClose} className="absolute end-1.5 top-2 inline-flex h-11 w-11 items-center justify-center rounded-lg hover:bg-ui-highlight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ui-accent md:hidden">
            <Icon name="x" size={18} />
          </button>
        </div>
        <div id={listId} role="listbox" aria-label={t("results")} className="min-h-0 flex-1 overflow-y-auto p-2 empty:hidden">
          {groups.map((group) => (
            <div key={group.key} role="group" aria-label={group.label} className="pb-1">
              <div aria-hidden className="px-2.5 pb-1 pt-2 text-xs font-semibold text-ui-subtle">{group.label}</div>
              {group.hits.map((hit) => {
                index += 1;
                const own = index;
                return (
                  <div
                    key={hit.id}
                    id={optionId(own)}
                    role="option"
                    aria-selected={own === at}
                    onMouseMove={() => (own === at ? undefined : setActive(own))}
                    onClick={() => go(hit)}
                    className={cn("flex min-h-[44px] cursor-pointer items-center gap-3 rounded-lg px-2.5 md:min-h-[38px]", own === at && "bg-ui-highlight")}
                    data-testid={`portal-command-palette-item-${hit.id}`}
                  >
                    <Icon name={hit.icon} className="text-ui-subtle" />
                    <span className="min-w-0 flex-1 truncate">
                      <bdi className="font-medium">{hit.label}</bdi>
                      {hit.note ? <span className="ms-2 text-[13px] text-ui-subtle"><bdi>{hit.note}</bdi></span> : null}
                    </span>
                    {hit.end}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
        <p role="status" className="px-4 pb-4 pt-1 text-ui-muted empty:hidden">
          {waiting ? (hits.length ? null : t("looking")) : found.isError && lookUp ? t("failed") : q && !hits.length ? t("none") : null}
        </p>
      </ModalContent>
    </Modal>
  );
}
