/** @jest-environment jsdom */
import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";

import {
  MobileV2SupervisorScreen,
  type MobileV2SupervisorItem,
  type MobileV2SupervisorScreenProps,
} from "../../../apps/fieldops/src/mobile-v2-supervisor-screen";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => ({
  ...jest.requireActual("react-native-web"),
  BackHandler: { addEventListener: () => ({ remove: () => undefined }) },
}));
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
jest.mock("react-native-svg", () => {
  const web = jest.requireActual<{ unstable_createElement: (type: string, props: object) => unknown }>("react-native-web");
  const Shape = () => null;
  return {
    __esModule: true,
    default: (props: object) => web.unstable_createElement("svg", props),
    Circle: Shape,
    Defs: Shape,
    G: Shape,
    Path: Shape,
    Pattern: Shape,
    Rect: Shape,
    Text: Shape,
  };
});
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
jest.mock("../../../apps/fieldops/src/mobile-reduced-motion", () => ({
  useReducedMotion: () => true,
}));

const now = 1_800_000_000_000;
const item: MobileV2SupervisorItem = {
  id: "incident:10000000-0000-4000-8000-000000000001",
  kind: "incident",
  driver: "Fixture driver",
  ref: "INC-fixture",
  atMs: now - 120_000,
  detail: "Fixture incident",
};
const fixture: MobileV2SupervisorScreenProps = {
  theme: MOBILE_V2_THEMES.hivis,
  supervisorName: "Fixture supervisor",
  activeId: item.id,
  queue: [item],
  forceLayout: "stack",
};

test.each([
  ["en-SA", "Approve", "approve", "Reason (required)", "Save decision", "Approval saved."],
  ["en-SA", "Reject", "reject", "Reason (required)", "Save decision", "Rejection saved."],
  ["ar-SA", "طلب توضيح", "clarify", "السبب (مطلوب)", "حفظ القرار", "تم حفظ قرار طلب التوضيح."],
] as const)("records the selected decision in %s using %s", async (locale, actionLabel, action, reasonLabel, saveLabel, result) => {
  const onDecide = jest.fn().mockResolvedValue(true);
  const props = { ...fixture, locale, onDecide };
  const { rerender } = render(React.createElement(MobileV2SupervisorScreen, props));

  fireEvent.click(screen.getByRole("button", { name: actionLabel }));
  const submit = screen.getByRole("button", { name: saveLabel });
  fireEvent.change(screen.getByLabelText(reasonLabel), { target: { value: "  " } });
  expect(submit.getAttribute("aria-disabled")).toBe("true");
  expect(onDecide).not.toHaveBeenCalled();

  fireEvent.change(screen.getByLabelText(reasonLabel), { target: { value: "  Reviewed the incident  " } });
  fireEvent.click(submit);
  expect(onDecide).toHaveBeenCalledTimes(1);
  expect(onDecide).toHaveBeenCalledWith(item.id, action, "Reviewed the incident");
  expect(await screen.findByText(result)).toBeTruthy();

  rerender(React.createElement(MobileV2SupervisorScreen, { ...props, queue: [] }));
  expect(screen.queryByRole("button", { name: actionLabel })).toBeNull();
  expect(screen.getByText(result)).toBeTruthy();
});

test("retains the reason on a failed write and offers a refresh after a saved decision", async () => {
  const onDecide = jest.fn().mockRejectedValueOnce(new Error("write failed")).mockResolvedValueOnce(false);
  const onRefresh = jest.fn();
  render(React.createElement(MobileV2SupervisorScreen, { ...fixture, onDecide, onRefresh }));

  fireEvent.click(screen.getByRole("button", { name: "Approve" }));
  const reason = screen.getByLabelText<HTMLInputElement>("Reason (required)");
  fireEvent.change(reason, { target: { value: "Reviewed" } });
  fireEvent.click(screen.getByRole("button", { name: "Save decision" }));

  expect(await screen.findByText(/unable to confirm the decision/i)).toBeTruthy();
  expect(reason.value).toBe("Reviewed");
  expect(screen.queryByText("Approval saved.")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Save decision" }));
  expect(await screen.findByText(/approval saved.*queue could not be refreshed/i)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Refresh queue" }));
  expect(onRefresh).toHaveBeenCalledTimes(1);
});

test("formats the queue age with Arabic-Indic digits", () => {
  const clock = jest.spyOn(Date, "now").mockReturnValue(now);
  try {
    render(React.createElement(MobileV2SupervisorScreen, { ...fixture, locale: "ar-SA" }));
    expect(screen.getAllByText("٢ د")).toHaveLength(2);
  } finally {
    clock.mockRestore();
  }
});
