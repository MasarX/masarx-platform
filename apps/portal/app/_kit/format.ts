"use client";

import * as React from "react";
import { useLocale, useTranslations } from "next-intl";
import { shipmentTone } from "./status";
import type { Tone } from "./parts";

/** Arabic text with Western digits and the Gregorian calendar, as printed on labels and shown by couriers. */
export function intlLocale(locale: string) {
  return locale.startsWith("ar") ? "ar-SA-u-ca-gregory-nu-latn" : locale;
}

/** The name people use for a zone, such as "Saudi Arabia Time". */
export function timeZoneName(timeZone: string, locale: string) {
  return (
    new Intl.DateTimeFormat(intlLocale(locale), { timeZone, timeZoneName: "shortGeneric" }).formatToParts().find((part) => part.type === "timeZoneName")?.value ??
    timeZone
  );
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Node and browser ICU builds emit different thin/narrow spaces around AM/PM and range dashes
 * (for example U+2009 around "–" or U+202F before AM/PM). Normalize them to ASCII spaces so SSR
 * and client hydration always match while keeping Intl.DateTimeFormat and bidi characters intact.
 */
export function normalizeIntlSpaces(value: string): string {
  return value.replace(/[\u2009\u202f]/g, " ");
}

const TimeZoneContext = React.createContext<string>("UTC");
export const TimeZoneProvider = TimeZoneContext.Provider;
/** The person's own zone, when it is not the organization's. */
const DisplayTimeZoneContext = React.createContext<string | null>(null);
export const DisplayTimeZoneProvider = DisplayTimeZoneContext.Provider;

/**
 * Dates, times, amounts and counts in the person's language. Empty input gives "". Anything with a clock time is in
 * the person's zone. A date alone is a day of the organization, so days and statement periods never shift.
 */
export function useFormat() {
  const locale = intlLocale(useLocale());
  const timeZone = React.useContext(TimeZoneContext);
  const displayTimeZone = React.useContext(DisplayTimeZoneContext) ?? timeZone;
  return React.useMemo(() => {
    const format = (value: unknown, options: Intl.DateTimeFormatOptions) => {
      if (value === null || value === undefined || value === "") return "";
      const dateOnly = typeof value === "string" && DATE_ONLY.test(value);
      const date = new Date(value as string);
      if (Number.isNaN(date.getTime())) return "";
      return normalizeIntlSpaces(
        new Intl.DateTimeFormat(locale, { ...options, timeZone: dateOnly ? "UTC" : options.hour ? displayTimeZone : timeZone }).format(date),
      );
    };
    return {
      date: (value: unknown) => format(value, { day: "numeric", month: "short", year: "numeric" }),
      day: (value: unknown) => format(value, { weekday: "short", day: "numeric", month: "short" }),
      time: (value: unknown) => format(value, { hour: "numeric", minute: "2-digit", hour12: true }),
      dateTime: (value: unknown) => format(value, { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hour12: true }),
      /** A promised window, such as "Sun, Dec 20, 2:00 – 6:00 PM". Empty when either end is missing. */
      window: (start: unknown, end: unknown) => {
        const from = new Date(start ? String(start) : NaN);
        const to = new Date(end ? String(end) : NaN);
        if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return "";
        return normalizeIntlSpaces(
          new Intl.DateTimeFormat(locale, { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hour12: true, timeZone: displayTimeZone }).formatRange(from, to),
        );
      },
      number: (value: unknown) => {
        const amount = Number(value);
        return value === null || value === undefined || value === "" || !Number.isFinite(amount) ? "" : new Intl.NumberFormat(locale).format(amount);
      },
      money: (value: unknown, currency: unknown) => {
        const amount = Number(value);
        if (value === null || value === undefined || value === "" || !Number.isFinite(amount)) return "";
        const code = String(currency ?? "").trim();
        if (!/^[A-Za-z]{3}$/.test(code)) return new Intl.NumberFormat(locale).format(amount);
        return new Intl.NumberFormat(locale, { style: "currency", currency: code.toUpperCase(), currencyDisplay: "code", minimumFractionDigits: Number.isInteger(amount) ? 0 : undefined }).format(amount);
      },
    };
  }, [locale, timeZone, displayTimeZone]);
}

/** Words and tone for a shipment status; an unknown status is shown as readable words, never hidden. */
export function useShipmentStatus() {
  const t = useTranslations("portal.kit.status");
  return React.useCallback(
    (status: unknown): { label: string; tone: Tone } => {
      const key = String(status ?? "").toLowerCase();
      return { label: key && t.has(key) ? t(key) : key.replace(/_/g, " "), tone: shipmentTone(key) };
    },
    [t]
  );
}
