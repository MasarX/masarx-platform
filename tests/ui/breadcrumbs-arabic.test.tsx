import * as React from "react";
import { render, screen } from "@testing-library/react";
import { Breadcrumbs } from "../../packages/ui/src/breadcrumbs";

let mockLocale = "en";
jest.mock("@masarx/config", () => ({ ...jest.requireActual("@masarx/config"), getPublicConfig: () => ({ locale: mockLocale }) }));
jest.mock("next/navigation", () => ({ usePathname: () => "/ops/shipments/SHP-1001" }));

const sections = [{ id: "ops", label: "Shipments", items: [{ id: "shipments", label: "Shipments", href: "/ops/shipments" }] }];
const renderTrail = () => render(<Breadcrumbs appBasePath="" navigationSections={sections} />);
const separators = (nav: HTMLElement) => Array.from(nav.querySelectorAll('[aria-hidden="true"]'));
const expectHiddenUnmirroredSlashes = (nav: HTMLElement) => {
  const slashes = Array.from(nav.querySelectorAll("li > span")).filter((span) => span.textContent?.trim() === "/");
  expect(slashes).toHaveLength(2);
  for (const slash of slashes) {
    expect(slash).toHaveAttribute("aria-hidden", "true");
    expect(slash.className).not.toMatch(/scale-x/);
  }
};

describe("Breadcrumbs copy and direction", () => {
  afterEach(() => {
    mockLocale = "en";
  });

  test("names the trail and its home link in Arabic, keeps the separator an unmirrored hidden slash and keeps record ids in their own direction", () => {
    mockLocale = "ar";
    renderTrail();
    const nav = screen.getByRole("navigation", { name: "مسار التنقل" });
    expect(screen.getByRole("link", { name: "الرئيسية" })).toBeInTheDocument();
    expectHiddenUnmirroredSlashes(nav);
    expect(screen.getByText("SHP-1001")).toHaveAttribute("dir", "auto");
  });

  test("keeps the English copy and separator unchanged", () => {
    renderTrail();
    const nav = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(screen.getByRole("link", { name: "Home" })).toBeInTheDocument();
    expect(separators(nav).map((separator) => separator.textContent?.trim())).toEqual(["/", "/"]);
    expectHiddenUnmirroredSlashes(nav);
  });
});
