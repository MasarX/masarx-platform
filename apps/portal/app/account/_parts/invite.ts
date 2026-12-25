"use client";

import { createBrowserClient } from "@masarx/auth/browser";

export type Invitation = {
  email: string;
  full_name: string;
  role: string;
  client_id: string;
  sender_id: string | null;
};

/** Sends the invitation through the same service staff use; the server limits it to this client's own team. */
export async function sendInvitation(
  person: Invitation,
  basePath: string,
  resend = false,
) {
  const sender = person.role === "sender_user";
  const { error } = await createBrowserClient().functions.invoke(
    "tenant-user-invite",
    {
      body: {
        email: person.email,
        full_name: person.full_name,
        role_key: person.role,
        access_scope_type: sender ? "sender" : "client",
        access_scope_id: sender ? person.sender_id : person.client_id,
        send_invite_email: true,
        invite_redirect_to: `${window.location.origin}${basePath}/auth/callback`,
        ...(resend ? { resend_existing_invite: true } : {}),
      },
    },
  );
  if (!error) return;
  // The reason is in the answer's body, not in the error itself.
  const answer = (await (error as { context?: Response }).context
    ?.json?.()
    .catch(() => null)) as { error?: { message?: string } } | null | undefined;
  throw new Error(answer?.error?.message ?? "invitation failed", {
    cause: error,
  });
}
