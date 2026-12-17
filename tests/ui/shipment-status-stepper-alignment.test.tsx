import { render, screen } from "@testing-library/react";
import {
  ShipmentStatusStepper,
  type ShipmentLifecycleStep,
} from "../../packages/ui/src/shipment-status-stepper";

const DEFAULT_STEP_KEYS = [
  "pending",
  "processing",
  "in_transit",
  "out_for_delivery",
  "delivered",
] as const;

const LOCALE_CASES = [
  {
    locale: "en",
    dir: "ltr",
    expectedLabels: {
      pending: "Pending",
      processing: "Processing",
      in_transit: "In Transit",
      out_for_delivery: "Out for Delivery",
      delivered: "Delivered",
    },
    mixedSteps: [
      { key: "pending", label: "Pending" },
      { key: "out_for_delivery", label: "Out for Delivery Today" },
      { key: "delivered", label: "Delivered" },
    ] satisfies ShipmentLifecycleStep[],
  },
  {
    locale: "ar",
    dir: "rtl",
    expectedLabels: {
      pending: "قيد الانتظار",
      processing: "قيد المعالجة",
      in_transit: "قيد النقل",
      out_for_delivery: "خارج للتسليم",
      delivered: "تم التسليم",
    },
    mixedSteps: [
      { key: "pending", label: "قيد الانتظار" },
      { key: "out_for_delivery", label: "خارج للتسليم إلى العنوان" },
      { key: "delivered", label: "تم التسليم" },
    ] satisfies ShipmentLifecycleStep[],
  },
] as const;

function classTokens(element: Element | null | undefined): string[] {
  return (element?.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
}

function assertTopAlignedStepper(stepKeys: readonly string[], testIdPrefix: string) {
  const stepper = screen.getByTestId(`${testIdPrefix}-status-stepper`);
  const stepRow = stepper.firstElementChild;
  const rowTokens = classTokens(stepRow);

  expect(rowTokens).toEqual(expect.arrayContaining(["flex", "items-start", "justify-between"]));
  expect(rowTokens).not.toContain("items-center");

  stepKeys.forEach((stepKey, index) => {
    const stepWrapper = screen.getByTestId(`${testIdPrefix}-status-step-${stepKey}`);
    const wrapperTokens = classTokens(stepWrapper);

    expect(wrapperTokens).toEqual(expect.arrayContaining(["flex", "flex-1", "items-start"]));
    expect(wrapperTokens).not.toContain("items-center");

    const stepColumn = stepWrapper.firstElementChild;
    const circle = stepColumn?.firstElementChild;
    const circleTokens = classTokens(circle);

    // Circle diameter is h-8 w-8 (2rem / 32px), so its vertical centerline is 1rem (mt-4) from the top.
    expect(circleTokens).toEqual(expect.arrayContaining(["h-8", "w-8", "shrink-0", "rounded-full"]));

    const connectors = Array.from(stepWrapper.children).filter(
      (child) => child.getAttribute("aria-hidden") === "true"
    );

    if (index < stepKeys.length - 1) {
      expect(connectors).toHaveLength(1);
      const connectorTokens = classTokens(connectors[0]);
      // Offset the h-0.5 connector by mt-4 (1rem) and -translate-y-1/2 so it sits on the exact h-8 centerline.
      expect(connectorTokens).toEqual(
        expect.arrayContaining(["mt-4", "-translate-y-1/2", "h-0.5", "flex-1"])
      );
    } else {
      expect(connectors).toHaveLength(0);
    }
  });
}

describe("ShipmentStatusStepper top alignment for wrapped labels (#2491)", () => {
  const originalLocale = process.env.NEXT_PUBLIC_LOCALE;

  afterEach(() => {
    if (originalLocale === undefined) {
      delete process.env.NEXT_PUBLIC_LOCALE;
    } else {
      process.env.NEXT_PUBLIC_LOCALE = originalLocale;
    }
  });

  describe.each(LOCALE_CASES)("$locale ($dir)", ({ locale, dir, expectedLabels, mixedSteps }) => {
    beforeEach(() => {
      process.env.NEXT_PUBLIC_LOCALE = locale;
    });

    it("keeps all step circles top-aligned and connectors centered on the circle centerline", () => {
      render(
        <div dir={dir}>
          <ShipmentStatusStepper status="out_for_delivery" testIdPrefix="stepper" />
        </div>
      );

      for (const stepKey of DEFAULT_STEP_KEYS) {
        expect(screen.getByTestId(`stepper-status-step-${stepKey}`)).toHaveTextContent(
          expectedLabels[stepKey]
        );
      }

      assertTopAlignedStepper(DEFAULT_STEP_KEYS, "stepper");
    });

    it("maintains uniform top alignment when mixing short and wrapped multi-word step labels", () => {
      render(
        <div dir={dir}>
          <ShipmentStatusStepper
            status="out_for_delivery"
            steps={[...mixedSteps]}
            testIdPrefix="mixed"
          />
        </div>
      );

      for (const step of mixedSteps) {
        expect(screen.getByTestId(`mixed-status-step-${step.key}`)).toHaveTextContent(step.label);
      }

      assertTopAlignedStepper(
        mixedSteps.map((step) => step.key),
        "mixed"
      );
    });

    it("keeps every connector visible on phone width when labels wrap (#2577)", () => {
      render(
        <div dir={dir} style={{ width: 326 }}>
          <ShipmentStatusStepper status="in_transit" testIdPrefix="phone" />
        </div>
      );

      // jsdom has no layout, so assert the min-width contract that the 390px browser measurement relies on.
      const connectors = DEFAULT_STEP_KEYS.flatMap((stepKey, index) => {
        const stepWrapper = screen.getByTestId(`phone-status-step-${stepKey}`);
        // Equal slots: a long label cannot grow its step and starve a neighboring connector.
        expect(classTokens(stepWrapper)).toEqual(expect.arrayContaining(["min-w-0", "flex-1"]));
        // The label column yields width to the connector instead of the reverse.
        expect(classTokens(stepWrapper.firstElementChild)).toContain("min-w-0");

        const stepConnectors = Array.from(stepWrapper.children).filter(
          (child) => child.getAttribute("aria-hidden") === "true"
        );
        expect(stepConnectors).toHaveLength(index < DEFAULT_STEP_KEYS.length - 1 ? 1 : 0);
        return stepConnectors;
      });

      expect(connectors).toHaveLength(4);
      for (const connector of connectors) {
        expect(classTokens(connector)).toEqual(
          expect.arrayContaining(["min-w-3", "flex-1", "h-0.5", "mt-4", "-translate-y-1/2"])
        );
        expect(classTokens(connector)).not.toContain("min-w-0");
      }

      assertTopAlignedStepper(DEFAULT_STEP_KEYS, "phone");
    });
  });
});
