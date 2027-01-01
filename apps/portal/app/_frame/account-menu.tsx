"use client";

import * as React from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import type { UiScopeOption } from "@masarx/api";
import { cn, CopyFieldButton, reportUiEvent } from "@masarx/ui/client";
import { Drawer, DrawerClose, DrawerContent, DrawerTitle, DrawerTrigger } from "../../../../packages/ui/src/drawer";
import { hasCapability } from "../../../../packages/ui/src/capabilities";
import { isTrustedUrl } from "../../../../packages/ui/src/url-guard";
import { clearFormDrafts } from "../../../../packages/ui/src/use-form-draft";
import { buttonClasses, fieldClasses, Icon } from "../_kit";
import { LanguageSwitch } from "./language-switch";

export type Account = {
  id: string | null;
  name: string | null;
  email: string | null;
  organization: string | null;
  scopeType: string | null;
  scopeId: string | null;
  scopeName: string | null;
  signOut: { href: string; requestId: string | null } | null;
  requestAccess: { href: string; requestId: string | null } | null;
  details: { key: string; value: string }[];
};

const withRequestId = (href: string, requestId: string | null) =>
  requestId ? `${href}${href.includes("?") ? "&" : "?"}request_id=${encodeURIComponent(requestId)}` : href;

const scopeKey = (type?: string | null, id?: string | null) => (type ? `${type}::${id ?? ""}` : "");

export function useScopeName() {
  const t = useTranslations("portal.frame.scope");
  return React.useCallback(
    (type: string | null, name: string | null) => {
      const kind = type === "global" ? "platform" : type;
      if (!kind || !t.has(kind)) return name ?? "";
      return t(kind, { name: name ?? "", hasName: name ? "yes" : "no" });
    },
    [t]
  );
}

export function AccountMenu({ showBilling, account, capabilities, scopes, onShortcuts }: { showBilling?: boolean; account: Account; capabilities: string[]; scopes: UiScopeOption[]; onShortcuts: () => void }) {
  const t = useTranslations("portal.frame.account");
  const title = useTranslations("portal.frame.titles");
  const scopeName = useScopeName();
  const can = (capability: string) => hasCapability(new Set(capabilities), capability);
  const [open, setOpen] = React.useState(false);
  const [scopeError, setScopeError] = React.useState(false);
  const { name, email, signOut, requestAccess } = account;
  const initial = (name || email || "").trim().charAt(0);
  const current = scopeKey(account.scopeType, account.scopeId);
  const options = scopes.filter((scope) => scope.scope_type);

  const report = (event: string, requestId: string | null) =>
    reportUiEvent({ type: `ui.context_strip.${event}`, timestamp: new Date().toISOString(), context: "PortalAccountMenu", requestId: requestId ?? undefined });

  const switchScope = (key: string) => {
    const href = options.find((scope) => scopeKey(scope.scope_type, scope.scope_id) === key)?.href?.trim();
    if (!href || !isTrustedUrl(href)) return setScopeError(true);
    window.location.assign(href);
  };

  const row = cn(buttonClasses("quiet"), "w-full justify-start px-3 no-underline");
  return (
    <Drawer open={open} onOpenChange={setOpen}>
      <DrawerTrigger asChild>
        <button
          type="button"
          className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent"
          aria-label={email ? t("open", { user: email }) : t("title")}
          data-testid="portal-app-shell-account-open"
        >
          <span aria-hidden="true" data-evidence-mask={initial ? "context-identity" : undefined} className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-ui-accent text-sm font-semibold uppercase text-ui-accent-ink">
            {initial || <Icon name="user" />}
          </span>
        </button>
      </DrawerTrigger>
      <DrawerContent side="end" className="flex max-w-[340px] flex-col gap-4 p-4 text-sm" aria-describedby={undefined} data-testid="portal-app-shell-account-menu">
        <div className="flex items-center gap-3">
          <DrawerTitle className="flex-1 text-lg font-semibold text-ui-ink">{t("title")}</DrawerTitle>
          <DrawerClose asChild>
            <button type="button" aria-label={t("close")} className={cn(buttonClasses("quiet"), "w-11 px-0")}>
              <Icon name="x" size={18} />
            </button>
          </DrawerClose>
        </div>

        <dl className="divide-y divide-ui-border rounded-2xl border border-ui-border bg-ui-surface px-4" data-evidence-mask="context-identity">
          {[
            { key: "name", value: name },
            { key: "signed-in", value: email ?? t("noEmail") },
            { key: "org", value: account.organization },
            { key: "scope", value: scopeName(account.scopeType, account.scopeName) },
          ].map(({ key, value }) =>
            value ? (
              <div key={key} className="py-2.5" data-testid={`ui-context-strip-${key}`} data-scope-type={key === "scope" ? account.scopeType : undefined}>
                <dt className="text-xs text-ui-subtle">{t(key)}</dt>
                <dd className="break-words font-medium text-ui-ink">
                  {key === "scope" ? value : <bdi>{value}</bdi>}
                </dd>
              </div>
            ) : null
          )}
        </dl>

        {options.some((scope) => scopeKey(scope.scope_type, scope.scope_id) !== current) ? (
          <div className="flex flex-col gap-1.5">
            <label htmlFor="portal-scope" className="font-medium text-ui-ink">
              {t("switch")}
            </label>
            <select id="portal-scope" className={fieldClasses} value={current} onChange={(event) => switchScope(event.target.value)} data-testid="ui-context-strip-scope-switcher-inline">
              {options.some((scope) => scopeKey(scope.scope_type, scope.scope_id) === current) ? null : <option value={current}>{t("choose")}</option>}
              {options.map((scope) => {
                const key = scopeKey(scope.scope_type, scope.scope_id);
                return (
                  <option key={key} value={key} disabled={!scope.href}>
                    {scopeName(scope.scope_type ?? null, scope.scope_label ?? null)}
                  </option>
                );
              })}
            </select>
            {scopeError ? (
              <p role="alert" className="text-[13px] text-ui-danger">
                {t("switchFailed")}
              </p>
            ) : null}
          </div>
        ) : null}

        <div className="flex flex-col">
          <Link href="/account" className={row} onClick={() => setOpen(false)}>
            <Icon name="user" />
            {t("mine")}
          </Link>
          {showBilling && (
            <Link href="/billing" className={row} onClick={() => setOpen(false)}>
              <Icon name="wallet" />
              {title("billing")}
            </Link>
          )}
          {can("client_team.manage") ? (
            <Link href="/account/team" className={row} onClick={() => setOpen(false)}>
              <Icon name="users" />
              {t("team")}
            </Link>
          ) : null}
          {can("client_updates.manage") ? (
            <Link href="/account/updates" className={row} onClick={() => setOpen(false)}>
              <Icon name="plug" />
              {t("updates")}
            </Link>
          ) : null}
          {can("client_api_keys.manage") ? (
            <Link href="/account/keys" className={row} onClick={() => setOpen(false)}>
              <Icon name="workflow" />
              {t("keys")}
            </Link>
          ) : null}
          <Link href="/access" className={row} onClick={() => setOpen(false)}>
            <Icon name="key" />
            {t("access")}
          </Link>
          {requestAccess && isTrustedUrl(requestAccess.href) ? (
            <a href={withRequestId(requestAccess.href, requestAccess.requestId)} className={row} data-testid="ui-context-strip-scope-request" onClick={() => report("scope_request.start", requestAccess.requestId)}>
              <Icon name="edit" />
              {t("requestAccess")}
            </a>
          ) : null}
          <Link href="/help" className={row} onClick={() => setOpen(false)}>
            <Icon name="message" />
            {t("support")}
          </Link>
          <LanguageSwitch className="w-full justify-start px-3" />
          <button
            type="button"
            className={cn(row, "max-lg:hidden")}
            onClick={() => {
              setOpen(false);
              onShortcuts();
            }}
          >
            <Icon name="keyboard" />
            {t("shortcuts")}
          </button>
          {signOut && isTrustedUrl(signOut.href) ? (
            <a
              href={withRequestId(signOut.href, signOut.requestId)}
              className={row}
              data-testid="ui-context-strip-sign-out"
              onClick={() => {
                clearFormDrafts();
                report("sign_out.start", signOut.requestId);
              }}
            >
              <Icon name="signOut" />
              {t("signOut")}
            </a>
          ) : null}
        </div>

        {account.details.length ? (
          <details className="rounded-2xl border border-ui-border" data-testid="ui-context-strip-details">
            <summary data-testid="ui-context-strip-details-trigger" className="flex min-h-[44px] cursor-pointer items-center px-4 text-ui-muted">{t("technical")}</summary>
            <dl className="divide-y divide-ui-border/60 border-t border-ui-border px-4">
              {account.details.map(({ key, value }) => (
                <div key={key} className="flex items-center gap-2 py-2">
                  <div className="min-w-0 flex-1">
                    <dt className="text-xs text-ui-subtle">{t(`details.${key}`)}</dt>
                    <dd className="break-all font-mono text-xs" data-testid={`ui-context-strip-detail-${key}`}>
                      <bdi>{value}</bdi>
                    </dd>
                  </div>
                  <CopyFieldButton value={value} label={t(`details.${key}`)} className="max-md:h-11 max-md:w-11" />
                </div>
              ))}
            </dl>
          </details>
        ) : null}
      </DrawerContent>
    </Drawer>
  );
}
