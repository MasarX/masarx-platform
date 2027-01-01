"use client";

import * as React from "react";
import { useLocale } from "next-intl";
import type { createBrowserClient } from "@masarx/auth/browser";
import { Button } from "./button";
import { Input } from "./input";
import { createUiTranslator } from "./i18n";

type Client = Pick<ReturnType<typeof createBrowserClient>, "rpc" | "auth">;
type Factor = { id: string; friendly_name?: string };
type Enrollment = { qrCode: string; secret: string };

type AuthMfaProps = {
  client: Client;
  onVerified: () => void | Promise<void>;
  onSignOut: () => Promise<void>;
};

export function AuthMfa({ client, onVerified, onSignOut }: AuthMfaProps) {
  const mfa = client.auth.mfa;
  const locale = useLocale();
  const t = React.useMemo(() => createUiTranslator("ui.auth.mfa", { locale }), [locale]);
  const codeId = React.useId();
  const factorInputId = React.useId();
  const [factors, setFactors] = React.useState<Factor[] | null>(null);
  const [enrollment, setEnrollment] = React.useState<Enrollment | null>(null);
  const [factorId, setFactorId] = React.useState("");
  const [code, setCode] = React.useState("");
  const [passkey, setPasskey] = React.useState<string | null>(null);
  const [canRecover, setCanRecover] = React.useState(false);
  const [recovering, setRecovering] = React.useState(false);
  const [pending, setPending] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const busy = React.useRef(false);
  const codeInput = React.useRef<HTMLInputElement>(null);
  const hasFactor = Boolean(factorId);

  React.useEffect(() => {
    if (hasFactor || recovering) codeInput.current?.focus();
  }, [hasFactor, recovering]);

  async function run(action: () => Promise<void>, errorKey: string) {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setError(null);
    try {
      await action();
    } catch {
      setError(errorKey);
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  async function prepare() {
    const [{ data, error: listError }, { data: policy, error: policyError }] = await Promise.all([
      mfa.listFactors(), client.rpc("mfa_policy_for_user_v1"),
    ]);
    if (listError || policyError || typeof policy?.require_phishing_resistant !== "boolean" ||
        typeof policy.recovery_codes_enabled !== "boolean" || typeof policy.webauthn_ready !== "boolean" ||
        ![1, 2].includes(policy.required_aal)) throw new Error("MFA policy unavailable");
    const key = data.webauthn[0]?.id;
    const recoveryAllowed = !policy.require_phishing_resistant && policy.recovery_codes_enabled && data.recovery_code.length > 0;
    if (policy.require_phishing_resistant || (key && !data.totp.length)) {
      if (policy.webauthn_ready !== true) throw new Error("WebAuthn unavailable");
      setCanRecover(recoveryAllowed);
      setPasskey(key ?? "");
      return;
    }
    if (key && policy.webauthn_ready === true) setPasskey(key);
    const firstFactor = data.totp[0];
    if (firstFactor) {
      setCanRecover(recoveryAllowed);
      setFactors(data.totp);
      setFactorId(firstFactor.id);
      return;
    }

    // An abandoned setup has no usable key after a reload.
    for (const factor of data.all) {
      if (factor.factor_type === "totp" && factor.status === "unverified") {
        const { error: removeError } = await mfa.unenroll({ factorId: factor.id });
        if (removeError) throw removeError;
      }
    }
    const { data: newFactor, error: enrollError } = await mfa.enroll({ factorType: "totp" });
    if (enrollError) throw enrollError;
    setEnrollment({
      qrCode: newFactor.totp.qr_code,
      secret: newFactor.totp.secret,
    });
    setFactorId(newFactor.id);
  }

  async function verifyPasskey() {
    const { error } = passkey
      ? await mfa.webauthn.authenticate({ factorId: passkey })
      : await mfa.webauthn.register({ friendlyName: t("passkeyName") });
    if (error) throw error;
    await onVerified();
  }

  async function verify(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const suppliedCode = code.trim();
    if (recovering && canRecover && suppliedCode) {
      await run(async () => {
        setCode("");
        const { error } = await mfa.recoveryCodes.verify({ code: suppliedCode });
        if (error) throw error;
        await onVerified();
      }, "recoveryFailed");
      return;
    }
    if (!factorId || !/^[0-9]{6}$/.test(suppliedCode)) return;
    await run(async () => {
      setCode("");
      const { error: verifyError } = await mfa.challengeAndVerify({ factorId, code: suppliedCode });
      if (verifyError) throw verifyError;
      setEnrollment(null);
      await onVerified();
    }, "verificationFailed");
  }

  return (
    <div className="space-y-4" data-testid="auth-mfa">
      <h1 className="text-xl font-semibold">{t("title")}</h1>
      {!factorId && passkey === null ? (
        <div className="space-y-3">
          <p>{t("description")}</p>
          <Button type="button" loading={pending} onClick={() => void run(prepare, "setupFailed")}>
            {t("continue")}
          </Button>
        </div>
      ) : factorId || recovering ? (
        <form onSubmit={verify} className="space-y-3">
          {enrollment ? (
            <div className="space-y-2">
              <p>{t("setupInstructions")}</p>
              {/* The authenticator service supplies this in-memory QR image. */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={enrollment.qrCode} alt={t("qrLabel")} width={160} height={160} />
              <p>{t("manualKey")} <code dir="ltr" className="break-all">{enrollment.secret}</code></p>
            </div>
          ) : null}
          {!recovering && factors && factors.length > 1 ? (
            <label htmlFor={factorInputId} className="block">
              {t("factorLabel")}
              <select id={factorInputId} className="ms-2" value={factorId} disabled={pending}
                onChange={(event) => { setFactorId(event.target.value); setCode(""); }}>
                {factors.map((factor, index) => (
                  <option key={factor.id} value={factor.id}>{factor.friendly_name || index + 1}</option>
                ))}
              </select>
            </label>
          ) : null}
          <label htmlFor={codeId} className="block">{t(recovering ? "recoveryCodeLabel" : "codeLabel")}</label>
          <Input
            ref={codeInput}
            id={codeId}
            dir="ltr"
            inputMode={recovering ? "text" : "numeric"}
            autoComplete="one-time-code"
            maxLength={recovering ? 128 : 6}
            pattern={recovering ? undefined : "[0-9]{6}"}
            required
            disabled={pending}
            value={code}
            onChange={(event) => setCode(event.target.value)}
          />
          <Button type="submit" loading={pending}>{t(recovering ? "verifyRecovery" : "verify")}</Button>
        </form>
      ) : null}
      {canRecover && (!recovering || factorId) ? (
        <Button type="button" variant="soft" disabled={pending} onClick={() => {
          setRecovering(!recovering);
          setCode("");
          setError(null);
        }}>
          {t(recovering ? "authenticatorMethod" : "recoveryMethod")}
        </Button>
      ) : null}
      {passkey !== null ? (
        <Button type="button" variant="soft" disabled={pending} onClick={() => void run(verifyPasskey, "passkeyFailed")}>
          {t(passkey ? "usePasskey" : "registerPasskey")}
        </Button>
      ) : null}
      {error ? <p role="alert">{t(error)}</p> : null}
      <Button type="button" variant="ghost" disabled={pending} onClick={() => void run(onSignOut, "signOutFailed")}>
        {t("signOut")}
      </Button>
    </div>
  );
}
