"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import { RelatedResourceTableClient } from "../../../../../packages/ui/src/related-resource-table-client";
import { ActionButton, ActionLink, Card, Chip, Facts, PageHead, Screen, Technical } from "../../_kit";
import { usePortal, Workbench, type Row } from "../../_kit/client";
import { EditDialog, useEditable } from "./edit-dialog";
import { LinkTabs } from "./link-tabs";
import { hasActions, ResourceActions, useRefresh } from "./resource-actions";
import { RouteStops } from "./resource-list";
import { isObjectKey, isStatusKey, orderColumns, searchKeys, titleKey, type RelatedList, type ResourceSpec } from "./spec";
import { useProfile } from "./use-profile";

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
  const { basePath, can, capabilities, timeZone } = usePortal();
  const { profile, fields } = useProfile(spec);
  const refresh = useRefresh();
  const editable = useEditable(spec);
  const [editing, setEditing] = React.useState(false);
  const id = String(row[spec.idKey] ?? "");
  const status = profile.status?.(row);
  const downloadable = spec.resource.download && (!spec.resource.download.capability || can(spec.resource.download.capability));
  const actionable = hasActions(spec) || spec.key === "routes" || (spec.claim && !row.assigned_to);

  const columns = new Map(spec.columns.map((column) => [column.key, column]));
  for (const key of Object.keys(row)) if (!columns.has(key)) columns.set(key, { key });
  const filled = [...columns.values()].filter(({ key }) => row[key] !== null && row[key] !== undefined && row[key] !== "");
  const raw = filled.filter(({ key }) => key === "id" || key === spec.idKey || fields.isRaw(key, row[key]));
  const sections = new Map<string, typeof filled>();
  const facts = orderColumns(filled, spec.key).filter((column) => !raw.includes(column) && !(status && isStatusKey(column.key)));
  // Objects that read as words, such as an address, are part of the record too.
  for (const column of [...facts, ...filled.filter((entry) => isObjectKey(entry.key) && !raw.includes(entry))]) {
    const name = column.detailSection?.trim() ?? "";
    sections.set(name, [...(sections.get(name) ?? []), column]);
  }
  // Route people come by name from the route itself, whoever is looking.
  const factOf = (column: (typeof filled)[number]) => {
    const routeName = spec.key === "routes" && { driver_user_id: "run_driver", vehicle_id: "run_vehicle", branch_id: "run_branch" }[column.key];
    const value = routeName ? fields.name(routeName as "run_driver", row.id) : "";
    return { label: fields.label(column), value: value || fields.show(column, row, true), mono: /(code|barcode|number)$/.test(column.key) };
  };
  const list = related.find((entry) => entry.resource === openList) ?? related[0];
  const listHref = (resource: string) => `${backHref}${backHref.includes("?") ? "&" : "?"}id=${encodeURIComponent(id)}&list=${resource}`;

  return (
    <Screen data-testid="portal-resource-detail">
      <PageHead
        title={<bdi>{profile.title(row)}</bdi>}
        back={{ href: backHref, label: listTitle }}
        status={status ? <Chip tone={status.tone}>{status.label}</Chip> : null}
        actions={
          editable.size || downloadable ? (
            <>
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
      {actionable ? <ResourceActions spec={spec} rows={[row]} testIdPrefix="portal-resource-detail-actions" /> : null}
      <div className="grid items-start gap-4 lg:grid-cols-2">
        {[...sections].map(([name, entries]) => (
          <Card key={name} title={name ? (t.has(`sections.${name}`) ? t(`sections.${name}`) : name) : t("details")}>
            <Facts items={entries.map(factOf)} />
          </Card>
        ))}
        {spec.key === "routes" ? <Card><RouteStops routeId={id} fields={fields} /></Card> : null}
      </div>
      {list ? (
        <>
          {related.length > 1 ? (
            <LinkTabs label={t("belongs")} tabs={related.map((entry) => ({ href: listHref(entry.resource), label: entry.label, active: entry === list }))} />
          ) : (
            <h2 className="text-[15px] font-semibold">{list.label}</h2>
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
            <RelatedRows key={list.resource} list={list} row={row} />
          )}
        </>
      ) : null}
      {raw.length ? (
        <Technical label={t("technical")}>
          <Facts
            items={raw.map((column) => {
              const value = row[column.key];
              return {
                label: fields.label(column),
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
