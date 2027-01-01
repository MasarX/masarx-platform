import { createBrowserClient } from "@masarx/auth/browser";
import { hasCapability, resolveCapabilitySet, type UiMe } from "@masarx/api";
import type { Session } from "@supabase/supabase-js";
import { z } from "zod";
import {
  resolveUiRpcTimeoutMs,
  withTimeout,
} from "../../../../../packages/ui/src/promise-timeout";

export type KeyOwner = {
  sessionId: string;
  userId: string;
  organizationId: string;
  clientId: string;
};

// Only a continuity check. Supabase verifies the token and ui_me supplies current access.
export function keySessionId(
  token: string | null,
  userId: string | null,
): string | null {
  const payload = token?.split(".")[1];
  if (!payload || !userId) return null;
  try {
    const claims = JSON.parse(
      atob(payload.replace(/-/g, "+").replace(/_/g, "/")),
    );
    return claims.sub === userId &&
      z.guid().safeParse(claims.session_id).success
      ? claims.session_id
      : null;
  } catch {
    return null;
  }
}

type Operation = "list" | "create" | "replace" | "stop";

export type KeySession = {
  queryKey: readonly [string, KeyOwner];
  signal: AbortSignal;
  clientId: string;
  rpc<T>(operation: Operation, args: Record<string, unknown>): Promise<T>;
};

export function openKeySession(
  owner: KeyOwner,
  capability: string,
  onChange: (session: KeySession | null) => void,
) {
  const client = createBrowserClient();
  const controller = new AbortController();
  const { signal } = controller;
  const matches = (session: Session | null) =>
    session?.user?.id === owner.userId &&
    keySessionId(session.access_token, owner.userId) === owner.sessionId;

  function end() {
    if (signal.aborted) return;
    controller.abort();
    onChange(null);
  }

  function requireActive() {
    if (signal.aborted) throw new DOMException("Session ended", "AbortError");
  }

  async function currentToken() {
    requireActive();
    const { data, error } = await withTimeout(
      client.auth.getSession(),
      resolveUiRpcTimeoutMs(),
    );
    requireActive();
    if (error || !data.session || !matches(data.session))
      throw new Error("Session changed");
    return data.session.access_token;
  }

  // A browser client normally reads cookies again at dispatch. Never let a new
  // login become the actor between the identity check and the key operation.
  async function request<T>(
    token: string,
    name: string,
    args?: Record<string, unknown>,
  ) {
    requireActive();
    const call = client
      .rpc(name, args)
      .setHeader("Authorization", `Bearer ${token}`)
      .retry(false)
      .abortSignal(signal);
    const { data, error } = await withTimeout(
      Promise.resolve(call),
      resolveUiRpcTimeoutMs(),
    );
    requireActive();
    if (error) throw error;
    return data as T;
  }

  async function verify() {
    try {
      const token = await currentToken();
      const [user, me] = await Promise.all([
        withTimeout(client.auth.getUser(token), resolveUiRpcTimeoutMs()),
        request<UiMe>(token, "ui_me_v1"),
      ]);
      if (
        user.error ||
        user.data.user?.id !== owner.userId ||
        me?.user?.id !== owner.userId ||
        me.org?.id !== owner.organizationId ||
        me.access_scope?.scope_type !== "client" ||
        me.access_scope.scope_id !== owner.clientId ||
        !hasCapability(resolveCapabilitySet(me.capabilities), capability)
      )
        throw new Error("Account changed");
      await currentToken();
      return token;
    } catch (error) {
      end();
      throw error;
    }
  }

  async function rpc<T>(operation: Operation, args: Record<string, unknown>) {
    const token = await verify();
    // Stop resolves the client from the source ID on the server.
    const p_args =
      operation === "stop" ? args : { ...args, client_id: owner.clientId };
    try {
      return await request<T>(token, `client_api_keys_${operation}_v1`, {
        p_args,
      });
    } finally {
      // Neither successful results nor refusals belong to a newer session.
      await verify();
    }
  }

  const active: KeySession = {
    rpc,
    signal,
    clientId: owner.clientId,
    queryKey: ["portal-api-keys", owner],
  };
  // Focus and visibility events often arrive together. Server-side sign-out
  // in another tab can change cookies without an auth event.
  let checking = false;
  const recheck = () => {
    if (signal.aborted || checking || document.hidden) return;
    checking = true;
    void verify()
      .catch(end)
      .finally(() => {
        checking = false;
      });
  };
  const {
    data: { subscription },
  } = client.auth.onAuthStateChange((event, session) => {
    if (signal.aborted) return;
    if (event === "SIGNED_OUT" || !matches(session)) return end();
    onChange(active);
    // Run outside Supabase's auth callback, which holds the session lock.
    if (event !== "INITIAL_SESSION") queueMicrotask(recheck);
  });
  window.addEventListener("focus", recheck);
  window.addEventListener("pageshow", recheck);
  document.addEventListener("visibilitychange", recheck);
  return {
    queryKey: active.queryKey,
    close() {
      controller.abort();
      subscription.unsubscribe();
      window.removeEventListener("focus", recheck);
      window.removeEventListener("pageshow", recheck);
      document.removeEventListener("visibilitychange", recheck);
    },
  };
}
