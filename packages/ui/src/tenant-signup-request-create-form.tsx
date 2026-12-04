"use client";

import * as React from "react";
import { Button } from "./button";
import { createUiTranslator } from "./i18n";
import { Input } from "./input";
import { Textarea } from "./textarea";

export type TenantSignupRequestCreateState = {
  status: "idle" | "error" | "success";
  message?: string;
  requestHref?: string;
};

type TenantSignupRequestCreateFormProps = {
  action: (
    prevState: TenantSignupRequestCreateState,
    formData: FormData,
  ) => Promise<TenantSignupRequestCreateState>;
  testIdPrefix: string;
};

// Labels come from ui.tenantSignup.createForm.fields, keyed by field name.
const fields = [
  { name: "email", type: "email", required: true },
  { name: "full_name", required: true },
  { name: "organization_name", required: true },
  { name: "organization_slug" },
  { name: "website_url", type: "url" },
  { name: "phone", type: "tel" },
  { name: "locale" },
] as const;

export function TenantSignupRequestCreateForm({
  action,
  testIdPrefix,
}: TenantSignupRequestCreateFormProps) {
  const [state, formAction, isPending] = React.useActionState(action, { status: "idle" });
  const t = createUiTranslator("ui.tenantSignup.createForm");

  return (
    <form action={formAction} className="max-w-2xl space-y-4" data-testid={`${testIdPrefix}-form`}>
      <fieldset disabled={isPending} className="space-y-4">
        <legend className="sr-only">{t("legend")}</legend>
        {fields.map((field) => {
          const id = `${testIdPrefix}-${field.name}`;
          const identifier = ["email", "organization_slug", "website_url", "locale"].includes(field.name);
          return (
            <div key={field.name} className="space-y-2">
              <label htmlFor={id} className="block text-sm text-ui-ink">{t(`fields.${field.name}`)}</label>
              <Input
                id={id}
                name={field.name}
                type={"type" in field ? field.type : "text"}
                required={"required" in field && field.required}
                autoComplete="off"
                autoCapitalize={identifier ? "none" : undefined}
                autoCorrect={identifier ? "off" : undefined}
                spellCheck={identifier ? false : undefined}
                className="min-h-12 text-base"
                data-testid={id}
              />
            </div>
          );
        })}
        <div className="space-y-2">
          <label htmlFor={`${testIdPrefix}-notes`} className="block text-sm text-ui-ink">{t("notes")}</label>
          <Textarea id={`${testIdPrefix}-notes`} name="notes" rows={3} className="text-base" />
        </div>
        <Button type="submit" className="min-h-12" data-testid={`${testIdPrefix}-submit`}>
          {isPending ? t("queuing") : t("submit")}
        </Button>
      </fieldset>
      <p className="text-sm text-ui-muted">{t("note")}</p>
      <div role="status" aria-live="polite" aria-atomic="true" data-testid={`${testIdPrefix}-status`}>
        {state.message ? <p className="text-sm text-ui-ink">{state.message}</p> : null}
        {state.status === "success" && state.requestHref ? (
          <a href={state.requestHref} className="text-sm underline">{t("viewRequest")}</a>
        ) : null}
      </div>
    </form>
  );
}
