import { findCapabilityLabel } from "@masarx/config";
import { formatCapabilityDenied, formatUiError } from "../../packages/ui/src/utils";

// #2319: the shared denial notice names the permission by its catalog label, or leaves it out; a dotted
// capability key never reaches the text in English or Arabic. Expected text is written by hand.
// On origin/main the notice is "Capability denied: shipments.write", so every row below fails there.
const DOTTED_KEY = /[a-z0-9_]+\.[a-z0-9_*]+/i;

// The shape postgrest-js returns for a refused RPC: a plain object, not an Error instance.
const postgrestRefusal = (key: string) => ({
  code: "P0001",
  message: `Capability denied: ${key}`,
  details: null,
  hint: null,
});

const rows = [
  {
    locale: "en",
    labelled: "You do not have the shipment update permission. Ask your organization admin for access.",
    keyFree: "You do not have permission for this action. Ask your organization admin for access.",
    label: "shipment update",
  },
  {
    locale: "ar",
    labelled: "ليس لديك إذن تحديث الشحنات. اطلب الوصول من مسؤول مؤسستك.",
    keyFree: "ليس لديك إذن لهذا الإجراء. اطلب الوصول من مسؤول مؤسستك.",
    label: "تحديث الشحنات",
  },
] as const;

const previousLocale = process.env.NEXT_PUBLIC_LOCALE;
afterEach(() => {
  if (previousLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
  else process.env.NEXT_PUBLIC_LOCALE = previousLocale;
});

describe.each(rows)("capability denial notice in $locale", ({ locale, labelled, keyFree, label }) => {
  beforeEach(() => {
    process.env.NEXT_PUBLIC_LOCALE = locale;
  });

  test("a capability with a catalog label is named by that label", () => {
    const notice = formatCapabilityDenied("shipments.write", "fallback");
    expect(notice).toBe(labelled);
    expect(notice).not.toMatch(DOTTED_KEY);
  });

  test("a capability without a catalog label gets the key-free sentence", () => {
    for (const key of ["settings.request.write", "synthetic_area.read"]) {
      const notice = formatCapabilityDenied(key, "fallback");
      expect(notice).toBe(keyFree);
      expect(notice).not.toMatch(DOTTED_KEY);
    }
    expect(formatCapabilityDenied(null, "fallback")).toBe(keyFree);
  });

  test("a server refusal carrying a key goes through the same notice", () => {
    expect(formatUiError(postgrestRefusal("shipments.write"), "fallback")).toBe(labelled);
    const unlabelled = formatUiError(postgrestRefusal("synthetic_area.read"), "fallback");
    expect(unlabelled).toBe(keyFree);
    expect(unlabelled).not.toMatch(DOTTED_KEY);
  });

  test("the shared label lookup reads the same catalog label and none for an unlabelled key", () => {
    expect(findCapabilityLabel("shipments.write", locale)).toBe(label);
    expect(findCapabilityLabel("Shipments.Write", `${locale}-XX`)).toBe(label);
    expect(findCapabilityLabel("synthetic_area.read", locale)).toBeNull();
    expect(findCapabilityLabel("settings.request.write", locale)).toBeNull();
    expect(findCapabilityLabel("__proto__.constructor", locale)).toBeNull();
    expect(findCapabilityLabel(null, locale)).toBeNull();
  });
});
