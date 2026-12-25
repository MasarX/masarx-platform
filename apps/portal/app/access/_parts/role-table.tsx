"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import {
  cn,
  Dropdown,
  DropdownContent,
  DropdownItem,
  DropdownTrigger,
} from "@masarx/ui/client";
import { Blank, buttonClasses, Card, Icon } from "../../_kit";
import { fieldClasses } from "../../_kit";
import { useIsPhone } from "../../_kit/client";
import {
  groupPermissions,
  levelOf,
  readPermissions,
  readRoles,
  setLevel,
  togglePermission,
  type Area,
  type Level,
  type RoleView,
} from "./access-model";
import { SearchBox } from "./my-access";
import { useAccessWords } from "./use-access-words";

const START_WITH = 4;
const LEVEL_CLASSES: Record<Level, string> = {
  none: "text-ui-subtle",
  view: "text-ui-ink",
  some: "bg-ui-info-soft text-ui-info-soft-ink",
  full: "bg-ui-accent-soft text-ui-accent-soft-ink",
};

/**
 * Who can do what: one row for each part of the product, one column for each chosen role. A row opens to its single
 * permissions. With `onChange` the same table edits the policy; without it the table only reads.
 */
export function RoleTable({
  policy,
  before,
  onChange,
  testId,
}: {
  policy: unknown;
  before?: unknown;
  onChange?: (policy: unknown) => void;
  testId?: string;
}) {
  const t = useTranslations("portal.settings.access");
  const words = useAccessWords();
  const phone = useIsPhone();
  const roles = React.useMemo(() => readRoles(policy), [policy]);
  const beforeRoles = React.useMemo(
    () =>
      new Map(
        (before ? readRoles(before) : []).map((role) => [role.key, role]),
      ),
    [before],
  );
  const areas = React.useMemo(
    () => groupPermissions(readPermissions(policy)),
    [policy],
  );
  const [search, setSearch] = React.useState("");
  const [picked, setPicked] = React.useState<string[] | null>(null);
  const [open, setOpen] = React.useState<string[]>([]);
  const limited = roles.filter((role) => !role.everything);
  const chosen =
    picked ??
    (limited.length ? limited : roles)
      .slice(0, START_WITH)
      .map((role) => role.key);
  const shown = roles
    .filter((role) => chosen.includes(role.key))
    .slice(0, phone ? 1 : undefined);
  const query = search.trim().toLowerCase();
  const rows = areas
    .map((area) => ({
      area,
      matches:
        query && !words.area(area.key).toLowerCase().includes(query)
          ? area.permissions.filter((permission) =>
              words.permission(permission).toLowerCase().includes(query),
            )
          : area.permissions,
    }))
    .filter((row) => row.matches.length > 0);
  const narrowed = Boolean(query);
  const changed = (role: RoleView, permissions: string[]) => {
    const old = beforeRoles.get(role.key);
    return (
      Boolean(before) &&
      permissions.some(
        (permission) =>
          role.permissions.has(permission) !==
          Boolean(old?.permissions.has(permission)),
      )
    );
  };

  const levelCell = (role: RoleView, area: Area) => {
    if (role.everything)
      return <LevelText level="full">{t("levels.everything")}</LevelText>;
    const level = levelOf(area, (permission) =>
      role.permissions.has(permission),
    );
    if (!onChange)
      return <LevelText level={level}>{words.level(level)}</LevelText>;
    const label = t("cell", {
      area: words.area(area.key),
      role: words.role(role.key, role.name),
    });
    return (
      <select
        aria-label={label}
        value={level}
        onChange={(event) =>
          onChange(
            setLevel(
              policy,
              role.key,
              area,
              event.target.value as Exclude<Level, "some">,
            ),
          )
        }
        className={cn(
          fieldClasses,
          "px-2 md:min-h-[34px]",
          LEVEL_CLASSES[level],
          changed(role, area.permissions) &&
            "border-ui-accent ring-1 ring-ui-accent",
        )}
      >
        {(["none", "view", "some", "full"] as const).map((option) =>
          option === "some" && level !== "some" ? null : (
            <option key={option} value={option} disabled={option === "some"}>
              {words.level(option)}
            </option>
          ),
        )}
      </select>
    );
  };

  const permissionCell = (role: RoleView, permission: string) => {
    const has = role.everything || role.permissions.has(permission);
    const label = t("cell", {
      area: words.permission(permission),
      role: words.role(role.key, role.name),
    });
    return onChange && !role.everything ? (
      <label className="inline-flex min-h-[44px] min-w-[44px] items-center md:min-h-[32px]">
        <input
          type="checkbox"
          checked={has}
          aria-label={label}
          onChange={() =>
            onChange(togglePermission(policy, role.key, permission))
          }
          className="h-[18px] w-[18px] accent-[rgb(var(--ui-accent))]"
        />
        {changed(role, [permission]) ? (
          <span className="ms-2 text-xs font-medium text-ui-accent">
            {t("changed")}
          </span>
        ) : null}
      </label>
    ) : (
      <span className={has ? "text-ui-success" : "text-ui-subtle"}>
        {has ? <Icon name="check" /> : <span aria-hidden>-</span>}
        <span className="sr-only">{has ? t("yes") : t("no")}</span>
      </span>
    );
  };

  if (roles.length === 0 || areas.length === 0)
    return (
      <Card data-testid={testId}>
        <Blank>{t("noRoles")}</Blank>
      </Card>
    );

  return (
    <Card flush className="overflow-hidden" data-testid={testId}>
      <div className="flex flex-wrap items-center gap-2 border-b border-ui-border p-3">
        <div className="min-w-0 flex-1 basis-52 md:max-w-sm">
          <SearchBox
            value={search}
            onChange={setSearch}
            label={t("searchPermissions")}
          />
        </div>
        {phone ? (
          <select
            aria-label={t("chooseRole")}
            className={cn(fieldClasses, "flex-1 basis-40")}
            value={shown[0]?.key ?? ""}
            onChange={(event) => setPicked([event.target.value])}
          >
            {roles.map((role) => (
              <option key={role.key} value={role.key}>
                {words.role(role.key, role.name)}
              </option>
            ))}
          </select>
        ) : (
          <Dropdown>
            <DropdownTrigger asChild>
              <button type="button" className={buttonClasses("line", "sm")}>
                <Icon name="users" />
                {t("rolesShown", { shown: shown.length, total: roles.length })}
                <Icon name="chevronDown" size={14} />
              </button>
            </DropdownTrigger>
            <DropdownContent
              align="end"
              className="max-h-[60vh] overflow-y-auto"
            >
              <DropdownItem
                onSelect={(event) => {
                  event.preventDefault();
                  setPicked(
                    shown.length === roles.length
                      ? null
                      : roles.map((role) => role.key),
                  );
                }}
              >
                {shown.length === roles.length ? t("showFewer") : t("showAll")}
              </DropdownItem>
              {roles.map((role) => {
                const on = chosen.includes(role.key);
                return (
                  <DropdownItem
                    key={role.key}
                    role="menuitemcheckbox"
                    aria-checked={on}
                    disabled={on && shown.length === 1}
                    className="gap-2"
                    onSelect={(event) => {
                      event.preventDefault();
                      setPicked(
                        on
                          ? chosen.filter((key) => key !== role.key)
                          : [...chosen, role.key],
                      );
                    }}
                  >
                    <Icon
                      name="check"
                      className={on ? "text-ui-accent" : "invisible"}
                    />
                    <span>{words.role(role.key, role.name)}</span>
                  </DropdownItem>
                );
              })}
            </DropdownContent>
          </Dropdown>
        )}
      </div>
      <p role="status" className="sr-only">
        {narrowed ? t("areaResults", { count: rows.length }) : ""}
      </p>
      {rows.length === 0 ? (
        <Blank>{t("noMatch")}</Blank>
      ) : (
        <div
          role="region"
          aria-label={t("tabs.roles")}
          tabIndex={0}
          className="overflow-x-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ui-accent"
        >
          <table
            className="w-full border-collapse text-start"
            style={phone ? undefined : { minWidth: 240 + shown.length * 165 }}
          >
            <thead>
              <tr className="bg-ui-highlight text-xs text-ui-muted">
                <th
                  scope="col"
                  className="sticky start-0 z-[1] bg-ui-highlight px-3 py-2.5 text-start font-medium"
                >
                  {t("area")}
                </th>
                {shown.map((role) => (
                  <th
                    key={role.key}
                    scope="col"
                    className="px-3 py-2.5 text-start font-medium"
                  >
                    {words.role(role.key, role.name)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map(({ area, matches }) => {
                const expanded =
                  open.includes(area.key) ||
                  (narrowed && matches.length < area.permissions.length);
                return (
                  <React.Fragment key={area.key}>
                    <tr className="border-t border-ui-border">
                      <th
                        scope="row"
                        className="sticky start-0 z-[1] bg-ui-surface p-0 text-start font-medium"
                      >
                        <button
                          type="button"
                          aria-expanded={expanded}
                          onClick={() =>
                            setOpen(
                              open.includes(area.key)
                                ? open.filter((key) => key !== area.key)
                                : [...open, area.key],
                            )
                          }
                          className="flex min-h-[48px] w-full items-center gap-2 px-3 text-start hover:bg-ui-highlight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ui-accent"
                        >
                          <Icon
                            name="chevronDown"
                            className={cn(
                              "shrink-0 text-ui-subtle transition-transform",
                              expanded && "rotate-180",
                            )}
                          />
                          {words.area(area.key)}
                        </button>
                      </th>
                      {shown.map((role) => (
                        <td key={role.key} className="px-3 py-1.5">
                          {levelCell(role, area)}
                        </td>
                      ))}
                    </tr>
                    {expanded
                      ? matches.map((permission) => (
                          <tr
                            key={permission}
                            className="border-t border-ui-border/50 text-[13px]"
                          >
                            <th
                              scope="row"
                              className="sticky start-0 z-[1] bg-ui-surface py-1.5 pe-3 ps-9 text-start font-normal text-ui-muted"
                            >
                              {words.permission(permission)}
                            </th>
                            {shown.map((role) => (
                              <td key={role.key} className="px-3 py-0.5">
                                {permissionCell(role, permission)}
                              </td>
                            ))}
                          </tr>
                        ))
                      : null}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

function LevelText({
  level,
  children,
}: {
  level: Level;
  children: React.ReactNode;
}) {
  return (
    <span
      className={cn(
        "inline-flex min-h-[28px] items-center rounded-full text-[13px]",
        LEVEL_CLASSES[level],
        level === "none" || level === "view" ? "" : "px-2.5 font-medium",
      )}
    >
      {children}
    </span>
  );
}
