import * as React from "react";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Navigation, type NavigationItem } from "../../packages/ui/src/navigation";
import { renderWithIntl } from "./test-utils";

jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children, ...props }: { href: string; children: React.ReactNode }) =>
    React.createElement("a", { href, ...props }, children),
}));

const sections = [
  {
    id: "operations",
    label: "Operations",
    items: [{ id: "shipments", label: "Shipments", href: "/shipments" }],
  },
];

function RenderCountHarness({ onLabelRender }: { onLabelRender: (item: NavigationItem) => void }) {
  const [tick, setTick] = React.useState(0);
  const renderLabel = React.useCallback(
    (item: NavigationItem) => {
      onLabelRender(item);
      return item.label;
    },
    [onLabelRender],
  );

  return (
    <>
      <button type="button" onClick={() => setTick((value) => value + 1)}>
        Refresh {tick}
      </button>
      <Navigation sections={sections} renderLabel={renderLabel} />
    </>
  );
}

test("memoized navigation rows do not rerender for unrelated parent updates", async () => {
  const user = userEvent.setup();
  const onLabelRender = jest.fn();
  renderWithIntl(<RenderCountHarness onLabelRender={onLabelRender} />);

  expect(onLabelRender).toHaveBeenCalledTimes(1);
  await user.click(screen.getByRole("button", { name: "Refresh 0" }));
  expect(onLabelRender).toHaveBeenCalledTimes(1);
});
