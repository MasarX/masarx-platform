"use client";

import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import {
  ActionButton,
  Card,
  Chip,
  Facts,
  Field,
  fieldClasses,
  Notice,
  Screen,
  type Tone,
} from "../../_kit";
import { useFormat, usePortal, Workbench } from "../../_kit/client";
import { useAccessWords } from "../../access/_parts/use-access-words";
import { AccountDenied, AccountHead, TEAM } from "./account-head";
import { sendInvitation } from "./invite";
import { useRefusal } from "./refusal";

type Member = {
  user_id: string;
  email: string;
  full_name: string;
  role: string;
  sender_id: string | null;
  sender_name: string | null;
  status: string;
  last_login_at: string | null;
  created_at: string;
  is_self: boolean;
};
type Sender = { id: string; name: string };

const KEY = ["portal-client-team"];
const ROLES = ["client_admin", "sender_user"];
const TONES: Record<string, Tone> = { active: "success", invited: "info" };

/** The people of one client: invite, change the role and turn access off. */
export function Team() {
  const { can } = usePortal();
  return can(TEAM) ? <TeamList /> : <AccountDenied current="team" />;
}

function TeamList() {
  const t = useTranslations("portal.account.team");
  const words = useAccessWords();
  const format = useFormat();
  const [inviting, setInviting] = React.useState(false);
  const [sent, setSent] = React.useState<string | null>(null);
  const team = useQuery({
    queryKey: KEY,
    queryFn: () =>
      createUiClient().rpc<{ members: Member[]; senders: Sender[] }>(
        "client_team_list_v1",
      ),
  });
  const senders = team.data?.senders ?? [];
  const status = (member: Member) => ({
    label: t.has(`status.${member.status}`)
      ? t(`status.${member.status}`)
      : member.status.replace(/_/g, " "),
    tone: TONES[member.status] ?? ("neutral" as Tone),
  });

  return (
    <Screen data-testid="portal-team-ready">
      <AccountHead
        current="team"
        actions={
          inviting ? null : (
            <ActionButton
              kind="main"
              icon="plus"
              disabled={!team.data}
              data-testid="portal-team-invite"
              onClick={() => {
                setSent(null);
                setInviting(true);
              }}
            >
              {t("invite")}
            </ActionButton>
          )
        }
      />
      {sent ? (
        <Notice tone="success" icon="check" role="status">
          {t("sent", { email: sent })}
        </Notice>
      ) : null}
      {inviting ? (
        <InviteForm
          senders={senders}
          onClose={(email) => {
            setInviting(false);
            setSent(email);
          }}
        />
      ) : null}
      <Workbench<Member>
        id="client-team"
        label={t("people")}
        source={{
          rows: team.data?.members ?? [],
          loading: team.isPending,
          error: team.error,
          onRetry: () => void team.refetch(),
        }}
        rowId={(member) => member.user_id}
        title={(member) => member.full_name || member.email}
        status={status}
        sub={(member) => <bdi>{member.email}</bdi>}
        subEnd={(member) => words.role(member.role)}
        views={[
          { key: "all", label: t("views.all") },
          {
            key: "active",
            label: t("status.active"),
            match: (member) => member.status === "active",
          },
          {
            key: "invited",
            label: t("status.invited"),
            match: (member) => member.status === "invited",
          },
          {
            key: "suspended",
            label: t("status.suspended"),
            match: (member) => member.status === "suspended",
          },
        ]}
        columns={[
          { key: "full_name", label: t("name"), sortable: true },
          { key: "email", label: t("email"), sortable: true },
          {
            key: "role",
            label: t("role"),
            sortable: true,
            value: (member) => words.role(member.role),
          },
          { key: "sender_name", label: t("sender"), sortable: true },
          {
            key: "status",
            label: t("state"),
            value: (member) => status(member).label,
            cell: (member) => (
              <Chip tone={status(member).tone}>{status(member).label}</Chip>
            ),
          },
          {
            key: "last_login_at",
            label: t("lastSeen"),
            sortable: true,
            value: (member) => format.dateTime(member.last_login_at),
            order: (member) => member.last_login_at ?? "",
          },
        ]}
        groups={["role", "status"]}
        panel={(member) => (
          <MemberPanel
            key={`${member.user_id}-${member.role}-${member.sender_id}-${member.status}`}
            member={member}
            senders={senders}
          />
        )}
        empty={t("empty")}
        testId="portal-team-table"
      />
    </Screen>
  );
}

function RoleFields({
  prefix,
  role,
  sender,
  senders,
  missing,
  onRole,
  onSender,
}: {
  prefix: string;
  role: string;
  sender: string;
  senders: Sender[];
  missing: boolean;
  onRole: (role: string) => void;
  onSender: (sender: string) => void;
}) {
  const t = useTranslations("portal.account.team");
  const words = useAccessWords();
  return (
    <>
      <Field
        htmlFor={`${prefix}-role`}
        label={t("role")}
        hint={t(role === "sender_user" ? "senderHint" : "adminHint")}
      >
        <select
          className={fieldClasses}
          value={role}
          onChange={(event) => onRole(event.target.value)}
        >
          {ROLES.map((key) => (
            <option key={key} value={key}>
              {words.role(key)}
            </option>
          ))}
        </select>
      </Field>
      {role === "sender_user" ? (
        <Field
          htmlFor={`${prefix}-sender`}
          label={t("sender")}
          error={missing ? t("chooseSender") : undefined}
          hint={senders.length ? undefined : t("noSenders")}
        >
          <select
            className={fieldClasses}
            value={sender}
            onChange={(event) => onSender(event.target.value)}
          >
            <option value="">{t("chooseSender")}</option>
            {senders.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.name}
              </option>
            ))}
          </select>
        </Field>
      ) : null}
    </>
  );
}

function InviteForm({
  senders,
  onClose,
}: {
  senders: Sender[];
  onClose: (email: string | null) => void;
}) {
  const t = useTranslations("portal.account.team");
  const refusal = useRefusal();
  const queries = useQueryClient();
  const { basePath, scopeId } = usePortal();
  const [email, setEmail] = React.useState("");
  const [name, setName] = React.useState("");
  const [role, setRole] = React.useState("sender_user");
  const [sender, setSender] = React.useState(
    senders.length === 1 ? senders[0]!.id : "",
  );
  const [checked, setChecked] = React.useState(false);
  const [sending, setSending] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const badEmail = !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
  const noSender = role === "sender_user" && !sender;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setChecked(true);
    if (sending || badEmail || !name.trim() || noSender || !scopeId) return;
    setSending(true);
    setError(null);
    try {
      await sendInvitation(
        {
          email: email.trim().toLowerCase(),
          full_name: name.trim(),
          role,
          client_id: scopeId,
          sender_id: sender || null,
        },
        basePath,
      );
      await queries.invalidateQueries({ queryKey: KEY });
      onClose(email.trim());
    } catch (cause) {
      setError(refusal(cause, t("inviteFailed")));
      setSending(false);
    }
  };

  return (
    <Card title={t("invite")}>
      <form
        className="grid gap-4 sm:grid-cols-2"
        onSubmit={submit}
        noValidate
        data-testid="portal-team-invite-form"
      >
        <Field
          htmlFor="invite-name"
          label={t("name")}
          error={checked && !name.trim() ? t("enterName") : undefined}
        >
          <input
            className={fieldClasses}
            dir="auto"
            autoComplete="off"
            maxLength={200}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <Field
          htmlFor="invite-email"
          label={t("email")}
          error={checked && badEmail ? t("enterEmail") : undefined}
        >
          <input
            type="email"
            className={fieldClasses}
            dir="ltr"
            autoComplete="off"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        </Field>
        <RoleFields
          prefix="invite"
          role={role}
          sender={sender}
          senders={senders}
          missing={checked && noSender}
          onRole={setRole}
          onSender={setSender}
        />
        {error ? (
          <Notice tone="danger" role="alert" className="sm:col-span-2">
            {error}
          </Notice>
        ) : null}
        <div className="flex flex-wrap justify-end gap-2 sm:col-span-2">
          <ActionButton
            type="button"
            disabled={sending}
            onClick={() => onClose(null)}
          >
            {t("cancel")}
          </ActionButton>
          <ActionButton type="submit" kind="main" icon="send" busy={sending}>
            {t("send")}
          </ActionButton>
        </div>
      </form>
    </Card>
  );
}

function MemberPanel({
  member,
  senders,
}: {
  member: Member;
  senders: Sender[];
}) {
  const t = useTranslations("portal.account.team");
  const refusal = useRefusal();
  const words = useAccessWords();
  const format = useFormat();
  const queries = useQueryClient();
  const { basePath, scopeId } = usePortal();
  const [role, setRole] = React.useState(member.role);
  const [sender, setSender] = React.useState(member.sender_id ?? "");
  const [checked, setChecked] = React.useState(false);
  const [confirming, setConfirming] = React.useState(false);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [resent, setResent] = React.useState(false);
  const suspended = member.status === "suspended";
  const roleChanged =
    role !== member.role ||
    (role === "sender_user" && sender !== (member.sender_id ?? ""));

  const run = async (action: string, work: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(action);
    setError(null);
    setResent(false);
    try {
      await work();
      setResent(action === "resend");
      await queries.invalidateQueries({ queryKey: KEY });
    } catch (cause) {
      setError(refusal(cause, t("actionFailed")));
    } finally {
      setBusy(null);
    }
  };
  const setActive = (active: boolean) =>
    run("active", () =>
      createUiClient().rpc("client_team_set_active_v1", {
        p_args: { target_user_id: member.user_id, active },
      }),
    );

  return (
    <div className="flex flex-col gap-4" data-testid="portal-team-member">
      <Facts
        items={[
          { label: t("email"), value: member.email },
          { label: t("role"), value: words.role(member.role) },
          { label: t("sender"), value: member.sender_name },
          { label: t("added"), value: format.date(member.created_at) },
          {
            label: t("lastSeen"),
            value: format.dateTime(member.last_login_at) || t("never"),
          },
        ].filter((fact) => fact.value)}
      />
      {error ? (
        <Notice tone="danger" role="alert">
          {error}
        </Notice>
      ) : null}
      {resent ? (
        <Notice tone="success" icon="check" role="status">
          {t("sent", { email: member.email })}
        </Notice>
      ) : null}
      {member.is_self ? (
        <p className="text-ui-muted">{t("self")}</p>
      ) : (
        <>
          {suspended ? null : (
            <form
              className="flex flex-col gap-3"
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                setChecked(true);
                if (!roleChanged || (role === "sender_user" && !sender)) return;
                void run("role", () =>
                  createUiClient().rpc("client_team_change_role_v1", {
                    p_args: {
                      target_user_id: member.user_id,
                      role,
                      ...(role === "sender_user" ? { sender_id: sender } : {}),
                    },
                  }),
                );
              }}
            >
              <RoleFields
                prefix="member"
                role={role}
                sender={sender}
                senders={senders}
                missing={checked && role === "sender_user" && !sender}
                onRole={setRole}
                onSender={setSender}
              />
              {roleChanged ? (
                <ActionButton type="submit" busy={busy === "role"}>
                  {t("saveRole")}
                </ActionButton>
              ) : null}
            </form>
          )}
          <div className="flex flex-wrap gap-2 border-t border-ui-border pt-4">
            {member.status === "invited" && scopeId ? (
              <ActionButton
                icon="send"
                busy={busy === "resend"}
                onClick={() =>
                  void run("resend", () =>
                    sendInvitation(
                      { ...member, client_id: scopeId },
                      basePath,
                      true,
                    ),
                  )
                }
              >
                {t("resend")}
              </ActionButton>
            ) : null}
            {suspended ? (
              <ActionButton
                busy={busy === "active"}
                onClick={() => void setActive(true)}
              >
                {t("turnOn")}
              </ActionButton>
            ) : confirming ? (
              <>
                <p className="basis-full">
                  {t("confirmOff", { name: member.full_name || member.email })}
                </p>
                <ActionButton
                  kind="danger"
                  busy={busy === "active"}
                  onClick={() => void setActive(false)}
                >
                  {t("turnOff")}
                </ActionButton>
                <ActionButton onClick={() => setConfirming(false)}>
                  {t("cancel")}
                </ActionButton>
              </>
            ) : (
              <ActionButton onClick={() => setConfirming(true)}>
                {t("turnOff")}
              </ActionButton>
            )}
          </div>
        </>
      )}
    </div>
  );
}
