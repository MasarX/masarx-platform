import type { AppGate } from "../../../shared/app-layout";
import { AuthGate } from "@masarx/ui";
import { isMfaRequired } from "../../../../packages/ui/src/auth-assurance";
import { isAccessRefusalUiError } from "../../../../packages/ui/src/utils";
import { AccountUnavailable } from "./page-error";
import { SignInHelp } from "./sign-in-help";

function asksToSignIn(error: unknown) {
  const { name, code, message } = (error ?? {}) as { name?: unknown; code?: unknown; message?: unknown };
  return isMfaRequired(error) || isAccessRefusalUiError(error) || /auth|jwt|token/i.test(`${name} ${code} ${message}`);
}

/** Sign-in and the authenticator step stay the shared ones; only their setting is the Portal's own (see .portal-gate). */
export const PortalGate: AppGate = (props) => {
  if (!props.contextError && !props.forceAuth) return <>{props.children}</>;
  if (props.contextError && !asksToSignIn(props.contextError)) {
    return <AccountUnavailable signOutHref={`${props.appBasePath ?? ""}/auth/sign-out`} />;
  }
  return (
    <div className="portal-gate" aria-live="polite">
      <AuthGate {...props} />
      <SignInHelp />
    </div>
  );
};
