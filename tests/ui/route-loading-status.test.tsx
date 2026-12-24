import { render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import ar from "../../packages/config/messages/ar.json";
import en from "../../packages/config/messages/en.json";
import { RouteLoadingPage } from "../../packages/ui/src/route-loading-page";

const originalLocale = process.env.NEXT_PUBLIC_LOCALE;

afterEach(() => {
  if (originalLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
  else process.env.NEXT_PUBLIC_LOCALE = originalLocale;
});

test.each([
  { locale: "en", messages: en, configured: "ar" },
  { locale: "ar-SA", messages: ar, configured: "en" },
])("shows one visible route status in the provider language ($locale)", ({ locale, messages, configured }) => {
  process.env.NEXT_PUBLIC_LOCALE = configured;
  const { container } = render(
    <NextIntlClientProvider locale={locale} messages={messages}>
      <RouteLoadingPage />
    </NextIntlClientProvider>
  );

  const status = screen.getByRole("status");
  const message = screen.getByText(messages.ui.skeleton.loading);
  expect(status).toContainElement(message);
  expect(message).toBeVisible();
  expect(message.closest('[aria-hidden="true"], [aria-busy="true"], .sr-only')).toBeNull();
  expect(container.querySelectorAll('[role="status"], [role="alert"], [aria-live]')).toHaveLength(1);
  expect(status).toHaveAttribute("aria-live", "polite");
  expect(status).not.toHaveAttribute("aria-label");
  for (const skeleton of status.querySelectorAll(".ui-shimmer")) {
    expect(skeleton).toHaveAttribute("aria-hidden", "true");
  }
});

test("uses the configured language without an intl provider", () => {
  process.env.NEXT_PUBLIC_LOCALE = "ar-AE";
  render(<RouteLoadingPage />);
  expect(screen.getByRole("status")).toHaveTextContent(ar.ui.skeleton.loading);
});
