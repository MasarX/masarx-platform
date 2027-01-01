"use client";

import { createUiClient } from "@masarx/api";
import { DeveloperSetup } from "../../../../shared/developer-onboarding/Setup";
import type { Rpc, Scope } from "../../../../shared/developer-onboarding/contract";

const rpc: Rpc = (name, args) => createUiClient().rpc(name, args, { retries: 0 });

export function PortalSetup(props: { actor: string; locale: string; scope: Scope }) {
  return <DeveloperSetup {...props} rpc={rpc} />;
}
