"use client";

import * as React from "react";
import dynamic from "next/dynamic";

export type ClientMessagesProps = { locale: string; now: Date; timeZone: string; children: React.ReactNode };

// The text comes from a script file the browser keeps, not again inside every page.
const English = dynamic(() => import("./messages-en"));
const Arabic = dynamic(() => import("./messages-ar"));

export function ClientMessages(props: ClientMessagesProps) {
  return props.locale.toLowerCase().split("-")[0] === "ar" ? <Arabic {...props} /> : <English {...props} />;
}
