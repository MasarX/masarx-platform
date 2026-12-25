import { MOBILE_V2_MORE_SUPPORT_ACTIONS } from "../../../apps/fieldops/src/mobile-v2-more-actions";

describe("Mobile V2 More support actions", () => {
  test("lists dispatch contact first and keeps incident reporting before diagnostics and sign-out", () => {
    expect(MOBILE_V2_MORE_SUPPORT_ACTIONS.map((action) => action.id)).toEqual([
      "inbox",
      "message-dispatch",
      "report-incident",
      "diagnostics",
      "sign-out",
    ]);
    expect(MOBILE_V2_MORE_SUPPORT_ACTIONS[2]).toMatchObject({
      label: "Report a problem",
      accessibilityLabel: "Report a problem",
      icon: "alert",
    });
  });
});
