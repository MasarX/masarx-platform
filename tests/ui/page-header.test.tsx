import { render, screen } from "@testing-library/react";
import { PageHeader } from "../../packages/ui/src/page-header";

describe("PageHeader", () => {
  test("renders eyebrow with full-opacity semantic accent color for WCAG 2.2 AA contrast", () => {
    render(
      <PageHeader
        eyebrow="Operations / Pickup"
        title="Pickup requests"
        description="Manage pickup requests."
      />
    );

    const eyebrow = screen.getByText("Operations / Pickup");
    expect(eyebrow).toHaveClass("text-ui-accent");
    expect(eyebrow.className).not.toMatch(/text-ui-accent\/\d+/);
  });
});
