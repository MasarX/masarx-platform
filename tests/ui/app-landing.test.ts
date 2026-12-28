import type { UiNavigation } from "@masarx/api";
import { pointAppHomeNavigationAt, resolveAppLandingHref } from "../../packages/ui/src/app-landing";

const config = {
  landing: {
    portal: [{ user_types: ["sender_user"], path: "/resources/shipments" }],
  },
};

test("resolves a configured Portal landing with its base path", () => {
  expect(resolveAppLandingHref(config, {
    appKey: "portal",
    appBasePath: "/portal",
    userType: "sender_user",
    dashboardPath: "/overview",
  })).toBe("/portal/resources/shipments");
});

test.each(["/", "/signin", "/auth/sign-out", "/api/health", "/overview", "/resources//shipments", "/resources/../help"])(
  "rejects reserved or unsafe landing %s",
  (path) => {
    expect(resolveAppLandingHref({ landing: { portal: [{ user_types: ["sender_user"], path }] } }, {
      appKey: "portal",
      appBasePath: "/portal",
      userType: "sender_user",
      dashboardPath: "/overview",
    })).toBeNull();
  },
);

test("repoints only home navigation items to the dashboard", () => {
  const navigation: UiNavigation = {
    app: "portal",
    sections: [{ id: "home", label: "Home", items: [
      { id: "overview", label: "Overview", href: "/portal" },
      { id: "shipments", label: "Shipments", href: "/portal/resources/shipments" },
    ] }],
  };
  const result = pointAppHomeNavigationAt(navigation, { appBasePath: "/portal", dashboardPath: "/overview" });
  expect(result.sections[0]?.items.map((item) => item.href)).toEqual([
    "/portal/overview",
    "/portal/resources/shipments",
  ]);
});
