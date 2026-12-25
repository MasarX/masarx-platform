"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import { createUiClient, type UiShipmentCreateOptions } from "@masarx/api";
import { cn, formatUiError } from "@masarx/ui/client";
import {
  resolveUiRpcTimeoutMs,
  withTimeout,
} from "../../../../../../../packages/ui/src/promise-timeout";
import { useUnsavedChangesGuard } from "../../../../../../../packages/ui/src/use-unsaved-changes";
import {
  ActionButton,
  ActionLink,
  Blank,
  buttonClasses,
  Card,
  Facts,
  Field,
  fieldClasses,
  Icon,
  Notice,
  PageHead,
  Screen,
} from "../../../../_kit";
import { useFormat, usePortal } from "../../../../_kit/client";
import {
  buildRequest,
  EMPTY_DRAFT,
  FIELD_ORDER,
  MORE_FIELDS,
  readAmount,
  readFailure,
  readOutcome,
  toLatinDigits,
  validate,
  type Draft,
  type FieldErrors,
  type FieldKey,
} from "./draft";
import { OwnerPicker } from "./owner-picker";

const TEST_ID = "portal-shipment-manual-create";
/** Up to this many services show as cards; more become a list. */
const MAX_SERVICE_CARDS = 4;

type TextKey = Exclude<
  { [K in keyof Draft]: Draft[K] extends string ? K : never }[keyof Draft],
  undefined
>;
type Problem =
  | { kind: "refused"; text: string }
  | { kind: "exists"; id: string; trackingNumber: string }
  | { kind: "unconfirmed" };
type Done = {
  id: string;
  trackingNumber: string;
  existing: boolean;
  draft: Draft;
};

const domId = (key: string) => `create-${key}`;

export function ShipmentCreate({ back }: { back: string }) {
  const t = useTranslations("portal.create");
  const { can } = usePortal();
  if (can("shipments.create") || can("shipments.write"))
    return <CreateForm back={back} />;
  return (
    <Screen narrow data-testid={`${TEST_ID}-ready`}>
      <PageHead title={t("title")} back={{ href: back, label: t("back") }} />
      <Card>
        <div data-testid={`${TEST_ID}-permissions`}>
          <Blank action={<ActionLink href={back}>{t("back")}</ActionLink>}>
            {t("denied")}
          </Blank>
        </div>
      </Card>
    </Screen>
  );
}

function CreateForm({ back }: { back: string }) {
  const t = useTranslations("portal.create");
  const format = useFormat();
  const { can, href, scopeType } = usePortal();
  const staff = can("shipments.write");
  const ownSender = scopeType === "sender";
  const needsOwner = staff && !ownSender && scopeType !== "client";

  const [draft, setDraft] = React.useState<Draft>(EMPTY_DRAFT);
  /** What the page filled in by itself, so that alone does not count as unsaved work. */
  const [start, setStart] = React.useState<Draft>(EMPTY_DRAFT);
  const [options, setOptions] = React.useState<UiShipmentCreateOptions | null>(
    null,
  );
  const [optionsFailed, setOptionsFailed] = React.useState(false);
  const [attempt, setAttempt] = React.useState(0);
  const [types, setTypes] = React.useState<{ value: string; label: string }[]>(
    [],
  );
  const [errors, setErrors] = React.useState<FieldErrors>({});
  const [problem, setProblem] = React.useState<Problem | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [done, setDone] = React.useState<Done | null>(null);
  const [moreOpen, setMoreOpen] = React.useState(false);
  const [focus, setFocus] = React.useState<{ id: string } | null>(null);
  const sending = React.useRef(false);

  const unconfirmed = problem?.kind === "unconfirmed";
  const locked = busy || unconfirmed;
  // The server matches a repeated reference to the first shipment, so sending again is safe only with one.
  const canCheckAgain = unconfirmed && Boolean(draft.reference.trim());

  const fill = React.useCallback((patch: Partial<Draft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setStart((current) => ({ ...current, ...patch }));
  }, []);

  React.useEffect(() => {
    let current = true;
    withTimeout(
      createUiClient().shipmentCreateOptions(),
      resolveUiRpcTimeoutMs(),
    ).then(
      (next) => {
        if (!current) return;
        setOptions(next);
        const only =
          next.service_offerings.length === 1
            ? next.service_offerings[0]!.id
            : null;
        if (only) fill({ service: only });
      },
      () => current && setOptionsFailed(true),
    );
    return () => {
      current = false;
    };
  }, [fill, attempt]);
  const reloadOptions = () => {
    setOptionsFailed(false);
    setOptions(null);
    setAttempt((count) => count + 1);
  };

  React.useEffect(() => {
    if (!moreOpen || types.length) return;
    // Without this list a shipment is still a delivery, the server's own default.
    createUiClient()
      .listLookupValues("service_type")
      .then(setTypes, () => undefined);
  }, [moreOpen, types.length]);

  React.useEffect(() => {
    if (!focus) return;
    const target = document.getElementById(focus.id);
    const control =
      target?.querySelector<HTMLElement>('[role="combobox"]') ?? target;
    control?.focus();
    control?.scrollIntoView?.({ block: "center" });
  }, [focus]);

  const changed = (Object.keys(draft) as (keyof Draft)[]).some(
    (key) => draft[key] !== start[key],
  );
  useUnsavedChangesGuard({
    enabled: true,
    isSubmitting: busy,
    hasChanges: changed && !done,
    warningMessage: t("leave"),
  });

  const rules = { staff, needsOwner, options };
  const errorText = (key: FieldKey) => {
    const error = errors[key];
    if (!error) return undefined;
    return t(`errors.${error}`, {
      max: options
        ? format.money(options.cod.max_amount, options.cod.currency)
        : "",
    });
  };
  const clearError = (...keys: FieldKey[]) =>
    setErrors((current) =>
      keys.some((key) => current[key])
        ? {
            ...current,
            ...Object.fromEntries(keys.map((key) => [key, undefined])),
          }
        : current,
    );

  const set = (patch: Partial<Draft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    clearError(...(Object.keys(patch) as FieldKey[]));
    if (problem && !unconfirmed) setProblem(null);
  };
  /** Checked on leave once something was typed; empty required fields wait for the submit. */
  const check = (key: FieldKey & TextKey) => {
    if (!draft[key].trim()) return;
    setErrors((current) => ({
      ...current,
      [key]: validate(draft, rules)[key],
    }));
  };
  const show = (found: FieldErrors) => {
    setErrors(found);
    const first = FIELD_ORDER.find((key) => found[key]);
    if (!first) return;
    if (MORE_FIELDS.has(first)) setMoreOpen(true);
    setFocus({ id: domId(first) });
  };
  const stop = (next: Problem) => {
    setProblem(next);
    setFocus({ id: domId("problem") });
  };

  const send = async () => {
    // A ref, because two taps can arrive before the button is drawn disabled.
    if (sending.current || (unconfirmed && !canCheckAgain)) return;
    const found = validate(draft, rules);
    if (Object.values(found).some(Boolean)) return show(found);
    sending.current = true;
    setBusy(true);
    setErrors({});
    try {
      const outcome = readOutcome(
        await withTimeout(
          createUiClient().createShipment(buildRequest(draft, rules)),
          resolveUiRpcTimeoutMs(),
        ),
      );
      if (outcome.kind === "unconfirmed") return stop({ kind: "unconfirmed" });
      if (outcome.kind === "exists" && !unconfirmed) {
        setErrors({ reference: "referenceUsed" });
        return stop(outcome);
      }
      setProblem(null);
      setDone({ ...outcome, existing: outcome.kind === "exists", draft });
      setFocus({ id: domId("done") });
    } catch (error) {
      const failure = readFailure(error);
      if (failure.kind === "unconfirmed") return stop(failure);
      setProblem(null);
      if (failure.kind === "refused") {
        return stop({
          kind: "refused",
          text:
            failure.error === "failed"
              ? formatUiError(error, t("failures.failed"))
              : t(`failures.${failure.error}`),
        });
      }
      show({ [failure.field]: failure.error });
      if (failure.error === "serviceGone") {
        setDraft((current) => ({ ...current, service: "" }));
        reloadOptions();
      }
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  const createAnother = () => {
    const { senderId, senderName, clientId, clientName, service, serviceType } =
      draft;
    const next = {
      ...EMPTY_DRAFT,
      senderId,
      senderName,
      clientId,
      clientName,
      service,
      serviceType,
    };
    setDraft(next);
    setStart(next);
    setDone(null);
    setProblem(null);
    setMoreOpen(false);
    setFocus({ id: domId("name") });
  };

  if (done) {
    const service = options?.service_offerings.find(
      ({ id }) => id === done.draft.service,
    );
    return (
      <Created
        done={done}
        service={service?.display_name ?? ""}
        currency={options?.cod.currency ?? null}
        back={back}
        onAnother={createAnother}
      />
    );
  }

  const text = (
    key: TextKey & FieldKey,
    props: React.InputHTMLAttributes<HTMLInputElement> & {
      "data-testid"?: string;
    } = {},
  ) => (
    <input
      className={fieldClasses}
      type="text"
      autoComplete="off"
      value={draft[key]}
      onChange={(event) => set({ [key]: event.target.value })}
      onBlur={() => check(key)}
      {...props}
    />
  );
  const latinOnLeave = (key: TextKey & FieldKey) => () => {
    setDraft((current) => ({ ...current, [key]: toLatinDigits(current[key]) }));
    check(key);
  };
  const currency = options?.cod.currency ?? null;
  const optional = t("optional");
  const offerings = options?.service_offerings ?? [];

  return (
    <Screen narrow data-testid={`${TEST_ID}-ready`}>
      <PageHead title={t("title")} back={{ href: back, label: t("back") }} />
      <form
        noValidate
        aria-label={t("title")}
        data-testid={`${TEST_ID}-form`}
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void send();
        }}
      >
        <fieldset disabled={locked} className="contents">
          <Card className="flex flex-col divide-y divide-ui-border p-0 [&>*]:p-4 md:[&>*]:px-6 md:[&>*]:py-5">
            {!ownSender && can("senders.read") ? (
              <Part title={t("sections.owner")}>
                <OwnerPicker
                  resource="senders"
                  id={domId("senderId")}
                  testId={`${TEST_ID}-sender-id`}
                  label={
                    needsOwner
                      ? t("fields.sender")
                      : `${t("fields.sender")} (${optional})`
                  }
                  placeholder={t("choose.sender")}
                  value={{ id: draft.senderId, name: draft.senderName }}
                  onChange={(owner) =>
                    set({ senderId: owner.id, senderName: owner.name })
                  }
                  onlyOne={(owner) =>
                    fill({ senderId: owner.id, senderName: owner.name })
                  }
                  error={errorText("senderId")}
                  disabled={locked}
                />
              </Part>
            ) : null}

            <Part title={t("sections.recipient")}>
              <Pair>
                <Field
                  label={t("fields.name")}
                  htmlFor={domId("name")}
                  error={errorText("name")}
                >
                  {text("name", {
                    name: "recipient_name",
                    required: true,
                    "data-testid": `${TEST_ID}-recipient-name`,
                  })}
                </Field>
                <Field
                  label={t("fields.phone")}
                  htmlFor={domId("phone")}
                  error={errorText("phone")}
                  hint={t("hints.phone")}
                >
                  {text("phone", {
                    name: "recipient_phone",
                    type: "tel",
                    inputMode: "tel",
                    required: true,
                    placeholder: t("fields.phonePlaceholder"),
                    className: cn(fieldClasses, "rtl:text-end"),
                    onBlur: latinOnLeave("phone"),
                    "data-testid": `${TEST_ID}-recipient-phone`,
                  })}
                </Field>
              </Pair>
              <Field
                label={t("fields.email")}
                optional={optional}
                htmlFor={domId("email")}
                error={errorText("email")}
              >
                {text("email", {
                  name: "recipient_email",
                  type: "email",
                  inputMode: "email",
                  autoCapitalize: "none",
                  "data-testid": `${TEST_ID}-recipient-email`,
                })}
              </Field>
            </Part>

            <Part title={t("sections.address")}>
              <Pair>
                <Field
                  label={t("fields.city")}
                  htmlFor={domId("city")}
                  error={errorText("city")}
                >
                  {text("city", {
                    name: "destination_city",
                    required: true,
                    "data-testid": `${TEST_ID}-address-city`,
                  })}
                </Field>
                <Field
                  label={t("fields.district")}
                  optional={optional}
                  htmlFor={domId("district")}
                  error={errorText("district")}
                >
                  {text("district", {
                    name: "destination_district",
                    "data-testid": `${TEST_ID}-address-district`,
                  })}
                </Field>
              </Pair>
              <Pair>
                <Field
                  label={t("fields.line1")}
                  htmlFor={domId("line1")}
                  error={errorText("line1")}
                >
                  {text("line1", {
                    name: "destination_line1",
                    required: true,
                    "data-testid": `${TEST_ID}-address-line1`,
                  })}
                </Field>
                <Field
                  label={t("fields.shortCode")}
                  optional={optional}
                  htmlFor={domId("shortCode")}
                  error={errorText("shortCode")}
                  hint={t("hints.shortCode")}
                >
                  {text("shortCode", {
                    name: "short-code",
                    placeholder: "RHMA3184",
                    autoCapitalize: "characters",
                    spellCheck: false,
                    className: cn(fieldClasses, "uppercase"),
                    onBlur: latinOnLeave("shortCode"),
                    "data-testid": `${TEST_ID}-short-code`,
                  })}
                </Field>
              </Pair>
              <Field
                label={t("fields.directions")}
                optional={optional}
                htmlFor={domId("directions")}
                error={errorText("directions")}
              >
                <textarea
                  name="destination_directions"
                  rows={2}
                  maxLength={1000}
                  className={cn(fieldClasses, "py-2.5")}
                  value={draft.directions}
                  onChange={(event) => set({ directions: event.target.value })}
                  data-testid={`${TEST_ID}-directions`}
                />
              </Field>
            </Part>

            <Part title={t("sections.service")}>
              {optionsFailed ? (
                <Notice
                  tone="danger"
                  role="alert"
                  data-testid={`${TEST_ID}-services-failed`}
                  actions={
                    <ActionButton
                      id={domId("service")}
                      onClick={reloadOptions}
                      icon="refresh"
                    >
                      {t("retry")}
                    </ActionButton>
                  }
                >
                  {t("services.failed")}
                </Notice>
              ) : !options ? (
                <div
                  id={domId("service")}
                  tabIndex={-1}
                  role="status"
                  aria-busy="true"
                  className="flex min-h-[60px] items-center rounded-[var(--ui-radius-control)] bg-ui-highlight px-3 text-ui-subtle"
                >
                  {t("services.loading")}
                </div>
              ) : !offerings.length ? (
                <Notice id={domId("service")} tabIndex={-1} tone="warning">
                  {t(staff ? "services.noneStaff" : "services.none")}
                </Notice>
              ) : offerings.length <= MAX_SERVICE_CARDS ? (
                <div
                  role="radiogroup"
                  aria-label={t("fields.service")}
                  aria-invalid={errors.service ? true : undefined}
                  aria-describedby={
                    errors.service ? `${domId("service")}-note` : undefined
                  }
                  data-testid={`${TEST_ID}-service-offering`}
                >
                  <div className="grid gap-2 sm:grid-cols-2">
                    {offerings.map((offering, index) => (
                      <label
                        key={offering.id}
                        className="flex min-h-[52px] cursor-pointer items-center gap-3 rounded-[var(--ui-radius-control)] border border-ui-border-field px-3 py-2 has-[:checked]:border-ui-accent has-[:checked]:bg-ui-accent-soft has-[:checked]:text-ui-accent-soft-ink has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ui-accent has-[:focus-visible]:ring-offset-2 has-[:focus-visible]:ring-offset-ui-surface"
                      >
                        <input
                          type="radio"
                          name="service_offering"
                          id={index === 0 ? domId("service") : undefined}
                          value={offering.id}
                          checked={draft.service === offering.id}
                          onChange={() => set({ service: offering.id })}
                          className="h-[18px] w-[18px] shrink-0 accent-[rgb(var(--ui-accent))] outline-none"
                        />
                        <span className="min-w-0">
                          <bdi className="block break-words font-medium">
                            {offering.display_name}
                          </bdi>
                          {offering.service_level_name &&
                          offering.service_level_name !==
                            offering.display_name ? (
                            <bdi className="block text-[13px] opacity-80">
                              {offering.service_level_name}
                            </bdi>
                          ) : null}
                        </span>
                      </label>
                    ))}
                  </div>
                  {errors.service ? (
                    <p
                      id={`${domId("service")}-note`}
                      role="alert"
                      className="mt-1.5 text-[13px] text-ui-danger"
                    >
                      {errorText("service")}
                    </p>
                  ) : null}
                </div>
              ) : (
                <Field
                  label={t("fields.service")}
                  htmlFor={domId("service")}
                  error={errorText("service")}
                >
                  <select
                    name="service_offering"
                    className={fieldClasses}
                    required
                    value={draft.service}
                    onChange={(event) => set({ service: event.target.value })}
                    data-testid={`${TEST_ID}-service-offering`}
                  >
                    <option value="">{t("choose.service")}</option>
                    {offerings.map((offering) => (
                      <option key={offering.id} value={offering.id}>
                        {offering.display_name}
                      </option>
                    ))}
                  </select>
                </Field>
              )}
            </Part>

            <Part title={t("sections.payment")}>
              <div>
                <label
                  className={cn(
                    "flex min-h-[44px] w-fit items-center gap-3 font-medium",
                    options && !currency ? "opacity-60" : "cursor-pointer",
                  )}
                >
                  <input
                    type="checkbox"
                    role="switch"
                    name="cod"
                    checked={draft.cod}
                    disabled={Boolean(options && !currency) && !draft.cod}
                    aria-describedby={
                      options && !currency ? domId("cod-note") : undefined
                    }
                    onChange={(event) => {
                      set({ cod: event.target.checked });
                      clearError("amount");
                      if (event.target.checked)
                        setFocus({ id: domId("amount") });
                    }}
                    className="h-[18px] w-[18px] accent-[rgb(var(--ui-accent))] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent focus-visible:ring-offset-2 focus-visible:ring-offset-ui-surface"
                    data-testid={`${TEST_ID}-cod`}
                  />
                  {t("fields.cod")}
                </label>
                {options && !currency ? (
                  <p
                    id={domId("cod-note")}
                    className="text-[13px] text-ui-subtle"
                  >
                    {t("hints.codOff")}
                  </p>
                ) : null}
              </div>
              <Pair>
                {draft.cod ? (
                  <Field
                    label={
                      currency
                        ? t("fields.amount", { currency })
                        : t("fields.amountPlain")
                    }
                    htmlFor={domId("amount")}
                    error={errorText("amount")}
                  >
                    {text("amount", {
                      name: "cod_amount",
                      inputMode: "decimal",
                      required: true,
                      placeholder: "0.00",
                      onBlur: latinOnLeave("amount"),
                      "data-testid": `${TEST_ID}-cod-amount`,
                    })}
                  </Field>
                ) : null}
                <Field
                  label={t("fields.reference")}
                  optional={optional}
                  htmlFor={domId("reference")}
                  error={errorText("reference")}
                  hint={t("hints.reference")}
                >
                  {text("reference", {
                    name: "client_reference",
                    spellCheck: false,
                    "data-testid": `${TEST_ID}-client-reference`,
                  })}
                </Field>
              </Pair>
            </Part>

            {staff ? (
              <details
                open={moreOpen}
                onToggle={(event) => setMoreOpen(event.currentTarget.open)}
                className="group !p-0"
              >
                <summary
                  className="flex min-h-[52px] cursor-pointer items-center px-4 font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ui-accent md:px-6"
                  data-testid={`${TEST_ID}-more`}
                >
                  {t("sections.more")}
                  <Icon
                    name="chevronDown"
                    className="ms-auto text-ui-subtle transition-transform group-open:rotate-180"
                  />
                </summary>
                <div className="flex flex-col gap-4 px-4 pb-5 md:px-6">
                  {needsOwner &&
                  !draft.senderId &&
                  can("clients.read") &&
                  moreOpen ? (
                    <OwnerPicker
                      resource="clients"
                      id={domId("clientId")}
                      testId={`${TEST_ID}-client-id`}
                      label={t("fields.client")}
                      placeholder={t("choose.client")}
                      value={{ id: draft.clientId, name: draft.clientName }}
                      onChange={(owner) => {
                        set({ clientId: owner.id, clientName: owner.name });
                        clearError("senderId");
                      }}
                      disabled={locked}
                    />
                  ) : null}
                  <Pair>
                    <Field
                      label={t("fields.serviceType")}
                      htmlFor={domId("serviceType")}
                    >
                      <select
                        className={fieldClasses}
                        value={draft.serviceType || "delivery"}
                        onChange={(event) =>
                          set({ serviceType: event.target.value })
                        }
                        data-testid={`${TEST_ID}-service-type`}
                      >
                        {(types.length
                          ? types
                          : [{ value: "delivery", label: "" }]
                        ).map(({ value, label }) => (
                          <option key={value} value={value}>
                            {t.has(`types.${value}`)
                              ? t(`types.${value}`)
                              : label}
                          </option>
                        ))}
                      </select>
                    </Field>
                    <Field label={t("fields.status")} htmlFor={domId("status")}>
                      <select
                        className={fieldClasses}
                        value={draft.status}
                        onChange={(event) =>
                          set({ status: event.target.value })
                        }
                        data-testid={`${TEST_ID}-status`}
                      >
                        <option value="pending">{t("statuses.pending")}</option>
                        <option value="created">{t("statuses.created")}</option>
                      </select>
                    </Field>
                  </Pair>
                  <Pair>
                    <Field
                      label={t("fields.trackingNumber")}
                      optional={optional}
                      htmlFor={domId("trackingNumber")}
                      error={errorText("trackingNumber")}
                      hint={t("hints.trackingNumber")}
                    >
                      {text("trackingNumber", {
                        spellCheck: false,
                        "data-testid": `${TEST_ID}-tracking-number`,
                      })}
                    </Field>
                    <Field
                      label={t("fields.carrierReference")}
                      optional={optional}
                      htmlFor={domId("carrierReference")}
                      error={errorText("carrierReference")}
                    >
                      {text("carrierReference", {
                        spellCheck: false,
                        "data-testid": `${TEST_ID}-carrier-reference`,
                      })}
                    </Field>
                  </Pair>
                  <Pair>
                    <Field
                      label={t("fields.latitude")}
                      optional={optional}
                      htmlFor={domId("latitude")}
                      error={errorText("latitude")}
                    >
                      {text("latitude", {
                        name: "latitude",
                        inputMode: "text",
                        onBlur: latinOnLeave("latitude"),
                        "data-testid": `${TEST_ID}-latitude`,
                      })}
                    </Field>
                    <Field
                      label={t("fields.longitude")}
                      optional={optional}
                      htmlFor={domId("longitude")}
                      error={errorText("longitude")}
                    >
                      {text("longitude", {
                        name: "longitude",
                        inputMode: "text",
                        onBlur: latinOnLeave("longitude"),
                        "data-testid": `${TEST_ID}-longitude`,
                      })}
                    </Field>
                  </Pair>
                </div>
              </details>
            ) : null}
          </Card>
        </fieldset>

        {problem ? (
          <Notice
            id={domId("problem")}
            tabIndex={-1}
            role="alert"
            tone={problem.kind === "refused" ? "danger" : "warning"}
            className="outline-none"
            data-testid={`${TEST_ID}-error`}
            actions={
              // A new tab keeps what was typed here.
              problem.kind === "exists" ? (
                <a
                  className={cn(buttonClasses("line"), "no-underline")}
                  href={href(
                    `/resources/shipments?id=${encodeURIComponent(problem.id)}`,
                  )}
                  target="_blank"
                  rel="noopener"
                >
                  {t("done.open")} <bdi>{problem.trackingNumber}</bdi>
                </a>
              ) : unconfirmed && !canCheckAgain ? (
                <a
                  className={cn(buttonClasses("line"), "no-underline")}
                  href={href("/resources/shipments")}
                  target="_blank"
                  rel="noopener"
                >
                  {t("unconfirmed.open")}
                </a>
              ) : null
            }
          >
            {problem.kind === "refused"
              ? problem.text
              : problem.kind === "exists"
                ? t("exists")
                : t(canCheckAgain ? "unconfirmed.safe" : "unconfirmed.look")}
          </Notice>
        ) : null}

        <div className="flex max-md:[&>*]:flex-1">
          <ActionButton
            type="submit"
            kind="main"
            busy={busy}
            disabled={unconfirmed && !canCheckAgain}
            // Keeps the focus in the field, so an error drawn on leave cannot move the button from under the pointer.
            onMouseDown={(event) => event.preventDefault()}
            data-testid={`${TEST_ID}-submit`}
          >
            {canCheckAgain ? t("unconfirmed.check") : t("submit")}
          </ActionButton>
        </div>
      </form>
    </Screen>
  );
}

function Part({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  const id = React.useId();
  return (
    <section aria-labelledby={id} className="flex flex-col gap-4">
      <h2 id={id} className="text-[15px] font-semibold">
        {title}
      </h2>
      {children}
    </section>
  );
}

function Pair({ children }: { children: React.ReactNode }) {
  return (
    <div className="grid items-start gap-4 sm:grid-cols-2">{children}</div>
  );
}

function Created({
  done,
  service,
  currency,
  back,
  onAnother,
}: {
  done: Done;
  service: string;
  currency: string | null;
  back: string;
  onAnother: () => void;
}) {
  const t = useTranslations("portal.create");
  const format = useFormat();
  const { can, href } = usePortal();
  const { draft } = done;
  const [label, setLabel] = React.useState<string | null>(null);
  const canPrint = can("labels.read") && can("labels.download");

  React.useEffect(() => {
    if (!canPrint) return;
    let current = true;
    createUiClient()
      .listResource("labels", { shipment_id: done.id }, 1, 0)
      .then(
        (list) => {
          const row = list.items[0];
          if (current && row?.id && row.file_url) setLabel(String(row.id));
        },
        // The shipment page offers the label too, so a failed check only leaves the button out.
        () => undefined,
      );
    return () => {
      current = false;
    };
  }, [canPrint, done.id]);

  const facts = [
    { label: t("done.recipient"), value: draft.name.trim() },
    {
      label: t("done.address"),
      value: [draft.line1, draft.district, draft.city]
        .map((part) => part.trim())
        .filter(Boolean)
        .join(t("done.separator")),
    },
    { label: t("done.service"), value: service },
    {
      label: t("done.cash"),
      value: draft.cod ? format.money(readAmount(draft.amount), currency) : "",
    },
    { label: t("done.reference"), value: draft.reference.trim(), mono: true },
  ].filter((item) => item.value);

  return (
    <Screen narrow data-testid={`${TEST_ID}-done`}>
      <PageHead
        title={t(done.existing ? "done.existing" : "done.title")}
        back={{ href: back, label: t("back") }}
      />
      <Card>
        <div
          id={domId("done")}
          tabIndex={-1}
          role="status"
          className="flex items-center gap-3 outline-none"
          data-testid={`${TEST_ID}-accepted`}
        >
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-ui-success-soft text-ui-success-soft-ink">
            <Icon name="check" size={20} />
          </span>
          <div className="min-w-0">
            <div className="text-[13px] text-ui-subtle">
              {t("done.tracking")}
            </div>
            <bdi
              className="block break-all font-mono text-xl font-semibold tabular-nums"
              data-testid={`${TEST_ID}-created-tracking`}
            >
              {done.trackingNumber}
            </bdi>
          </div>
        </div>
        {/* An existing shipment may hold other details than the ones typed here. */}
        {done.existing ? null : (
          <Facts
            className="mt-3 border-t border-ui-border/60 pt-1"
            items={facts}
          />
        )}
      </Card>
      <div className="flex flex-wrap gap-2 max-md:[&>*]:flex-1">
        <ActionButton
          kind="main"
          icon="plus"
          onClick={onAnother}
          data-testid={`${TEST_ID}-another`}
        >
          {t("done.another")}
        </ActionButton>
        <ActionLink
          href={href(`/resources/shipments?id=${encodeURIComponent(done.id)}`)}
          data-testid={`${TEST_ID}-open`}
        >
          {t("done.open")}
        </ActionLink>
        {label ? (
          <a
            className={cn(buttonClasses("line"), "no-underline")}
            href={href(
              `/api/resource-download?resource=labels&id=${encodeURIComponent(label)}`,
            )}
            target="_blank"
            rel="noopener"
            data-testid={`${TEST_ID}-print`}
          >
            <Icon name="tag" />
            {t("done.print")}
          </a>
        ) : null}
      </div>
    </Screen>
  );
}
