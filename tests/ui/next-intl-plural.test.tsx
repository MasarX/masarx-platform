import { renderHook } from "@testing-library/react";
import { createTranslator, NextIntlClientProvider, useTranslations } from "next-intl";
import arMessages from "../../packages/config/messages/ar.json";
import enMessages from "../../packages/config/messages/en.json";

const namespace = "ui.pickupWaves.ledger";

test("formats all six Arabic shipment plurals and keeps English one and other", () => {
  const arabic = createTranslator({ locale: "ar", messages: arMessages, namespace });
  const english = createTranslator({ locale: "en", messages: enMessages, namespace });
  const { result } = renderHook(() => useTranslations(namespace), {
    wrapper: ({ children }) => (
      <NextIntlClientProvider locale="ar" messages={arMessages}>
        {children}
      </NextIntlClientProvider>
    ),
  });

  const counts = [0, 1, 2, 3, 11, 100];
  const arabicNumber = new Intl.NumberFormat("ar");
  const expectedArabic = [
    "\u200fلا شحنات",
    "\u200fشحنة واحدة",
    "\u200fشحنتان",
    `\u200f${arabicNumber.format(3)} شحنات`,
    `\u200f${arabicNumber.format(11)} شحنة`,
    `\u200f${arabicNumber.format(100)} شحنة`,
  ];

  expect(counts.map((count) => arabic("shipmentCount", { count }))).toEqual(expectedArabic);
  expect(counts.map((count) => result.current("shipmentCount", { count }))).toEqual(expectedArabic);
  expect([1, 2].map((count) => english("shipmentCount", { count }))).toEqual([
    "1 shipment",
    "2 shipments",
  ]);

  // The catalog uses the same wording for many and other, so check the categories separately.
  const category = createTranslator({
    locale: "ar",
    messages: { count: "{n, plural, zero {zero} one {one} two {two} few {few} many {many} other {other}}" },
  });
  expect(counts.map((n) => category("count", { n }))).toEqual([
    "zero", "one", "two", "few", "many", "other",
  ]);
});
