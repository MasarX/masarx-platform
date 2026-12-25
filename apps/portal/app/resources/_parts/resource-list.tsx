"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient, type UiCommandDefinition } from "@masarx/api";
import { Dropdown, DropdownContent, DropdownItem, DropdownTrigger, formatUiError } from "@masarx/ui/client";
import Link from "next/link";
import { ActionButton, ActionLink, buttonClasses, Chip, Facts, Icon, Notice, PageHead, Screen } from "../../_kit";
import { useFormat, usePortal, Workbench, type Row, type WorkbenchView } from "../../_kit/client";
import { LinkTabs, type LinkTab } from "./link-tabs";
import { BulkDialog, ResourceActions, useBulk } from "./resource-actions";
import { isStatusKey, record, statusTone, text, type ResourceSpec } from "./resource-spec";
import { useProfile } from "./use-profile";

export type ListHead = {
  title: string;
  /** Address of this list, without its filters. */
  path: string;
  tabs?: LinkTab[];
  tabsLabel?: string;
  /** Other lists that belong to this subject. */
  more?: { href: string; label: string }[];
  /** The one main action of the page. */
  main?: { href: string; label: string; testId?: string };
  extra?: { href: string; label: string }[];
  empty?: string;
  /** Records here are made by the system, so there is nothing to import. */
  noImport?: boolean;
};

export function MoreLists({ items }: { items: { href: string; label: string }[] }) {
  const t = useTranslations("portal.operations");
  if (!items.length) return null;
  return (
    <Dropdown>
      <DropdownTrigger asChild>
        <button type="button" className={buttonClasses("line")}>
          {t("moreLists")}
          <Icon name="chevronDown" size={14} />
        </button>
      </DropdownTrigger>
      <DropdownContent align="end" className="max-h-96 overflow-y-auto">
        {items.map((item) => (
          <DropdownItem key={item.href} asChild className="min-h-[44px] md:min-h-[34px]">
            <Link href={item.href}>{item.label}</Link>
          </DropdownItem>
        ))}
      </DropdownContent>
    </Dropdown>
  );
}

/** Any registry list: the same screen whatever the resource, with its own words where the product has them. */
export function ResourceList({ spec, head }: { spec: ResourceSpec; head: ListHead }) {
  const t = useTranslations("portal.operations");
  const { can, href } = usePortal();
  const importHref = head.noImport ? null : spec.importHref;
  const { profile, fields } = useProfile(spec);
  const [picked, setPicked] = React.useState<{ rows: Row[]; command: UiCommandDefinition | null } | null>(null);
  const { direct, others } = useBulk(spec);
  const bulk = [
    ...direct.map((command) => ({ label: command.label, icon: "check" as const, run: (rows: Row[]) => setPicked({ rows, command }) })),
    ...(others ? [{ label: t("actions"), icon: "more" as const, run: (rows: Row[]) => setPicked({ rows, command: null }) }] : []),
  ];
  const id = (row: Row) => String(row[spec.idKey] ?? "");
  const open = (row: Row) => `${head.path}${head.path.includes("?") ? "&" : "?"}id=${encodeURIComponent(id(row))}`;
  const own: WorkbenchView<Row>[] = profile.views ?? (spec.views.length ? [{ key: "all", label: t("views.all") }] : []);
  const views = [...own, ...spec.views.map((view) => ({ key: view.key, label: view.label, rules: view.rules, sort: view.sort ?? undefined }))];
  const shown = profile.columns.filter((column) => !column.hidden);

  return (
    <Screen data-testid="portal-resource-ready">
      <PageHead
        title={head.title}
        actions={
          head.main || head.extra?.length || head.more?.length || importHref ? (
            <>
              <MoreLists items={head.more ?? []} />
              {head.extra?.map((link) => <ActionLink key={link.href} href={href(link.href)}>{link.label}</ActionLink>)}
              {importHref ? <ActionLink href={importHref} icon="upload" data-testid="portal-resource-import">{t("import")}</ActionLink> : null}
              {head.main ? <ActionLink href={head.main.href} kind="main" icon="plus" data-testid={head.main.testId}>{head.main.label}</ActionLink> : null}
            </>
          ) : null
        }
      />
      {head.tabs?.length ? <LinkTabs label={head.tabsLabel ?? head.title} tabs={head.tabs} /> : null}
      {spec.commandsFailed ? <Notice tone="warning">{t("actionsFailed")}</Notice> : null}
      {spec.addressRules.length ? (
        <Notice icon="filter" actions={<ActionLink size="sm" href={head.path}>{t("showAll")}</ActionLink>}>{t("narrowed")}</Notice>
      ) : null}
      <Workbench
        key={spec.key}
        id={`resource.${spec.key}`}
        label={head.title}
        source={{
          resource: spec.key,
          rules: spec.addressRules,
          searchKeys: profile.searchKeys,
          pageSearch: profile.searchKeys.length ? undefined : t("searchPage"),
          pageSize: profile.searchKeys.length ? 50 : 100,
          sort: profile.sort ?? spec.sort ?? undefined,
        }}
        rowId={id}
        title={profile.title}
        status={profile.status}
        sub={profile.sub}
        subEnd={profile.subEnd}
        alert={profile.alert}
        views={views}
        filters={profile.filters}
        groups={profile.groups}
        columns={profile.columns}
        href={open}
        bulk={bulk.length ? bulk : undefined}
        panel={(row) => (
          <>
            <ResourceActions spec={spec} rows={[row]} nameOf={profile.title} testIdPrefix="portal-resource-panel-actions" lead={!head.main} />
            <Facts
              items={shown.slice(1).flatMap((column) => {
                const plain = column.value?.(row);
                // Cells are cut to one line in the table; here there is room for all of it.
                const value = column.cell && (isStatusKey(column.key) || /_due_at$/.test(column.key)) ? column.cell(row) : <bdi>{plain}</bdi>;
                return plain && column.key !== "status" ? [{ label: column.label, value, mono: column.mono }] : [];
              })}
            />
            {spec.key === "routes" ? <RouteStops routeId={id(row)} fields={fields} /> : null}
            <div className="flex flex-wrap gap-2 max-md:[&>*]:flex-1">
              {profile.shipment?.(row) && can("shipments.read") ? <ActionLink href={href(`/resources/shipments?id=${encodeURIComponent(profile.shipment(row))}`)} icon="package">{t("openShipment")}</ActionLink> : null}
              <ActionLink href={open(row)} kind={profile.shipment ? "quiet" : "line"} data-testid="portal-resource-open">{t("open")}</ActionLink>
            </div>
          </>
        )}
        empty={head.empty}
        testId="portal-resource-table"
      />
      {picked ? <BulkDialog spec={spec} {...picked} nameOf={profile.title} onClose={() => setPicked(null)} /> : null}
    </Screen>
  );
}

/** The stops of one route in order, and how many are done. */
export function RouteStops({ routeId, fields, all }: { routeId: string; fields: ReturnType<typeof useProfile>["fields"]; all?: string }) {
  const t = useTranslations("portal.operations.stops");
  const kit = useTranslations("portal.kit.list");
  const format = useFormat();
  const stops = useQuery({
    queryKey: ["portal-list", "route_stops", "of", routeId],
    queryFn: () => createUiClient().listResource("route_stops", { route_run_id: routeId }, 200, 0, { key: "sequence_order", direction: "asc" }),
  });
  if (stops.isPending) return <p role="status" className="py-2 text-ui-subtle">{kit("loading")}</p>;
  if (stops.error) {
    return (
      <Notice tone="danger" role="alert" actions={<ActionButton size="sm" onClick={() => void stops.refetch()}>{kit("retry")}</ActionButton>}>
        {formatUiError(stops.error, t("failed"))}
      </Notice>
    );
  }
  const rows = stops.data.items as Row[];
  const total = stops.data.total ?? rows.length;
  const state = (row: Row) => text(record(record(row.metadata).closeout).state) || "open";
  const done = rows.filter((row) => state(row) !== "open").length;
  if (!rows.length) return <p className="py-2 text-ui-subtle">{t("none")}</p>;
  return (
    <section aria-label={t("list")} className={all ? undefined : "border-t border-ui-border pt-3"}>
      <div className="mb-2 flex items-center gap-2">
        <h3 className="flex-1 font-semibold">{t("list")}</h3>
        <span className="font-mono text-[13px]"><bdi>{format.number(done)}/{format.number(total)}</bdi></span>
      </div>
      <progress max={total} value={done} aria-label={t("progress", { done, total })} className="mb-2 h-1.5 w-full overflow-hidden rounded-full accent-[rgb(var(--ui-accent))]" />
      <ol className="max-h-80 divide-y divide-ui-border/60 overflow-y-auto" tabIndex={0} aria-label={t("list")}>
        {rows.map((row) => (
          <li key={String(row.id)} className="flex items-start gap-2.5 py-2">
            <span className="w-5 shrink-0 text-end font-mono text-[13px] text-ui-subtle">{format.number(row.sequence_order)}</span>
            <span className="min-w-0 flex-1">
              <span className="block break-words"><bdi>{fields.words({ key: "destination_address" }, row) || fields.word(row.stop_kind)}</bdi></span>
              <span className="block font-mono text-xs text-ui-subtle"><bdi>{fields.name("shipment", row.shipment_id)}</bdi></span>
            </span>
            {state(row) === "open" ? null : <Chip tone={statusTone(state(row))}>{fields.word(state(row))}</Chip>}
          </li>
        ))}
      </ol>
      {all ? <ActionLink size="sm" href={all} className="mt-3">{t("openAll")}</ActionLink> : null}
    </section>
  );
}
