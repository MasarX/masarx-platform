"use client";

import * as React from "react";
import { NextIntlClientProvider } from "next-intl";
import { messages } from "../../i18n/en";
import type { ClientMessagesProps } from "./messages-client";

export default function EnglishMessages(props: ClientMessagesProps) {
  return <NextIntlClientProvider {...props} messages={messages} />;
}
