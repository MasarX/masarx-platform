"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import { useUnsavedChangesGuard } from "../../../../../packages/ui/src/use-unsaved-changes";
import {
  ActionButton,
  Card,
  Field,
  fieldClasses,
  Screen,
  Split,
} from "../../_kit";
import { NOT_SENT } from "../../settings/_parts/request";
import { SendCard, SentCard } from "../../settings/_parts/send-card";
import { AccessHead } from "./access-head";
import { normalizePolicy, policyChanges } from "./access-model";
import type { PolicyInfo } from "./policy-view";
import { RoleTable } from "./role-table";
import { submitPolicyChange } from "./submit-policy";
import { useAccessWords } from "./use-access-words";

const PolicyEditor = React.lazy(() =>
  import("../../../../../packages/ui/src/access-policy-editor").then(
    (module) => ({ default: module.AccessPolicyEditor }),
  ),
);
const PREFIX = "portal-access-policy-request";

export function PolicyRequest({
  policy,
  info,
  scopeType,
  scopeId,
  lockScope,
}: {
  policy: unknown;
  info: PolicyInfo;
  scopeType: string | null;
  scopeId: string | null;
  lockScope: boolean;
}) {
  const t = useTranslations("portal.settings.access");
  const words = useAccessWords();
  const [result, send, busy] = React.useActionState(
    submitPolicyChange,
    NOT_SENT,
  );
  const [draft, setDraft] = React.useState<unknown>(policy);
  const [code, setCode] = React.useState<string | null>(null);
  const [scope, setScope] = React.useState({
    type: scopeType ?? "",
    id: scopeId ?? "",
  });
  const [reason, setReason] = React.useState("");
  const [start, setStart] = React.useState("");
  const [more, setMore] = React.useState(false);
  const badCode = code !== null && !parses(code);
  const diff = React.useMemo(
    () => policyChanges(policy, draft),
    [policy, draft],
  );
  const scopeChanged =
    scope.type !== (scopeType ?? "") || scope.id !== (scopeId ?? "");
  const count = (diff?.count ?? 0) + (scopeChanged ? 1 : 0);
  const sent = result.status === "success";

  useUnsavedChangesGuard({
    enabled: true,
    isSubmitting: busy,
    hasChanges: !sent && (count > 0 || badCode),
    warningMessage: t("leave"),
  });

  const change = (next: unknown) => {
    setDraft(next);
    setCode((current) =>
      current === null ? null : JSON.stringify(next, null, 2),
    );
  };
  const editCode = (value: string) => {
    setCode(value);
    if (parses(value)) setDraft(JSON.parse(value));
  };
  const names = new Map(
    [...normalizePolicy(policy).roles, ...normalizePolicy(draft).roles].map(
      (role) => [role.key, words.role(role.key, role.label)],
    ),
  );
  const role = (key: string) => names.get(key) ?? key;
  const list = (permissions: string[]) =>
    permissions.includes("*")
      ? t("levels.everything")
      : permissions.map(words.permission).join(t("comma"));
  const changes = diff
    ? [
        ...diff.role.updated.flatMap((entry) => [
          ...(entry.added.length
            ? [
                t("changes.gains", {
                  role: role(entry.key),
                  list: list(entry.added),
                }),
              ]
            : []),
          ...(entry.removed.length
            ? [
                t("changes.loses", {
                  role: role(entry.key),
                  list: list(entry.removed),
                }),
              ]
            : []),
        ]),
        ...diff.role.added.map((key) =>
          t("changes.roleAdded", { role: role(key) }),
        ),
        ...diff.role.removed.map((key) =>
          t("changes.roleRemoved", { role: role(key) }),
        ),
        ...diff.capability.added.map((key) =>
          t("changes.permissionAdded", { name: words.permission(key) }),
        ),
        ...diff.capability.removed.map((key) =>
          t("changes.permissionRemoved", { name: words.permission(key) }),
        ),
        ...diff.assignments.userTypeChanged.map((key) =>
          t("changes.typeChanged", { type: words.role(key) }),
        ),
        ...(diff.assignments.userIdChanged.length
          ? [
              t("changes.peopleChanged", {
                count: diff.assignments.userIdChanged.length,
              }),
            ]
          : []),
        ...diff.denies.added.map((entry) =>
          t("changes.exceptionAdded", {
            name: words.permission(entry.split("|")[0]!),
          }),
        ),
        ...diff.denies.removed.map((entry) =>
          t("changes.exceptionRemoved", {
            name: words.permission(entry.split("|")[0]!),
          }),
        ),
        ...(scopeChanged
          ? [t("changes.scope", { scope: words.scope(scope.type) })]
          : []),
      ]
    : [];

  if (sent) {
    return (
      <Screen data-testid={`${PREFIX}-ready`}>
        <AccessHead current="request" />
        <SentCard
          result={result}
          prefix={PREFIX}
          again="/access-policy/request"
        />
      </Screen>
    );
  }

  return (
    <Screen data-testid={`${PREFIX}-ready`}>
      <AccessHead
        current="request"
        sub={
          lockScope ? (
            <span data-testid={`${PREFIX}-summary-scope`}>
              {t("appliesTo", {
                scope: words.scope(info.scopeType, info.scopeLabel),
              })}
            </span>
          ) : null
        }
      />
      <form
        action={send}
        data-testid={`${PREFIX}-form`}
        className="flex flex-col gap-4"
      >
        <input
          type="hidden"
          name="policy_json"
          value={code ?? JSON.stringify(draft)}
        />
        {lockScope ? (
          <>
            <input type="hidden" name="scope_type" value={scopeType ?? ""} />
            <input type="hidden" name="scope_id" value={scopeId ?? ""} />
          </>
        ) : (
          <Card>
            <div className="grid gap-4 md:grid-cols-2">
              <Field label={t("scope.type")} htmlFor={`${PREFIX}-scope-type`}>
                <select
                  name="scope_type"
                  value={scope.type}
                  onChange={(event) =>
                    setScope({ ...scope, type: event.target.value })
                  }
                  className={fieldClasses}
                  data-testid={`${PREFIX}-scope-type`}
                >
                  {[
                    ...new Set([
                      scopeType ?? "global",
                      "global",
                      "tenant",
                      "client",
                      "sender",
                    ]),
                  ].map((type) => (
                    <option key={type} value={type}>
                      {words.scope(type)}
                    </option>
                  ))}
                </select>
              </Field>
              <Field
                label={t("scope.id")}
                hint={t("scope.idHint")}
                htmlFor={`${PREFIX}-scope-id`}
              >
                <input
                  name="scope_id"
                  value={scope.id}
                  dir="ltr"
                  onChange={(event) =>
                    setScope({ ...scope, id: event.target.value.trim() })
                  }
                  className={fieldClasses}
                  data-testid={`${PREFIX}-scope-id`}
                />
              </Field>
            </div>
          </Card>
        )}
        <RoleTable
          policy={draft}
          before={policy}
          onChange={busy ? undefined : change}
          testId={`${PREFIX}-roles`}
        />
        <Split
          main={
            <>
              <Card
                title={t("more.title")}
                actions={
                  <ActionButton
                    size="sm"
                    aria-expanded={more}
                    onClick={() => setMore(!more)}
                    data-testid={`${PREFIX}-more`}
                  >
                    {more ? t("more.hide") : t("more.show")}
                  </ActionButton>
                }
              >
                {more ? (
                  <React.Suspense
                    fallback={
                      <p role="status" className="text-ui-muted">
                        {t("loading")}
                      </p>
                    }
                  >
                    <PolicyEditor
                      policy={draft}
                      onChange={change}
                      testIdPrefix={`${PREFIX}-policy`}
                    />
                  </React.Suspense>
                ) : (
                  <p className="text-ui-muted">{t("more.hint")}</p>
                )}
              </Card>
            </>
          }
          side={
            <SendCard
              changes={changes}
              count={changes.length || count}
              blocked={badCode ? t("code.bad") : null}
              busy={busy}
              result={result}
              prefix={PREFIX}
              reasonTestId={`${PREFIX}-change-reason`}
              startTestId={`${PREFIX}-effective-from`}
              submitTestId={`${PREFIX}-submit`}
              reason={reason}
              onReason={setReason}
              start={start}
              onStart={setStart}
            >
              <ActionButton
                kind="quiet"
                size="sm"
                className="self-start"
                aria-expanded={code !== null}
                onClick={() =>
                  setCode(
                    code === null
                      ? JSON.stringify(draft, null, 2)
                      : badCode
                        ? code
                        : null,
                  )
                }
                data-testid={`${PREFIX}-policy-toggle`}
              >
                {code === null ? t("code.show") : t("code.hide")}
              </ActionButton>
              {code !== null ? (
                <Field label={t("code.label")} htmlFor={`${PREFIX}-code`}>
                  <textarea
                    value={code}
                    dir="ltr"
                    rows={14}
                    spellCheck={false}
                    onChange={(event) => editCode(event.target.value)}
                    className={`${fieldClasses} py-2 font-mono text-xs`}
                    data-testid={`${PREFIX}-policy-raw`}
                  />
                </Field>
              ) : null}
              {badCode ? (
                <p
                  role="alert"
                  className="text-[13px] text-ui-danger"
                  data-testid={`${PREFIX}-policy-error`}
                >
                  {t("code.bad")}
                </p>
              ) : null}
            </SendCard>
          }
        />
      </form>
    </Screen>
  );
}

function parses(value: string) {
  try {
    const parsed: unknown = JSON.parse(value);
    return (
      Boolean(parsed) && typeof parsed === "object" && !Array.isArray(parsed)
    );
  } catch {
    return false;
  }
}
