import { getUiDefaults } from "@masarx/config";
import { render, screen } from "@testing-library/react";
import { resolveLocaleDir } from "../../apps/shared/i18n/direction";
import arMessages from "../../packages/config/messages/ar.json";
import { ScopeSelector } from "../../packages/ui/src/label-designer/scope-selector";

jest.mock("@masarx/config", () => ({
  ...jest.requireActual("@masarx/config"),
  getPublicConfig: () => ({ locale: "ar" }),
}));

test("the Arabic label scope selector renders five catalog messages without bidi controls", () => {
  const locale = "ar";
  render(
    <div lang={locale} dir={resolveLocaleDir(locale, getUiDefaults().rtlLocales)}>
      <ScopeSelector
        prefix="label"
        scopeOptions={[]}
        selectedScopeKey=""
        organizationId=""
        scopeLoading
        onScopeChange={jest.fn()}
      />
    </div>
  );

  const catalog = arMessages.ui.labelDesigner.scope;
  const rendered = (["title", "description", "activeScope", "organization", "loading"] as const)
    .map((key) => {
      const expected = catalog[key];
      const message = screen.getByText(expected);
      expect(message.closest("[dir]")).toHaveAttribute("dir", "rtl");
      const text = message.textContent;
      expect(text).toBe(expected);
      return text;
    });

  expect(rendered.filter((text) => text && /\p{Bidi_Control}/u.test(text))).toEqual([]);
});
