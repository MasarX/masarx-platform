import type { Preview } from "@storybook/react";
import { NextIntlClientProvider, type AbstractIntlMessages } from "next-intl";
import { resolveUiMessages } from "@masarx/config";
import "./storybook.css";

const messages = resolveUiMessages("en") as AbstractIntlMessages;

const preview: Preview = {
  decorators: [
    (Story) => (
      <NextIntlClientProvider locale="en" messages={messages}>
        <Story />
      </NextIntlClientProvider>
    )
  ],
  parameters: {
    controls: {
      matchers: {
        color: /(background|color)$/i,
        date: /Date$/i
      }
    }
  }
};

export default preview;
