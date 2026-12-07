import * as React from "react";
import { render } from "@testing-library/react";
import { renderTypedCell } from "../../packages/ui/src/table/cell-renderer-dispatch";

const NOW = Date.UTC(2026, 11, 3, 12, 0);

describe.each([
  { locale: "en", expectedDate: "Nov 20, 2026" },
  { locale: "ar", expectedDate: "20 نوفمبر 2026" },
] as const)("renderTypedCell in $locale", ({ locale, expectedDate }) => {
  const originalLocale = process.env.NEXT_PUBLIC_LOCALE;

  beforeEach(() => {
    process.env.NEXT_PUBLIC_LOCALE = locale;
    jest.useFakeTimers({ now: NOW });
  });

  afterEach(() => {
    jest.useRealTimers();
    if (originalLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
    else process.env.NEXT_PUBLIC_LOCALE = originalLocale;
  });

  test.each([null, undefined, ""])(
    "renders empty numeric cell (%p) with the Unicode em-dash and no English literal",
    (emptyValue) => {
      const { container } = render(
        <>
          {renderTypedCell(
            { key: "amount", label: "Amount", renderType: "number" },
            emptyValue,
            { primary: "" },
            false,
            undefined,
            "UTC",
          )}
        </>,
      );
      expect(container.textContent).toBe("\u2014");
      expect(container.textContent).not.toMatch(/[A-Za-z]/);
    },
  );

  test("formats non-empty numbers and dates in the active UI locale without a provider", () => {
    const numberView = render(
      <>
        {renderTypedCell(
          { key: "amount", label: "Amount", renderType: "number" },
          1234.5,
          { primary: "1234.5" },
          false,
          undefined,
          "UTC",
        )}
      </>,
    );
    expect(numberView.container.textContent).toBe(
      (1234.5).toLocaleString(locale, { maximumFractionDigits: 4 }),
    );
    numberView.unmount();

    const dateView = render(
      <>
        {renderTypedCell(
          { key: "scheduled_date", label: "Date", renderType: "date" },
          "2026-11-20",
          { primary: "2026-11-20" },
          false,
          undefined,
          "UTC",
        )}
      </>,
    );
    expect(dateView.container.textContent).toBe(expectedDate);
    if (locale === "ar") {
      expect(dateView.container.textContent).not.toMatch(/[A-Za-z]/);
    }
  });

  test("renders URL, email, UUID, and progress cells safely", () => {
    const url = "https://track.example.test/shipments/1";
    const urlView = render(
      <>{renderTypedCell({ key: "tracking_url", label: "URL", renderType: "text" }, url, { primary: url }, false)}</>,
    );
    expect(urlView.container.textContent).toBe("track.example.test/shipments/1");
    expect(urlView.container.querySelector("span")?.getAttribute("title")).toBe(url);
    urlView.unmount();

    const email = "ops@example.test";
    const emailView = render(
      <>{renderTypedCell({ key: "contact_email", label: "Email", renderType: "text" }, email, { primary: email }, false)}</>,
    );
    expect(emailView.container.textContent).toBe(email);
    expect(emailView.container.querySelector("span")?.getAttribute("title")).toBe(email);
    emailView.unmount();

    const uuid = "12345678-1234-1234-1234-1234567890ab";
    const idView = render(
      <>{renderTypedCell({ key: "shipment_id", label: "ID", renderType: "id" }, uuid, { primary: uuid }, false)}</>,
    );
    expect(idView.container.textContent).toBe("12345678\u2026");
    expect(idView.container.querySelector("span")?.getAttribute("title")).toBe(uuid);
    idView.unmount();

    const progressView = render(
      <>
        {renderTypedCell(
          { key: "route_progress", label: "Progress", renderType: "text" },
          "75",
          { primary: "75" },
          false,
        )}
      </>,
    );
    expect(progressView.container.textContent).toBe("75%");
  });
});
