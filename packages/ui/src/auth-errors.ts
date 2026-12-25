// Which catalog message a failed sign-in shows (#427), from the auth error's code, status and class name only, never
// its text. Only a wrong email or password asks the user to check them; a rate limit asks them to wait, because
// trying again at once makes the lockout longer.
export type SignInFailure = "invalidCredentials" | "rateLimited" | "network" | "other";

export function classifySignInError(error: unknown): SignInFailure {
  const { code, status, name } = (error ?? {}) as { code?: unknown; status?: unknown; name?: unknown };
  if (code === "invalid_credentials") return "invalidCredentials";
  if (status === 429) return "rateLimited";
  // The auth client's class for a request that never got an answer (offline, timeout, gateway down).
  if (name === "AuthRetryableFetchError") return "network";
  return "other";
}

// An emailed sign-in never creates an account, so Auth refuses an address it does not know. Screens treat that
// refusal as sent and show one message for every address, because a failure would tell a stranger who has an account.
const UNKNOWN_ACCOUNT_CODES = ["otp_disabled", "signup_disabled", "user_not_found"];

export function isUnknownAccountError(error: unknown): boolean {
  const { code } = (error ?? {}) as { code?: unknown };
  return typeof code === "string" && UNKNOWN_ACCOUNT_CODES.includes(code);
}
