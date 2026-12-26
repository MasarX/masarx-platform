"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import {
  ActionButton,
  ActionLink,
  Blank,
  Card,
  Field,
  fieldClasses,
  Notice,
  PageHead,
  Screen,
} from "../../_kit";
import { usePortal } from "../../_kit/client";
import { TypedTimeNote } from "../../_kit/typed-time-note";
import {
  AudienceFields,
  Choices,
  SchemaFields,
  useAllowedVisibility,
  type Audience,
} from "./fields";
import { accepted, isPast, isUuid, str, toInstant, type Rec } from "./records";
import { readDetails, schemaFields, startValues } from "./schema";
import { useCatalog, useWords } from "./words";

const TEST_ID = "portal-marketplace-request-create";

export function RequestForm({
  partner,
  kind: firstKind,
}: {
  partner?: string;
  kind?: string;
}) {
  const t = useTranslations("portal.marketplace");
  const { basePath, can, href, timeZone } = usePortal();
  const words = useWords();
  const router = useRouter();
  const queries = useQueryClient();
  const catalog = useCatalog();
  const form = React.useRef<HTMLFormElement>(null);
  const [kindKey, setKindKey] = React.useState(firstKind ?? "");
  const [title, setTitle] = React.useState("");
  const [summary, setSummary] = React.useState("");
  const [closes, setCloses] = React.useState("");
  const [typed, setTyped] = React.useState<Rec>({});
  const [audience, setAudience] = React.useState<Audience>({
    visibility: "private_pool",
    partners: partner && isUuid(partner) ? [partner] : [],
  });
  const [tried, setTried] = React.useState<"post" | "draft" | null>(null);

  const kind =
    catalog.kinds.find((entry) => entry.key === kindKey) ?? catalog.kinds[0];
  const allowed = useAllowedVisibility(kind?.key ?? "");
  const fields = React.useMemo(
    () => schemaFields(kind?.schema),
    [kind?.schema],
  );
  const values = { ...startValues(fields), ...typed };
  const { details, errors } = readDetails(fields, values, timeZone);
  const closesAt = closes ? toInstant(closes, timeZone) : null;
  const problems = {
    title: title.trim() ? undefined : t("fieldErrors.required"),
    closes:
      closes && (!closesAt || isPast(closesAt))
        ? t("fieldErrors.past")
        : undefined,
    partners:
      tried === "post" &&
      audience.visibility === "private_pool" &&
      !audience.partners.length
        ? t("audience.required")
        : undefined,
  };

  const save = useMutation({
    mutationFn: async (mode: "post" | "draft") => {
      const ui = createUiClient();
      const created = accepted(
        await ui.marketplaceCreateRequest({
          requestKindKey: kind!.key,
          title: title.trim(),
          summary: summary.trim() || null,
          requestDetails: details,
          items: [],
          privatePool:
            audience.visibility === "private_pool" ? audience.partners : [],
          expiresAt: closesAt,
          metadata: {
            source: "portal.marketplace.request_create",
            app_base_path: basePath,
          },
        }),
      );
      const id = str(created.id);
      if (mode === "draft" || !id) return { id, postError: null };
      try {
        // An organization can be set to post new requests at once; then only who sees it is left to set.
        if (str(created.status) === "draft")
          accepted(
            await ui.marketplacePublishRequest({
              requestId: id,
              releaseState: audience.visibility,
            }),
          );
        else if (audience.visibility !== "private_pool")
          accepted(
            await ui.marketplaceRequestRelease({
              requestId: id,
              releaseState: audience.visibility,
              metadata: { source: "portal.marketplace.request_create" },
            }),
          );
        return { id, postError: null };
      } catch (error) {
        // The request is saved, so sending the form again would make a second one.
        return { id, postError: words.error(error, t("create.notPosted")) };
      }
    },
    onSuccess: ({ id, postError }) => {
      void queries.invalidateQueries({
        queryKey: ["portal-list", "marketplace_requests"],
      });
      if (!postError)
        router.push(
          href(id ? `/marketplace/requests/${id}` : "/marketplace/requests"),
        );
    },
  });

  const submit = (mode: "post" | "draft") => {
    if (save.isPending || save.isSuccess) return;
    setTried(mode);
    const blocked =
      !title.trim() ||
      Boolean(problems.closes) ||
      Object.keys(errors).length > 0 ||
      (mode === "post" &&
        audience.visibility === "private_pool" &&
        !audience.partners.length);
    if (blocked) {
      window.setTimeout(
        () =>
          form.current
            ?.querySelector<HTMLElement>(
              '[aria-invalid="true"], fieldset[aria-describedby] input',
            )
            ?.focus(),
        0,
      );
      return;
    }
    save.mutate(mode);
  };

  const head = (
    <PageHead
      title={t("create.title")}
      back={{ href: href("/marketplace/requests"), label: t("requests.title") }}
    />
  );
  if (!can("marketplace_requests.write")) {
    return (
      <Screen narrow>
        {head}
        <Card>
          <Blank>{t("notAllowed")}</Blank>
        </Card>
      </Screen>
    );
  }
  if (catalog.isPending) {
    return (
      <Screen narrow>
        {head}
        <Card>
          <p
            role="status"
            aria-busy
            className="py-10 text-center text-ui-muted"
          >
            {t("loading")}
          </p>
        </Card>
      </Screen>
    );
  }
  if (catalog.isError) {
    return (
      <Screen narrow>
        {head}
        <Card>
          <Blank
            action={
              <ActionButton
                icon="refresh"
                onClick={() => void catalog.refetch()}
              >
                {t("retry")}
              </ActionButton>
            }
          >
            <p role="alert">
              {words.error(catalog.error, t("create.loadFailed"))}
            </p>
          </Blank>
        </Card>
      </Screen>
    );
  }
  if (!kind) {
    return (
      <Screen narrow>
        {head}
        <Card data-testid={`${TEST_ID}-empty`}>
          <Blank>{t("create.noKinds")}</Blank>
        </Card>
      </Screen>
    );
  }

  const locked = save.isPending || save.isSuccess;
  const id = (name: string) => `${TEST_ID}-${name}`;
  return (
    <Screen narrow data-testid={`${TEST_ID}-ready`}>
      {head}
      <form
        ref={form}
        noValidate
        data-testid={`${TEST_ID}-form`}
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          submit("post");
        }}
      >
        <Card className="flex flex-col gap-4">
          <Choices
            name="request_kind_key"
            label={t("create.kind")}
            value={kind.key}
            onChange={setKindKey}
            disabled={locked}
            className="grid-cols-[repeat(auto-fit,minmax(min(100%,150px),1fr))]"
            options={catalog.kinds.map((entry) => ({
              value: entry.key,
              label: words.kind(entry.key, entry.label),
            }))}
          />
          <Field
            htmlFor={id("title")}
            label={t("create.name")}
            error={tried ? problems.title : undefined}
          >
            <input
              name="title"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              disabled={locked}
              required
              maxLength={200}
              className={fieldClasses}
              data-testid={id("title")}
            />
          </Field>
          <Field
            htmlFor={id("summary")}
            label={t("create.summary")}
            optional={t("optional")}
          >
            <input
              name="summary"
              value={summary}
              onChange={(event) => setSummary(event.target.value)}
              disabled={locked}
              className={fieldClasses}
              data-testid={id("summary")}
            />
          </Field>
          <SchemaFields
            idPrefix={id("payload")}
            fields={fields}
            values={values}
            errors={tried ? errors : {}}
            disabled={locked}
            words={words}
            onChange={(key, value) =>
              setTyped((current) => ({ ...current, [key]: value }))
            }
          />
          <Field
            htmlFor={id("closes")}
            label={t("create.closes")}
            optional={t("optional")}
            error={problems.closes}
            hint={
              catalog.closingHours && !closes
                ? t("create.closesHint", {
                    hours: words.hours(catalog.closingHours),
                  })
                : undefined
            }
            className="sm:max-w-[50%]"
          >
            <input
              type="datetime-local"
              value={closes}
              onChange={(event) => setCloses(event.target.value)}
              disabled={locked}
              className={fieldClasses}
            />
          </Field>
          <TypedTimeNote />
          <AudienceFields
            name="audience"
            value={audience}
            onChange={setAudience}
            allowed={allowed}
            disabled={locked}
            error={problems.partners}
          />
        </Card>
        <div aria-live="polite" className="empty:hidden">
          {save.isError ? (
            <Notice tone="danger" data-testid={`${TEST_ID}-error`}>
              {words.error(save.error, t("create.failed"))}
            </Notice>
          ) : null}
          {save.data?.postError ? (
            <Notice
              tone="warning"
              data-testid={`${TEST_ID}-not-posted`}
              actions={
                save.data.id ? (
                  <ActionLink
                    kind="main"
                    href={href(`/marketplace/requests/${save.data.id}`)}
                  >
                    {t("create.openDraft")}
                  </ActionLink>
                ) : null
              }
            >
              {t("create.savedNotPosted")} {save.data.postError}
            </Notice>
          ) : null}
        </div>
        {save.data?.postError ? null : (
          <div className="flex flex-wrap gap-2 max-md:[&>*]:flex-1">
            <ActionButton
              type="submit"
              kind="main"
              busy={locked && tried === "post"}
              disabled={locked}
              data-testid={`${TEST_ID}-submit`}
            >
              {t("create.post")}
            </ActionButton>
            <ActionButton
              onClick={() => submit("draft")}
              busy={locked && tried === "draft"}
              disabled={locked}
              data-testid={`${TEST_ID}-draft`}
            >
              {t("create.draft")}
            </ActionButton>
          </div>
        )}
      </form>
    </Screen>
  );
}
