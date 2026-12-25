"use client";

import * as React from "react";
import dynamic from "next/dynamic";
import { useTranslations } from "next-intl";
import { ActionButton, ActionLink, Card, Chip, Facts, LoadingRows, PageHead, Screen, Technical } from "../../_kit";
import { usePortal, Workbench, type Row } from "../../_kit/client";
import { EditDialog, useEditable } from "./edit-dialog";
import { LinkTabs } from "./link-tabs";
import { hasActions, ResourceActions, useRefresh } from "./resource-actions";
import { RouteStops } from "./resource-list";
import { isStatusKey, searchKeys, titleKey, type RelatedList, type ResourceSpec } from "./resource-spec";
import { useProfile } from "./use-profile";

// Only a list whose steps can be reordered uses this table.
const RelatedResourceTableClient = dynamic(
  () => import("../../../../../packages/ui/src/related-resource-table-client").then((mod) => mod.RelatedResourceTableClient),
  { loading: () => <LoadingRows rows={4} /> }
);

/** Fields that only mean something to the system. */
const NOISE = new Set(["queue_key", "task_type_key", "resource_type", "priority", "sla_minutes", "version", "row_version", "lock_version"]);

/** One record of any registry list: what it says, what can be done, what belongs to it. */
export function ResourceRecord({ spec, row, related, backHref, listTitle, openList, relatedRows }: {
  spec: ResourceSpec;
  row: Row;
  related: RelatedList[];
  backHref: string;
  listTitle: string;
  openList: string | null;
  relatedRows: Row[] | null;
}) {
  const t = useTranslations("portal.operations");
  const { basePath, can, href, capabilities, timeZone } = usePortal();
  const { profile, fields } = useProfile(spec);
  const refresh = useRefresh();
  const editable = useEditable(spec);
  const [editing, setEditing] = React.useState(false);
  const id = String(row[spec.idKey] ?? "");
  const title = profile.title(row);
  const status = profile.status?.(row);
  const downloadable = spec.resource.download && (!spec.resource.download.capability || can(spec.resource.download.capability));
  const actionable = hasActions(spec) || spec.key === "routes" || (spec.claim && !row.assigned_to);

  const known = new Map(spec.columns.map((column) => [column.key, column]));
  const source = (key: string) => known.get(key) ?? { key };
  const covered = new Set(profile.columns.map((column) => column.key));
  // The list's own fields come first, in its order and words; then whatever else the record holds.
  const facts = [
    ...profile.columns.map((column) => ({ key: column.key, label: column.label, mono: column.mono, shown: column.value?.(row) ?? "" })),
    ...[...new Set([...known.keys(), ...Object.keys(row)])]
      .filter((key) => !covered.has(key) && key !== "id" && key !== "organization_id" && key !== spec.idKey && !fields.isRaw(key, row[key]))
      .map((key) => ({ key, label: fields.label(source(key)), mono: undefined, shown: fields.words(source(key), row) })),
  ].filter(({ key, shown }) => shown && shown !== title && !NOISE.has(key) && !(status && (key === "status" || isStatusKey(key)) && shown === status.label));
  const raw = Object.keys(row).filter(
    (key) => row[key] !== null && row[key] !== "" && (key === "id" || key === spec.idKey || NOISE.has(key) || fields.isRaw(key, row[key]))
  );
  const sections = new Map<string, typeof facts>();
  for (const fact of facts) {
    const name = known.get(fact.key)?.detailSection?.trim() ?? "";
    sections.set(name, [...(sections.get(name) ?? []), fact]);
  }
  const labelOf = (entry: RelatedList) => (t.has(`resources.${entry.resource}`) ? t(`resources.${entry.resource}`) : entry.label);
  const list = related.find((entry) => entry.resource === openList) ?? related[0];
  const listHref = (resource: string) => `${backHref}${backHref.includes("?") ? "&" : "?"}id=${encodeURIComponent(id)}&list=${resource}`;

  return (
    <Screen data-testid="portal-resource-detail">
      <PageHead
        title={<bdi>{title}</bdi>}
        back={{ href: backHref, label: listTitle }}
        status={status ? <Chip tone={status.tone}>{status.label}</Chip> : null}
        actions={
          editable.size || downloadable || (profile.shipment?.(row) && can("shipments.read")) ? (
            <>
              {profile.shipment?.(row) && can("shipments.read") ? <ActionLink href={href(`/resources/shipments?id=${encodeURIComponent(profile.shipment(row))}`)} icon="package">{t("openShipment")}</ActionLink> : null}
              {downloadable ? (
                <a className="contents" href={`${basePath}/api/resource-download?${new URLSearchParams({ resource: spec.key, id })}`} data-testid="portal-resource-detail-download">
                  <span className="inline-flex min-h-[44px] items-center rounded-[var(--ui-radius-control)] border border-ui-border-strong bg-ui-surface px-4 font-semibold text-ui-ink hover:bg-ui-highlight md:min-h-[38px]">{t("download")}</span>
                </a>
              ) : null}
              {editable.size ? <ActionButton icon="edit" onClick={() => setEditing(true)}>{t("edit.open")}</ActionButton> : null}
            </>
          ) : null
        }
      />
      {actionable ? <ResourceActions spec={spec} rows={[row]} nameOf={profile.title} testIdPrefix="portal-resource-detail-actions" /> : null}
      <div className="grid items-start gap-4 lg:grid-cols-2">
        {[...sections].map(([name, entries]) => (
          <Card key={name} title={name ? (t.has(`sections.${name}`) ? t(`sections.${name}`) : name) : t("details")}>
            <Facts items={entries.map(({ key, label, mono, shown }) => ({
                label,
                mono,
                value: fields.words(source(key), row) === shown ? fields.show(source(key), row, true) : shown,
              }))} />
          </Card>
        ))}
        {spec.key === "routes" ? <Card><RouteStops routeId={id} fields={fields} all={href(`/operations/routes/route_stops?route_run_id=${encodeURIComponent(id)}`)} /></Card> : null}
      </div>
      {list ? (
        <>
          {related.length > 1 ? (
            <LinkTabs label={t("belongs")} tabs={related.map((entry) => ({ href: listHref(entry.resource), label: labelOf(entry), active: entry === list }))} />
          ) : (
            <h2 className="text-[15px] font-semibold">{labelOf(list)}</h2>
          )}
          {list.reorder?.order_column && relatedRows ? (
            // Putting steps in order is only in today's table, so it stays for the lists that allow it.
            <RelatedResourceTableClient
              resourceKey={list.resource}
              columns={list.columns}
              items={relatedRows}
              idKey={list.idKey}
              baseHref={`${basePath}/resources/${list.resource}`}
              appBasePath={basePath}
              reorder={list.reorder}
              capabilities={capabilities}
              capabilityWrite={list.capabilityWrite}
              timeZone={timeZone}
              testIdPrefix={`portal-resource-related-${list.resource}`}
            />
          ) : (
            <RelatedRows key={list.resource} list={{ ...list, label: labelOf(list) }} row={row} />
          )}
        </>
      ) : null}
      {raw.length ? (
        <Technical label={t("technical")}>
          <Facts
            items={raw.map((key) => {
              const value = row[key];
              return {
                label: fields.label(source(key)),
                mono: true,
                value: typeof value === "object" ? <pre className="max-w-full overflow-x-auto whitespace-pre-wrap break-all text-xs" dir="ltr">{JSON.stringify(value, null, 2)}</pre> : String(value),
              };
            })}
          />
        </Technical>
      ) : null}
      {editing ? <EditDialog spec={spec} row={row} fields={fields} onClose={() => setEditing(false)} onDone={refresh} /> : null}
    </Screen>
  );
}

function RelatedRows({ list, row }: { list: RelatedList; row: Row }) {
  const { href } = usePortal();
  const spec: ResourceSpec = {
    key: list.resource, label: list.label, resource: { key: list.resource } as ResourceSpec["resource"], idKey: list.idKey, columns: list.columns,
    filterKeys: list.filterKeys, sort: null, commands: [], commandsFailed: false, claim: null, views: [], addressRules: [], importHref: null,
  };
  const { profile } = useProfile(spec);
  const first = titleKey(list.columns);
  // The field that points back at this record says the same on every row.
  const columns = profile.columns.filter((column) => column.key === first || !list.keys.some(({ filter }) => filter === column.key));
  return (
    <Workbench
      id={`related.${list.resource}`}
      label={list.label}
      source={{
        resource: list.resource,
        filters: Object.fromEntries(list.keys.map(({ filter, from }) => [filter, String(row[from])])),
        searchKeys: searchKeys(list.filterKeys),
        pageSize: 25,
      }}
      rowId={(entry) => String(entry[list.idKey] ?? "")}
      title={profile.title}
      status={profile.status}
      sub={profile.sub}
      subEnd={profile.subEnd}
      columns={columns}
      href={(entry) => href(`/resources/${list.resource}?id=${encodeURIComponent(String(entry[list.idKey] ?? ""))}`)}
      testId={`portal-resource-related-${list.resource}`}
    />
  );
}
