"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import {
  ActionLink,
  Blank,
  Card,
  Chip,
  Facts,
  Screen,
  Technical,
} from "../../_kit";
import { usePortal } from "../../_kit/client";
import { AccessHead } from "./access-head";
import { normalizePolicy } from "./access-model";
import { RoleTable } from "./role-table";
import { useAccessWords } from "./use-access-words";

export type PolicyInfo = {
  scopeType: string | null;
  scopeLabel: string | null;
  scopeReference: string | null;
  settingsReference: string | null;
};

export function RequestChange() {
  const t = useTranslations("portal.settings.access");
  const { can, href } = usePortal();
  if (can("access_policy.request")) {
    return (
      <ActionLink
        href={href("/access-policy/request")}
        kind="main"
        icon="edit"
        data-testid="portal-access-policy-request"
      >
        {t("tabs.request")}
      </ActionLink>
    );
  }
  return null;
}

export function PolicyView({
  policy,
  info,
}: {
  policy: unknown;
  info: PolicyInfo;
}) {
  const t = useTranslations("portal.settings.access");
  const words = useAccessWords();
  const { assignments, denies, roles } = React.useMemo(
    () => normalizePolicy(policy),
    [policy],
  );
  const roleName = (key: string) =>
    words.role(key, roles.find((role) => role.key === key)?.label);
  const given = Object.entries(assignments.user_type ?? {});
  const people = Object.keys(assignments.user_id ?? {}).length;
  return (
    <Screen data-testid="portal-access-policy-ready">
      <AccessHead
        current="roles"
        sub={
          <span data-testid="portal-access-policy-summary-scope">
            {t("appliesTo", {
              scope: words.scope(info.scopeType, info.scopeLabel),
            })}
          </span>
        }
        actions={<RequestChange />}
      />
      <RoleTable policy={policy} testId="portal-access-policy-roles" />
      <div className="grid items-start gap-4 lg:grid-cols-2">
        <Card title={t("exceptions.title")}>
          {denies.length === 0 ? (
            <p className="text-ui-muted">{t("exceptions.none")}</p>
          ) : (
            <ul className="divide-y divide-ui-border/60">
              {denies.map((deny, index) => (
                <li
                  key={`${deny.capability_key}-${index}`}
                  className="flex flex-wrap items-center gap-2 py-2"
                >
                  <div className="min-w-0 flex-1 basis-48">
                    <p className="font-medium">
                      {words.permission(deny.capability_key)}
                    </p>
                    <p
                      className="text-[13px] text-ui-subtle"
                      data-testid={`portal-access-policy-deny-${index}-scope`}
                    >
                      {[
                        words.scope(
                          deny.scope_type,
                          typeof deny.scope_label === "string"
                            ? deny.scope_label
                            : typeof deny.scope_name === "string"
                              ? deny.scope_name
                              : null,
                        ) || t("exceptions.everyone"),
                        deny.reason,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                  </div>
                  <Chip tone="danger">{t("exceptions.blocked")}</Chip>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card title={t("given.title")}>
          {given.length === 0 && people === 0 ? (
            <Blank>{t("given.none")}</Blank>
          ) : (
            <details>
              <summary className="flex min-h-[44px] cursor-pointer items-center rounded text-ui-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent">
                {t("given.summary", { count: given.length })}
              </summary>
              <Facts
                items={given.map(([type, keys]) => ({
                  label: words.role(type),
                  value: keys.map(roleName).join(t("comma")),
                }))}
              />
            </details>
          )}
          {people > 0 ? (
            <p className="mt-2 text-ui-muted">
              {t("given.people", { count: people })}
            </p>
          ) : null}
        </Card>
      </div>
      <div data-testid="portal-access-policy-technical">
        <Technical label={t("technical.title")}>
          <Facts
            items={[
              ...(info.scopeReference
                ? [
                    {
                      label: t("technical.scope"),
                      value: (
                        <span data-testid="portal-access-policy-summary-scope-reference">
                          {info.scopeReference}
                        </span>
                      ),
                      mono: true,
                    },
                  ]
                : []),
              ...(info.settingsReference
                ? [
                    {
                      label: t("technical.settings"),
                      value: (
                        <span data-testid="portal-access-policy-summary-settings-resolution">
                          {info.settingsReference}
                        </span>
                      ),
                      mono: true,
                    },
                  ]
                : []),
            ]}
          />
        </Technical>
      </div>
    </Screen>
  );
}
