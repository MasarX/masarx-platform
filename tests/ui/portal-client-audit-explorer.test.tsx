import { screen } from "@testing-library/react";
import { AuditExplorer } from "../../apps/portal/app/audit/_parts/audit-explorer";
import { nextPage } from "../../apps/portal/app/audit/query";
import { renderPortal } from "./portal-test-utils";

test.each(["", "/portal"])(
  "audit pagination preserves the mount '%s', filters and cursor",
  async (basePath) => {
    const filters = { q: "A&B", action: "delivery.created" };
    const cursor = {
      created_at: "2026-12-30T20:15:00.123456+03:00",
      id: "abcdafff-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    };
    await renderPortal(
      <AuditExplorer
        rows={[]}
        filters={filters}
        options={{}}
        error={false}
        nextHref={nextPage(filters, cursor)}
      />,
      { basePath },
    );
    expect(screen.getByRole("link", { name: "Next page" })).toHaveAttribute(
      "href",
      `${basePath}/audit?q=A%26B&action=delivery.created&before_at=2026-12-30T20%3A15%3A00.123456%2B03%3A00&before_id=${cursor.id}`,
    );
  },
);
