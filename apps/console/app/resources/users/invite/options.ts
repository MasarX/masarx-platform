import { getVerifiedAccessToken } from "@masarx/auth";
import type { InviteOptions } from "../invite-form";

export async function loadInviteOptions() {
  try {
    const { client, user, error } = await getVerifiedAccessToken({ allowCookieSet: false });
    if (error || !user?.id) return { state: "auth-required", message: "authRequired" } as const;
    const result = await client.rpc("tenant_user_invite_options_v1");
    if (result.error?.code === "42501") return { state: "forbidden", message: "forbidden" } as const;
    const options = result.data as InviteOptions | null;
    if (result.error || !options || !Array.isArray(options.user_types) || !Array.isArray(options.roles)
      || !Array.isArray(options.clients) || !Array.isArray(options.senders)) {
      return { state: "unexpected-error", message: "unexpectedError" } as const;
    }
    if (!options.user_types.length || !options.roles.length) return { state: "no-options", message: "noOptions" } as const;
    return { state: "ready", options } as const;
  } catch {
    return { state: "unexpected-error", message: "unexpectedError" } as const;
  }
}
