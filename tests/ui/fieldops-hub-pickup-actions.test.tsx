import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { formatFieldOpsTemplate, getStrings } from "../../apps/fieldops/src/i18n";
import { formatMobileV2CurrencyCompact, formatMobileV2Number } from "../../apps/fieldops/src/mobile-v2-ops-helpers";
import {
  MobileV2HubPickupScreen,
  type MobileV2HubPickupQueueItem,
} from "../../apps/fieldops/src/mobile-v2-hub-pickup-screen";
import { MOBILE_V2_THEMES } from "../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"), { virtual: true });
jest.mock("react-native-svg", () => {
  const Stub = () => null;
  return { __esModule: true, default: Stub, Path: Stub, Circle: Stub, Rect: Stub };
}, { virtual: true });

const pickup = {
  id: "pickup",
  customer: "Fixture recipient",
  phone: "••••",
  parcels: 1,
  codSar: 25,
  heldDays: 1,
  priority: "normal",
} satisfies MobileV2HubPickupQueueItem;

describe.each(["en", "ar"] as const)("hub pickup desk in %s", (locale) => {
  const strings = getStrings(locale).hubPickup;
  const copy = getStrings(locale).hubPickupScreen;
  const parcels = formatFieldOpsTemplate(copy.parcelCountOne, { count: formatMobileV2Number(pickup.parcels, locale) }, locale);
  const releaseLabel = formatFieldOpsTemplate(copy.releaseParcelsA11y, { parcels }, locale);
  const collectLabel = formatFieldOpsTemplate(
    copy.collectCodA11y,
    { amount: formatMobileV2CurrencyCompact(pickup.codSar, "SAR", { locale }) },
    locale,
  );
  const button = (name: string) => screen.getByRole("button", { name });
  const findButton = (name: string) => screen.queryByRole("button", { name });

  function desk(queue: readonly MobileV2HubPickupQueueItem[], onRetryCode = jest.fn()) {
    return (
      <MobileV2HubPickupScreen
        locale={locale}
        theme={MOBILE_V2_THEMES.light}
        queue={queue}
        activeId={pickup.id}
        otp=""
        onSelect={jest.fn()}
        onOtpChange={jest.fn()}
        onRetryCode={onRetryCode}
        onCollectCod={jest.fn()}
        onRelease={jest.fn()}
      />
    );
  }

  test("counter staff see collect, code entry, release and the server's send action", () => {
    const onSend = jest.fn();
    const ready = { ...pickup, hasReleasePermission: true, canRelease: true, codeReissueDispatchId: "dispatch" };
    const { rerender } = render(desk([ready], onSend));
    expect(screen.getByRole("textbox", { name: copy.otpInputA11y })).toHaveProperty("readOnly", false);
    expect(button(collectLabel)).not.toHaveAttribute("aria-disabled", "true");
    expect(button(releaseLabel)).not.toHaveAttribute("aria-disabled", "true");
    expect(screen.getByText(strings.codeNotReceived)).toBeInTheDocument();
    fireEvent.click(button(strings.reissueCode));
    expect(onSend).toHaveBeenCalledWith(ready);

    const failed = { ...pickup, hasReleasePermission: true, canRetryCode: true, codeIssue: "dispatch_failed" } as const;
    rerender(desk([failed], onSend));
    expect(screen.getByRole("textbox", { name: copy.otpInputA11y })).toHaveProperty("readOnly", true);
    expect(screen.queryByText(strings.askDeskToSendCode)).not.toBeInTheDocument();
    fireEvent.click(button(strings.retryCode));
    expect(onSend).toHaveBeenLastCalledWith(failed);

    rerender(desk([{ ...pickup, hasReleasePermission: true, codeIssue: "code_locked" }], onSend));
    expect(screen.getByText(strings.codeIssues.code_locked)).toBeInTheDocument();
    expect(findButton(strings.recoverCode)).not.toBeInTheDocument();
  });

  test("supervisors can recover a locked code and see desk referrals for counter-only actions", () => {
    const recover = jest.fn();
    const locked = { ...pickup, codeIssue: "code_locked", codeRecoveryChallengeId: "challenge" } as const;
    const { rerender } = render(desk([locked], recover));
    expect(screen.getByText(strings.verifyRecipientBeforeRecovery)).toBeInTheDocument();
    fireEvent.click(button(strings.recoverCode));
    expect(recover).toHaveBeenCalledWith(locked);
    expect(screen.queryByLabelText(copy.otpInputA11y)).not.toBeInTheDocument();
    expect(findButton(collectLabel)).not.toBeInTheDocument();
    expect(findButton(releaseLabel)).not.toBeInTheDocument();

    for (const codeIssue of [
      "dispatch_failed", "intake_actor_not_authorized", "code_reissue_required", "recipient_phone_invalid", "code_expired",
    ] as const) {
      rerender(desk([{ ...pickup, codeIssue }]));
      expect(screen.getByText(strings.codeIssues[codeIssue])).toBeInTheDocument();
      expect(screen.getByText(strings.askDeskToSendCode)).toBeInTheDocument();
      expect(screen.getAllByRole("button")).toHaveLength(1);
    }

    rerender(desk([pickup]));
    expect(screen.getByText(strings.askDeskToRelease)).toBeInTheDocument();
    expect(screen.getAllByRole("button")).toHaveLength(1);
  });

  test("staff with neither action grant see no pickup controls", () => {
    const { rerender } = render(desk([{ ...pickup, codeIssue: "code_locked" }]));
    expect(screen.getByText(strings.codeIssues.code_locked)).toBeInTheDocument();
    expect(screen.getAllByRole("button")).toHaveLength(1);

    rerender(desk([]));
    expect(screen.getByText(copy.emptyTitle)).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });
});
