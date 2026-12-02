import { render, screen } from "@testing-library/react";
import arMessages from "../../packages/config/messages/ar.json";
import { ScopeSelector } from "../../packages/ui/src/label-designer/scope-selector";

jest.mock("@masarx/config", () => ({
  ...jest.requireActual("@masarx/config"),
  getPublicConfig: () => ({ locale: "ar" }),
}));

test("the Arabic label scope selector renders five catalog messages without bidi controls", () => {
  render(
    <div lang="ar" dir="rtl">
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
      const text = screen.getByText(expected).textContent;
      expect(text).toBe(expected);
      return text;
    });

  expect(rendered.filter((text) => text && /\p{Bidi_Control}/u.test(text))).toEqual([]);
});
