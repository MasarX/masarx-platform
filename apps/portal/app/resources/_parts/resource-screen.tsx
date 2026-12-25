import type { ReactNode } from "react";
import { createUiServerClient } from "@masarx/api/server";
import { formatUiError, getCapabilityDenial, isAuthorizationUiError, isStatementTimeoutUiError } from "../../../../../packages/ui/src/utils";
import type { AppViewContextWithConfig } from "../../../../shared/app-layout";
import { ActionLink, Blank, Card, Facts, PageHead, Screen, Technical } from "../../_kit";
import { loadSpec, type SpecResult } from "./load-spec";
import { ResourceList, type ListHead } from "./resource-list";
import { ResourceRecord } from "./resource-record";
import type { SearchParams } from "./resource-spec";

const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

export type ScreenOptions = Partial<Omit<ListHead, "path">> & { path: string };

/** The menu's word for a page, in the person's language. */
export function menuLabel(context: AppViewContextWithConfig, path: string): string | null {
  const target = `${context.safeBasePath ?? ""}${path}`;
  const find = (items: { href?: string | null; label: string; items?: unknown }[]): string | null => {
    for (const item of items) {
      const nested = Array.isArray(item.items) ? find(item.items as typeof items) : null;
      if (item.href === target) return item.label;
      if (nested) return nested;
    }
    return null;
  };
  return find((context.navigation?.sections ?? []).flatMap((section) => section.items));
}

function Message({ title, back, testId, children, action, technical }: { title: string; back?: { href: string; label: string }; testId: string; children: ReactNode; action?: ReactNode; technical?: ReactNode }) {
  return (
    <Screen data-testid={testId}>
      <PageHead title={title} back={back} />
      <Card><Blank action={action}>{children}</Blank></Card>
      {technical}
    </Screen>
  );
}

/** A registry list, or one of its records when the address names one. */
export async function ResourceScreen({ context, resourceKey, searchParams, options }: { context: AppViewContextWithConfig; resourceKey: string; searchParams: SearchParams; options: ScreenOptions }) {
  const { t } = context;
  const base = context.safeBasePath ?? "";
  const words = (key: string, values?: Record<string, string>) => t(`portal.operations.${key}`, values);
  const path = `${base}${options.path}`;
  const known = t.has(`portal.operations.resources.${resourceKey}`) ? words(`resources.${resourceKey}`) : null;
  const retry = <ActionLink href={path} icon="refresh" data-testid="portal-resource-error-retry">{words("tryAgain")}</ActionLink>;
  const failure = (error: unknown, title: string) => {
    if (getCapabilityDenial(error)) return <Message title={title} testId="portal-resource-blocked">{words("denied")}</Message>;
    if (isAuthorizationUiError(error)) {
      return <Message title={title} testId="portal-resource-error" action={<ActionLink href={`${base}/signin`}>{words("signIn")}</ActionLink>}>{words("signedOut")}</Message>;
    }
    return (
      <Message title={title} testId="portal-resource-error" action={retry}>
        <p role="alert">{isStatementTimeoutUiError(error) ? words("slow") : formatUiError(error, words("failed"))}</p>
      </Message>
    );
  };

  let result: SpecResult;
  try {
    result = await loadSpec(context, resourceKey, searchParams, path);
  } catch (error) {
    return failure(error, options.title ?? known ?? menuLabel(context, options.path) ?? words("list"));
  }
  if (result.state === "unknown") {
    return (
      <Message
        title={words("unknown")}
        testId="portal-resource-error"
        technical={
          <Technical label={words("technical")} data-testid="portal-resource-error-diagnostics">
            <Facts items={[{ label: words("askedFor"), value: resourceKey, mono: true }]} />
          </Technical>
        }
        action={
          <div className="flex flex-wrap justify-center gap-2">
            {result.suggestions.map((entry) => <ActionLink key={entry.key} href={`${base}/resources/${encodeURIComponent(entry.key)}`}>{entry.label}</ActionLink>)}
            <ActionLink href={base || "/"} icon="home">{words("home")}</ActionLink>
          </div>
        }
      >
        {words(result.suggestions.length ? "unknownWithSuggestions" : "unknownText")}
      </Message>
    );
  }
  const title = options.title ?? known ?? menuLabel(context, options.path) ?? (result.state === "ready" ? result.spec.label : words("list"));
  if (result.state === "denied") return <Message title={title} testId="portal-resource-blocked">{words("denied")}</Message>;

  const { spec, related } = result;
  const id = first(searchParams.id)?.trim();
  if (!id || first(searchParams.detail_open) === "0") {
    return <ResourceList spec={spec} head={{ ...options, title, path }} />;
  }
  const ui = createUiServerClient();
  let row: Record<string, unknown> | null;
  try {
    row = (await ui.getResource(resourceKey, id)) as Record<string, unknown> | null;
  } catch (error) {
    return failure(error, title);
  }
  if (!row) {
    return (
      <Message title={title} back={{ href: path, label: title }} testId="portal-resource-detail-missing" action={<ActionLink href={path}>{words("backToList")}</ActionLink>}>
        {words("notFound")}
      </Message>
    );
  }
  const lists = await related(row);
  const wanted = first(searchParams.list) ?? null;
  const open = lists.find((entry) => entry.resource === wanted) ?? lists[0];
  const relatedRows = open?.reorder?.order_column
    ? await ui
        .listResource(open.resource, Object.fromEntries(open.keys.map(({ filter, from }) => [filter, String(row[from])])), 200, 0, { key: open.reorder.order_column, direction: "asc" })
        .then((entry) => entry.items as Record<string, unknown>[])
        .catch(() => null)
    : null;
  return <ResourceRecord spec={spec} row={row} related={lists} backHref={path} listTitle={title} openList={wanted} relatedRows={relatedRows} />;
}
