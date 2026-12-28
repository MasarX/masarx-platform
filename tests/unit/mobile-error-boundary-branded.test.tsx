import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  classifyError,
  MobileErrorBoundary,
  resolveMobileErrorFallbackCopy,
  type ErrorCategory,
} from "../../apps/fieldops/src/mobile-error-boundary";
import { getFieldOpsStrings } from "../../apps/fieldops/src/i18n";

test("uses catalog text and active locale RTL styling for the error fallback and retry button", () => {
  const source = readFileSync(join(__dirname, "../../apps/fieldops/App.tsx"), "utf8");
  const fallback = source.match(/<MobileErrorBoundary([\s\S]*?)<\/MobileErrorBoundary>/)?.[1];

  expect(fallback).toContain("resolveMobileErrorFallbackCopy(category, activeErrorBoundaryLocale)");
  expect(fallback).toContain("{copy.title}");
  expect(fallback).toContain("{copy.body}");
  expect(fallback).toContain("{copy.tryAgain}");
  expect(fallback).toContain('writingDirection: "rtl"');
});

test.each<[ErrorCategory, "en" | "ar"]>([
  ["offline", "en"],
  ["permission", "en"],
  ["server", "en"],
  ["unknown", "en"],
  ["offline", "ar"],
  ["permission", "ar"],
  ["server", "ar"],
  ["unknown", "ar"],
])("resolves safe localized EN/AR fallback copy for %s (%s)", (category, locale) => {
  const catalog = getFieldOpsStrings(locale).errorBoundary;
  const copy = resolveMobileErrorFallbackCopy(category, locale);

  expect(copy.locale).toBe(locale);
  expect(copy.isRtl).toBe(locale === "ar");
  expect(copy.tryAgain).toBe(catalog.tryAgain);
  expect(copy.title).toBe(catalog[category].title);
  expect(copy.body).toBe(category === "offline" ? catalog.offline.recoveryHint : catalog[category].body);
  if (category === "server") {
    expect(copy.body).not.toBe(catalog.unknown.body);
  }
});

test.each<[unknown, ErrorCategory]>([
  [new Error("Network unavailable"), "offline"],
  [new Error("Permission denied"), "permission"],
  [new Error("Request returned 503"), "server"],
  ["Fetch failed after a permission check", "offline"],
  [new Error("Unexpected failure"), "unknown"],
  [null, "unknown"],
])("categorizes errors for retry guidance (%#)", (error, category) => {
  expect(classifyError(error)).toBe(category);
});

test("passes the retry action and safe category to a custom fallback", () => {
  const fallback = jest.fn((state: { retry: () => void; category: ErrorCategory }) => "Try again: " + state.category);
  const boundary = new MobileErrorBoundary({ children: "Ready", fallback });
  const error = new Error("Network unavailable");
  boundary.state = MobileErrorBoundary.getDerivedStateFromError(error);

  expect(boundary.render()).toBe("Try again: offline");
  expect(fallback).toHaveBeenCalledWith({ retry: expect.any(Function), category: "offline" });

  const setState = jest.spyOn(boundary, "setState").mockImplementation(() => undefined);
  try {
    fallback.mock.calls[0]![0].retry();
    expect(setState).toHaveBeenCalledWith({ hasError: false, category: "unknown" });
  } finally {
    setState.mockRestore();
  }
});
