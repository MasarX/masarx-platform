import { createUiServerClient } from "@masarx/api/server";
import { screen } from "@testing-library/react";
import { MarketplaceProviderWorkboardPage } from "../../packages/ui/src/marketplace-provider-workboard-page";
import { renderWithIntl } from "./test-utils";

jest.mock("@masarx/api/server", () => ({ createUiServerClient: jest.fn() }));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("../../packages/ui/src/marketplace-action-form", () => ({
  MarketplaceActionForm: () => null,
}));

const start = "2026-12-01T14:00:00Z";
const end = "2026-12-02T16:30:00Z";
const timeZone = "Asia/Riyadh";

test.each(["en", "ar"])("formats complete and incomplete provider windows in %s", async (locale) => {
  const previousLocale = process.env.NEXT_PUBLIC_LOCALE;
  process.env.NEXT_PUBLIC_LOCALE = locale;
  try {
    jest.mocked(createUiServerClient).mockImplementation(() => ({
      me: jest.fn().mockResolvedValue({ timezone: timeZone }),
      marketplaceProviderWorkboard: jest.fn().mockResolvedValue({
        availability_windows: [
          { id: "complete", starts_at: start, ends_at: end },
          { id: "incomplete", ends_at: end },
        ],
      }),
    }) as unknown as ReturnType<typeof createUiServerClient>);

    const node = await MarketplaceProviderWorkboardPage({
      appBasePath: "/portal",
      baseHref: "/portal/marketplace/provider",
      testIdPrefix: "provider-window",
    });
    renderWithIntl(node, { locale });
    const formatter = new Intl.DateTimeFormat(locale, {
      dateStyle: "medium", timeStyle: "short", calendar: "gregory", hour12: true, timeZone,
    });
    const complete = formatter.formatRange(new Date(start), new Date(end));
    const incomplete = formatter.format(new Date(end));
    expect(screen.getByText((_, node) => node?.textContent === complete, { selector: "bdi" })).toBeInTheDocument();
    expect(screen.getByText((_, node) => node?.textContent === incomplete, { selector: "bdi" })).toBeInTheDocument();
  } finally {
    if (previousLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
    else process.env.NEXT_PUBLIC_LOCALE = previousLocale;
  }
});
