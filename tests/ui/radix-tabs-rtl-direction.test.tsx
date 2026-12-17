import * as React from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { DirectionProvider } from "../../packages/ui/src/direction";
import { resolveUiDirection } from "../../packages/ui/src/direction-utils";
import {
  Dropdown,
  DropdownContent,
  DropdownItem,
  DropdownTrigger,
} from "../../packages/ui/src/dropdown";
import { HashTabs } from "../../packages/ui/src/hash-tabs";
import { Section } from "../../packages/ui/src/section";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "../../packages/ui/src/tabs";
import { ThemeProvider } from "../../packages/ui/src/theme";

describe("Radix RTL direction inheritance and collapsible Section alignment (#2490)", () => {
  const previousLocale = process.env.NEXT_PUBLIC_LOCALE;
  const previousDir = document.documentElement.getAttribute("dir");

  beforeEach(() => {
    delete process.env.NEXT_PUBLIC_LOCALE;
    document.documentElement.removeAttribute("dir");
    window.location.hash = "";
  });

  afterEach(() => {
    if (previousLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
    else process.env.NEXT_PUBLIC_LOCALE = previousLocale;

    if (previousDir === null) document.documentElement.removeAttribute("dir");
    else document.documentElement.setAttribute("dir", previousDir);
  });

  test("resolveUiDirection maps Arabic locales to rtl and English locales to ltr", () => {
    expect(resolveUiDirection("ar")).toBe("rtl");
    expect(resolveUiDirection("ar-SA")).toBe("rtl");
    expect(resolveUiDirection("en")).toBe("ltr");
    expect(resolveUiDirection("en-US")).toBe("ltr");
  });

  test.each([
    { dir: "rtl" as const, tabLabel: "التفاصيل", panelText: "سجل الشحنة" },
    { dir: "ltr" as const, tabLabel: "Details", panelText: "Shipment history" },
  ])(
    "Tabs root and active tabpanel inherit dir=$dir from DirectionProvider",
    ({ dir, tabLabel, panelText }) => {
      render(
        <DirectionProvider dir={dir}>
          <Tabs defaultValue="details">
            <TabsList>
              <TabsTrigger value="details">{tabLabel}</TabsTrigger>
            </TabsList>
            <TabsContent value="details">
              <div>{panelText}</div>
            </TabsContent>
          </Tabs>
        </DirectionProvider>
      );

      const tablist = screen.getByRole("tablist");
      const tabsRoot = tablist.parentElement;
      const tabpanel = screen.getByRole("tabpanel");

      expect(tabsRoot).not.toBeNull();
      expect(tabsRoot).toHaveAttribute("dir", dir);
      expect(tabpanel.closest("[dir]")).toBe(tabsRoot);
      expect(screen.getByText(panelText).closest("[dir]")).toBe(tabsRoot);
    }
  );

  test("Tabs inherits <html dir> and reacts to live ltr -> rtl flips", async () => {
    document.documentElement.setAttribute("dir", "ltr");

    render(
      <Tabs defaultValue="details">
        <TabsList>
          <TabsTrigger value="details">Details</TabsTrigger>
        </TabsList>
        <TabsContent value="details">Panel body</TabsContent>
      </Tabs>
    );

    const tabsRoot = screen.getByRole("tablist").parentElement;
    expect(tabsRoot).toHaveAttribute("dir", "ltr");

    act(() => {
      document.documentElement.setAttribute("dir", "rtl");
    });

    await waitFor(() => {
      expect(tabsRoot).toHaveAttribute("dir", "rtl");
    });
  });

  test("explicit dir prop on Tabs takes precedence over DirectionProvider and <html dir>", () => {
    document.documentElement.setAttribute("dir", "rtl");

    render(
      <DirectionProvider dir="rtl">
        <Tabs defaultValue="details" dir="ltr">
          <TabsList>
            <TabsTrigger value="details">Details</TabsTrigger>
          </TabsList>
          <TabsContent value="details">Panel body</TabsContent>
        </Tabs>
      </DirectionProvider>
    );

    const tabsRoot = screen.getByRole("tablist").parentElement;
    expect(tabsRoot).toHaveAttribute("dir", "ltr");
  });

  test("HashTabs inherits RTL direction in Arabic", () => {
    render(
      <DirectionProvider dir="rtl">
        <HashTabs defaultValue="overview">
          <TabsList>
            <TabsTrigger value="overview">نظرة عامة</TabsTrigger>
          </TabsList>
          <TabsContent value="overview">محتوى عربي</TabsContent>
        </HashTabs>
      </DirectionProvider>
    );

    const tabsRoot = screen.getByRole("tablist").parentElement;
    expect(tabsRoot).toHaveAttribute("dir", "rtl");
    expect(screen.getByRole("tabpanel").closest("[dir]")).toBe(tabsRoot);
  });

  test.each(["rtl", "ltr"] as const)(
    "Dropdown portaled menu content inherits dir=%s from DirectionProvider",
    (dir) => {
      render(
        <DirectionProvider dir={dir}>
          <Dropdown open>
            <DropdownTrigger asChild>
              <button type="button">Menu</button>
            </DropdownTrigger>
            <DropdownContent>
              <DropdownItem>Action</DropdownItem>
            </DropdownContent>
          </Dropdown>
        </DirectionProvider>
      );

      expect(screen.getByRole("menu")).toHaveAttribute("dir", dir);
    }
  );

  test("ThemeProvider dir='rtl' preserves dir='rtl' across SSR and hydration with zero recoverable errors", async () => {
    const ui = (
      <ThemeProvider dir="rtl">
        <Tabs defaultValue="details">
          <TabsList>
            <TabsTrigger value="details">التفاصيل</TabsTrigger>
          </TabsList>
          <TabsContent value="details">بيانات الشحنة</TabsContent>
        </Tabs>
      </ThemeProvider>
    );

    const container = document.createElement("div");
    container.innerHTML = renderToString(ui);
    document.body.append(container);

    const ssrTablist = container.querySelector('[role="tablist"]');
    expect(ssrTablist?.parentElement).toHaveAttribute("dir", "rtl");

    const recoverableErrors: unknown[] = [];
    let root: Root | undefined;

    try {
      await act(async () => {
        root = hydrateRoot(container, ui, {
          onRecoverableError: (error) => {
            recoverableErrors.push(error);
          },
        });
      });

      expect(recoverableErrors).toEqual([]);
      const hydratedTablist = container.querySelector('[role="tablist"]');
      expect(hydratedTablist?.parentElement).toHaveAttribute("dir", "rtl");
    } finally {
      await act(async () => {
        root?.unmount();
      });
      container.remove();
    }
  });

  test.each(["panel", "plain"] as const)(
    "collapsible Section summary (%s) uses logical text-start instead of physical text-left",
    (variant) => {
      render(
        <Section
          title="سجل الشحنة"
          collapsible
          variant={variant}
          testId={`shipment-history-${variant}`}
        >
          <p>تفاصيل التتبع</p>
        </Section>
      );

      const summary = screen.getByTestId(`shipment-history-${variant}-summary`);
      expect(summary.className).toContain("text-start");
      expect(summary.className).not.toContain("text-left");
    }
  );
});
