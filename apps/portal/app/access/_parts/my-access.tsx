"use client";

import * as React from "react";
import { useLocale, useTranslations } from "next-intl";
import {
  Blank,
  Card,
  Chip,
  Facts,
  Icon,
  Screen,
  Split,
  Technical,
  fieldClasses,
} from "../../_kit";
import { usePortal } from "../../_kit/client";
import { AccessHead } from "./access-head";
import { groupPermissions } from "./access-model";
import { useAccessWords } from "./use-access-words";

export type AccessPerson = {
  name: string | null;
  email: string | null;
  role: string | null;
  locale: string | null;
  scopeLabel: string | null;
  references: {
    user: string | null;
    organization: string | null;
    scope: string | null;
    settings: string | null;
  };
};

export function MyAccess({ person }: { person: AccessPerson }) {
  const t = useTranslations("portal.settings.access");
  const words = useAccessWords();
  const locale = useLocale();
  const {
    capabilities,
    organization,
    scopeType,
    displayTimeZone: timeZone,
  } = usePortal();
  const [search, setSearch] = React.useState("");
  const everything = capabilities.includes("*");
  const query = search.trim().toLowerCase();
  const areas = groupPermissions(capabilities)
    .map((area) => ({
      ...area,
      permissions: area.permissions.filter(
        (permission) =>
          !query ||
          `${words.area(area.key)} ${words.permission(permission)}`
            .toLowerCase()
            .includes(query),
      ),
    }))
    .filter((area) => area.permissions.length > 0);
  const language = person.locale
    ? new Intl.DisplayNames([locale], { type: "language" }).of(
        person.locale.split("-")[0]!,
      )
    : null;
  const zone = new Intl.DateTimeFormat(locale, {
    timeZone,
    timeZoneName: "longGeneric",
  })
    .formatToParts(new Date())
    .find((part) => part.type === "timeZoneName")?.value;
  const facts = [
    {
      label: t("facts.name"),
      value: (
        <span data-testid="portal-access-user-primary">
          {person.name || person.email}
        </span>
      ),
    },
    { label: t("facts.email"), value: person.name ? person.email : null },
    {
      label: t("facts.role"),
      value: person.role ? words.role(person.role) : null,
    },
    {
      label: t("facts.organization"),
      value: (
        <span data-testid="portal-access-org-primary">
          {organization?.name}
        </span>
      ),
    },
    {
      label: t("facts.sees"),
      value: (
        <span data-testid="portal-access-scope-primary">
          {words.scope(
            scopeType ?? "tenant",
            scopeType === "tenant" ? null : person.scopeLabel,
          )}
        </span>
      ),
    },
    { label: t("facts.language"), value: language },
    { label: t("facts.timeZone"), value: zone ?? timeZone },
  ].filter((fact) => fact.value);
  const references = [
    { label: t("technical.user"), value: person.references.user, mono: true },
    {
      label: t("technical.organization"),
      value: person.references.organization,
      mono: true,
    },
    { label: t("technical.scope"), value: person.references.scope, mono: true },
    {
      label: t("technical.settings"),
      value: person.references.settings,
      mono: true,
    },
  ].filter((fact) => fact.value);

  return (
    <Screen data-testid="portal-access-ready">
      <AccessHead current="mine" />
      <Split
        main={
          <Card
            title={t("canDo")}
            actions={
              everything ? (
                <Chip tone="success">{t("levels.everything")}</Chip>
              ) : null
            }
          >
            {everything ? (
              <p className="text-ui-muted">{t("everythingHint")}</p>
            ) : capabilities.length === 0 ? (
              <Blank>{t("nothing")}</Blank>
            ) : (
              <>
                <SearchBox
                  value={search}
                  onChange={setSearch}
                  label={t("searchPermissions")}
                />
                <p role="status" className="sr-only">
                  {t("results", {
                    count: areas.reduce(
                      (sum, area) => sum + area.permissions.length,
                      0,
                    ),
                  })}
                </p>
                {areas.length === 0 ? <Blank>{t("noMatch")}</Blank> : null}
                <div className="mt-2 divide-y divide-ui-border/60">
                  {areas.map((area) => (
                    <details
                      key={area.key}
                      open={query ? true : undefined}
                      className="group"
                    >
                      <summary className="flex min-h-[48px] cursor-pointer list-none items-center gap-3 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent">
                        <Icon
                          name="chevronDown"
                          className="shrink-0 text-ui-subtle transition-transform group-open:rotate-180"
                        />
                        <span className="min-w-0 flex-1 font-medium">
                          {words.area(area.key)}
                        </span>
                        <span className="text-[13px] text-ui-subtle">
                          {t("permissionCount", {
                            count: area.permissions.length,
                          })}
                        </span>
                      </summary>
                      <ul className="grid gap-x-6 pb-3 ps-7 sm:grid-cols-2">
                        {area.permissions.map((permission) => (
                          <li
                            key={permission}
                            className="flex items-start gap-2 py-1"
                          >
                            <Icon
                              name="check"
                              className="mt-0.5 shrink-0 text-ui-success"
                            />
                            <span>{words.permission(permission)}</span>
                          </li>
                        ))}
                      </ul>
                    </details>
                  ))}
                </div>
              </>
            )}
          </Card>
        }
        side={
          <>
            <Card title={t("me")}>
              <Facts items={facts} />
            </Card>
            {references.length ? (
              <Technical label={t("technical.title")}>
                <Facts items={references} />
              </Technical>
            ) : null}
          </>
        }
      />
    </Screen>
  );
}

export function SearchBox({
  value,
  onChange,
  label,
}: {
  value: string;
  onChange: (value: string) => void;
  label: string;
}) {
  return (
    <div className="relative">
      <Icon
        name="search"
        className="pointer-events-none absolute start-3 top-1/2 -translate-y-1/2 text-ui-subtle"
      />
      <input
        type="search"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={label}
        aria-label={label}
        className={`${fieldClasses} ps-9`}
      />
    </div>
  );
}
