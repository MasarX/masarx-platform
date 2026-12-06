/** @jest-environment jsdom */
// #985: FieldOps V2 contactless customer signing in the proof wizard.
// Covers shared contract reuse, EN + AR/RTL rendering, eligible deliveries
// (availability -> mint -> QR/share -> confirmation), ineligible deliveries,
// error/unavailable degradation without leaking server codes or tokens,
// 14-minute expiry, and stop-scope isolation. Synthetic fixtures only.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { AR_STRINGS, EN_STRINGS, getStrings, resolveLocaleCode } from "../../../apps/fieldops/src/i18n";
import {
  CONTACTLESS_SIGNING_LINK_TTL_MS,
  buildContactlessSigningScope,
  hasContactlessSigningResult,
  resolveContactlessSigningTaskId,
  selectContactlessSigningTaskId,
  useContactlessSigning,
  type ContactlessSigningRpcClient,
} from "../../../apps/fieldops/src/mobile-contactless-signing";
import { MOBILE_V2_POD_DEFAULT_POLICY, type MobileV2PodMethod } from "../../../apps/fieldops/src/mobile-v2-pod-policy";
import { MobileV2PodScreen } from "../../../apps/fieldops/src/mobile-v2-pod-screen";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { scanSource } = require("../../../scripts/tooling/i18n-literal-guard");

jest.mock("react-native", () => jest.requireActual("react-native-web"));
jest.mock(
  require.resolve("react", {
    paths: [
      require("node:path").resolve(__dirname, "../../../apps/fieldops"),
      require("node:path").resolve(__dirname, "../../.."),
    ],
  }),
  () => jest.requireActual("react"),
);
jest.mock(
  require.resolve("expo-camera", {
    paths: [
      require("node:path").resolve(__dirname, "../../../apps/fieldops/src"),
      require("node:path").resolve(__dirname, "../../.."),
    ],
  }),
  () => ({
    CameraView: () => null,
    useCameraPermissions: () => [{ granted: true }, jest.fn().mockResolvedValue({ granted: true })],
  }),
);
jest.mock("react-native-svg", () => {
  const react = jest.requireActual<typeof import("react")>("react");
  const Svg = ({
    children,
    accessibilityLabel,
    accessibilityRole,
    viewBox,
    width,
    height,
  }: Record<string, unknown>) =>
    react.createElement(
      "svg",
      {
        role: accessibilityRole === "image" ? "img" : undefined,
        "aria-label": accessibilityLabel,
        viewBox,
        width,
        height,
      },
      children as React.ReactNode,
    );
  const Path = ({ d, fill }: Record<string, unknown>) => react.createElement("path", { d, fill });
  const Rect = ({ width, height, fill }: Record<string, unknown>) =>
    react.createElement("rect", { width, height, fill });
  const Circle = () => null;
  return { __esModule: true, default: Svg, Path, Rect, Circle };
});

const USER_ID = "00000000-0000-4000-8000-000000000985";
const TENANT_ID = "00000000-0000-4000-8000-000000000101";
const STOP_ID = "00000000-0000-4000-8000-000000000202";
const TASK_ID = "00000000-0000-4000-8000-000000000303";
const SECOND_TASK_ID = "00000000-0000-4000-8000-000000000404";
const SIGNING_ORIGIN = "https://portal.example/delivery-signing#token=";
const SYNTHETIC_TOKEN_A = "a".repeat(64);
const SYNTHETIC_TOKEN_B = "b".repeat(64);
const SYNTHETIC_URL_A = `${SIGNING_ORIGIN}${SYNTHETIC_TOKEN_A}`;
const SYNTHETIC_URL_B = `${SIGNING_ORIGIN}${SYNTHETIC_TOKEN_B}`;
const ARABIC_SCRIPT = /[\u0600-\u06FF]/;
const LATIN_WORD = /[A-Za-z]{2,}/;
const noop = () => undefined;

interface HarnessProps {
  readonly client: ContactlessSigningRpcClient | null;
  readonly locale: "en-SA" | "ar-SA";
  readonly methods?: ReadonlyArray<MobileV2PodMethod>;
  readonly online?: boolean;
  readonly drivingModeLocked?: boolean;
  readonly active?: boolean;
  readonly taskId?: string | null;
  readonly shareUrl?: (url: string) => Promise<void>;
}

function ContactlessPodHarness(props: HarnessProps): React.ReactElement {
  const strings = getStrings(resolveLocaleCode(props.locale));
  const contactlessSigning = useContactlessSigning({
    client: props.client,
    online: props.online ?? true,
    drivingModeLocked: props.drivingModeLocked ?? false,
    active: props.active ?? true,
    userId: USER_ID,
    tenantId: TENANT_ID,
    taskId: props.taskId === undefined ? TASK_ID : props.taskId,
    strings: strings.customerSigning,
    shareUrl: props.shareUrl,
  });

  return React.createElement(MobileV2PodScreen, {
    theme: MOBILE_V2_THEMES.light,
    locale: props.locale,
    policy: {
      ...MOBILE_V2_POD_DEFAULT_POLICY,
      methods: props.methods ?? ["sig"],
    },
    contextKey: props.taskId ?? STOP_ID,
    contactlessSigning,
    failSheetOpen: false,
    onCloseFailSheet: noop,
    onExit: noop,
    onCommit: noop,
    onSubmitFail: noop,
  });
}

function createApiMockClient(
  handler: (name: string, args?: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>,
) {
  const rpc = jest.fn(handler);
  const schema = jest.fn(() => ({ rpc }));
  const client: ContactlessSigningRpcClient = { rpc, schema };
  return { client, rpc, schema };
}

function createTestQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  });
}

describe("FieldOps contactless signing shared contract & bilingual catalogs (#985)", () => {
  test("EN and AR customerSigning catalogs match keys with Arabic copy and zero English leaks", () => {
    const en = EN_STRINGS.customerSigning;
    const ar = AR_STRINGS.customerSigning;
    expect(Object.keys(ar).sort()).toEqual(Object.keys(en).sort());
    for (const key of Object.keys(en) as Array<keyof typeof en>) {
      expect(typeof en[key]).toBe("string");
      expect(en[key].trim().length).toBeGreaterThan(0);
      expect(ARABIC_SCRIPT.test(ar[key])).toBe(true);
      expect(LATIN_WORD.test(ar[key])).toBe(false);
    }
  });

  test("both App.tsx and V2 preview shell reuse mobile-contactless-signing without duplicating RPC logic", () => {
    const fieldopsRoot = resolve(__dirname, "../../../apps/fieldops");
    const appSource = readFileSync(resolve(fieldopsRoot, "App.tsx"), "utf8");
    const previewSource = readFileSync(resolve(fieldopsRoot, "src/mobile-v2-preview-screen.tsx"), "utf8");
    const helperSource = readFileSync(resolve(fieldopsRoot, "src/mobile-contactless-signing.ts"), "utf8");
    const podSource = readFileSync(resolve(fieldopsRoot, "src/mobile-v2-pod-screen.tsx"), "utf8");

    expect(appSource).toContain('./src/mobile-contactless-signing');
    expect(previewSource).toContain('./mobile-contactless-signing');
    expect(appSource).not.toContain('rpc("contactless_pod_link_available_v1"');
    expect(appSource).not.toContain('rpc("mint_contactless_pod_token_v1"');
    expect(previewSource).not.toContain('rpc("contactless_pod_link_available_v1"');
    expect(previewSource).not.toContain('rpc("mint_contactless_pod_token_v1"');

    expect(scanSource(helperSource, "mobile-contactless-signing.ts")).toEqual([]);
    expect(scanSource(podSource, "mobile-v2-pod-screen.tsx")).toEqual([]);
  });

  test("scope builder and task resolver honor active delivery task boundaries", async () => {
    expect(
      buildContactlessSigningScope({
        online: true,
        drivingModeLocked: false,
        active: true,
        userId: USER_ID,
        tenantId: TENANT_ID,
        taskId: TASK_ID,
      }),
    ).toBe(JSON.stringify([USER_ID, TENANT_ID, TASK_ID]));
    expect(
      buildContactlessSigningScope({
        online: false,
        drivingModeLocked: false,
        active: true,
        userId: USER_ID,
        tenantId: TENANT_ID,
        taskId: TASK_ID,
      }),
    ).toBeNull();
    expect(
      buildContactlessSigningScope({
        online: true,
        drivingModeLocked: true,
        active: true,
        userId: USER_ID,
        tenantId: TENANT_ID,
        taskId: TASK_ID,
      }),
    ).toBeNull();

    const selected = selectContactlessSigningTaskId(
      {
        items: [
          { id: "00000000-0000-4000-8000-000000000901", status: "completed", resource_type: "route_stop", resource_id: STOP_ID, assigned_to: USER_ID, stop_kind: "delivery" },
          { id: "00000000-0000-4000-8000-000000000902", status: "assigned", resource_type: "route_stop", resource_id: STOP_ID, assigned_to: USER_ID, stop_kind: "pickup" },
          { id: SECOND_TASK_ID, status: "assigned", resource_type: "route_stop", resource_id: STOP_ID, assigned_to: USER_ID, stop_kind: "delivery" },
          { id: TASK_ID, status: "in_progress", resource_type: "route_stop", resource_id: STOP_ID, assigned_to: USER_ID, stop_kind: "delivery" },
        ],
      },
      STOP_ID,
      USER_ID,
    );
    expect(selected).toBe(TASK_ID);
    expect(hasContactlessSigningResult([{ task_id: TASK_ID, signed_at: "2026-12-06T12:00:00Z" }], TASK_ID)).toBe(true);
    expect(hasContactlessSigningResult([{ task_id: SECOND_TASK_ID }], TASK_ID)).toBe(false);

    const { client, rpc, schema } = createApiMockClient(async () => ({
      data: {
        items: [
          {
            id: TASK_ID,
            status: "in_progress",
            resource_type: "route_stop",
            resource_id: STOP_ID,
            assigned_to: USER_ID,
            stop_kind: "delivery",
          },
        ],
      },
      error: null,
    }));
    await expect(resolveContactlessSigningTaskId(client, STOP_ID, USER_ID)).resolves.toBe(TASK_ID);
    expect(schema).toHaveBeenCalledWith("api");
    expect(rpc).toHaveBeenCalledWith("ui_list_resource_v1", {
      p_resource: "tasks",
      p_filters: {
        resource_type: "route_stop",
        resource_id: STOP_ID,
        assigned_to: USER_ID,
      },
      p_limit: 10,
      p_offset: 0,
      p_sort: null,
    });

    const failing = createApiMockClient(async () => {
      throw new Error("network_down");
    });
    await expect(resolveContactlessSigningTaskId(failing.client, STOP_ID, USER_ID)).resolves.toBeNull();
  });
});

describe("FieldOps V2 proof wizard contactless signing flow (#985)", () => {
  test.each([
    ["en-SA", EN_STRINGS.customerSigning],
    ["ar-SA", AR_STRINGS.customerSigning],
  ] as const)(
    "eligible delivery checks availability, mints QR/share link, reuses link, and confirms signing result (%s)",
    async (locale, copy) => {
      let signed = false;
      const shareUrl = jest.fn().mockResolvedValue(undefined);
      const { client, rpc, schema } = createApiMockClient(async (name) => {
        if (name === "contactless_pod_link_available_v1") return { data: true, error: null };
        if (name === "mint_contactless_pod_token_v1") return { data: SYNTHETIC_URL_A, error: null };
        if (name === "pending_customer_sign_events_v1") {
          return {
            data: signed ? [{ task_id: TASK_ID, signed_at: "2026-12-06T12:05:00Z" }] : [],
            error: null,
          };
        }
        return { data: null, error: null };
      });
      const queryClient = createTestQueryClient();
      const view = render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(ContactlessPodHarness, { client, locale, shareUrl }),
        ),
      );

      await waitFor(() => {
        expect(screen.getByTestId("mobile-customer-signing-card")).toBeTruthy();
      });

      expect(schema).toHaveBeenCalledWith("api");
      expect(rpc).toHaveBeenCalledWith("contactless_pod_link_available_v1", { p_task_id: TASK_ID });
      expect(screen.getByText(copy.sectionTitle)).toBeTruthy();
      expect(screen.getByTestId("mobile-show-customer-signing-qr")).toBeTruthy();
      expect(screen.getByTestId("mobile-share-customer-signing-link")).toBeTruthy();
      expect(screen.getByRole("button", { name: copy.showQr })).toBeTruthy();
      expect(screen.getByRole("button", { name: copy.shareLink })).toBeTruthy();

      fireEvent.click(screen.getByTestId("mobile-show-customer-signing-qr"));

      await waitFor(() => {
        expect(screen.getByTestId("mobile-customer-signing-qr")).toBeTruthy();
      });
      expect(rpc).toHaveBeenCalledWith("mint_contactless_pod_token_v1", { p_task_id: TASK_ID });
      const qrImage = screen.getByRole("img", { name: copy.qrLabel });
      expect(qrImage).toBeTruthy();
      expect(qrImage.querySelector("path")?.getAttribute("d")).toMatch(/^M\d+/);
      expect(screen.queryByTestId("mobile-show-customer-signing-qr")).toBeNull();
      expect(view.container.textContent).not.toContain(SYNTHETIC_TOKEN_A);
      expect(view.container.textContent).not.toContain(SYNTHETIC_URL_A);

      fireEvent.click(screen.getByTestId("mobile-share-customer-signing-link"));
      await waitFor(() => {
        expect(shareUrl).toHaveBeenCalledWith(SYNTHETIC_URL_A);
      });
      const mintCalls = rpc.mock.calls.filter(([fn]) => fn === "mint_contactless_pod_token_v1");
      expect(mintCalls).toHaveLength(1);

      signed = true;
      await act(async () => {
        await queryClient.invalidateQueries({ queryKey: ["contactless-signing-result"] });
      });

      await waitFor(() => {
        expect(screen.getByTestId("mobile-customer-signing-received")).toBeTruthy();
      });
      expect(screen.getByText(copy.received)).toBeTruthy();
      expect(screen.queryByTestId("mobile-customer-signing-qr")).toBeNull();
      expect(screen.queryByTestId("mobile-show-customer-signing-qr")).toBeNull();
      expect(screen.queryByTestId("mobile-share-customer-signing-link")).toBeNull();
      expect(view.container.textContent).not.toContain(SYNTHETIC_TOKEN_A);
      queryClient.clear();
    },
  );

  test("eligible delivery without a dedicated signature step still shows contactless signing on the final step", async () => {
    const { client } = createApiMockClient(async (name) => {
      if (name === "contactless_pod_link_available_v1") return { data: true, error: null };
      if (name === "pending_customer_sign_events_v1") return { data: [], error: null };
      return { data: null, error: null };
    });
    const queryClient = createTestQueryClient();
    render(
      React.createElement(
        QueryClientProvider,
        { client: queryClient },
        React.createElement(ContactlessPodHarness, {
          client,
          locale: "en-SA",
          methods: ["photo"],
        }),
      ),
    );

    await waitFor(() => {
      expect(screen.getByTestId("mobile-customer-signing-card")).toBeTruthy();
    });
    expect(screen.getByTestId("mobile-show-customer-signing-qr")).toBeTruthy();
    queryClient.clear();
  });

  test("ineligible delivery hides contactless signing and never polls results or mints", async () => {
    const { client, rpc } = createApiMockClient(async (name) => {
      if (name === "contactless_pod_link_available_v1") return { data: false, error: null };
      return { data: null, error: null };
    });
    const queryClient = createTestQueryClient();
    render(
      React.createElement(
        QueryClientProvider,
        { client: queryClient },
        React.createElement(ContactlessPodHarness, { client, locale: "en-SA" }),
      ),
    );

    await waitFor(() => {
      expect(rpc).toHaveBeenCalledWith("contactless_pod_link_available_v1", { p_task_id: TASK_ID });
    });
    expect(screen.queryByTestId("mobile-customer-signing-card")).toBeNull();
    expect(screen.queryByTestId("mobile-show-customer-signing-qr")).toBeNull();
    expect(screen.queryByTestId("mobile-share-customer-signing-link")).toBeNull();
    expect(rpc).not.toHaveBeenCalledWith("pending_customer_sign_events_v1", expect.anything());
    expect(rpc).not.toHaveBeenCalledWith("mint_contactless_pod_token_v1", expect.anything());
    queryClient.clear();
  });

  test.each([
    ["offline", { online: false, drivingModeLocked: false, active: true }],
    ["driving-locked", { online: true, drivingModeLocked: true, active: true }],
    ["non-delivery / inactive", { online: true, drivingModeLocked: false, active: false }],
  ] as const)("does not query or expose contactless signing when %s", (_label, flags) => {
    const { client, rpc } = createApiMockClient(async () => ({ data: true, error: null }));
    const queryClient = createTestQueryClient();
    render(
      React.createElement(
        QueryClientProvider,
        { client: queryClient },
        React.createElement(ContactlessPodHarness, { client, locale: "ar-SA", ...flags }),
      ),
    );

    expect(rpc).not.toHaveBeenCalled();
    expect(screen.queryByTestId("mobile-customer-signing-card")).toBeNull();
    queryClient.clear();
  });

  test("availability RPC failure degrades cleanly without crashing or leaking server errors", async () => {
    const { client, rpc } = createApiMockClient(async () => ({
      data: null,
      error: { code: "42501", message: "SENSITIVE_SERVER_ERROR_CODE" },
    }));
    const queryClient = createTestQueryClient();
    const view = render(
      React.createElement(
        QueryClientProvider,
        { client: queryClient },
        React.createElement(ContactlessPodHarness, { client, locale: "en-SA" }),
      ),
    );

    await waitFor(() => {
      expect(rpc).toHaveBeenCalledWith("contactless_pod_link_available_v1", { p_task_id: TASK_ID });
    });
    expect(screen.queryByTestId("mobile-customer-signing-card")).toBeNull();
    expect(view.container.textContent).not.toContain("42501");
    expect(view.container.textContent).not.toContain("SENSITIVE_SERVER_ERROR_CODE");
    queryClient.clear();
  });

  test.each([
    ["en-SA", EN_STRINGS.customerSigning],
    ["ar-SA", AR_STRINGS.customerSigning],
  ] as const)(
    "mint error degrades to localized unavailable copy without leaking raw error codes or tokens (%s)",
    async (locale, copy) => {
      const { client } = createApiMockClient(async (name) => {
        if (name === "contactless_pod_link_available_v1") return { data: true, error: null };
        if (name === "pending_customer_sign_events_v1") return { data: [], error: null };
        if (name === "mint_contactless_pod_token_v1") {
          return {
            data: null,
            error: { code: "P0001", message: `RAW_ERR_${SYNTHETIC_TOKEN_A}` },
          };
        }
        return { data: null, error: null };
      });
      const queryClient = createTestQueryClient();
      const view = render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(ContactlessPodHarness, { client, locale }),
        ),
      );

      await waitFor(() => {
        expect(screen.getByTestId("mobile-show-customer-signing-qr")).toBeTruthy();
      });

      fireEvent.click(screen.getByTestId("mobile-show-customer-signing-qr"));

      await waitFor(() => {
        expect(screen.getByTestId("mobile-customer-signing-error")).toBeTruthy();
      });
      expect(screen.getByTestId("mobile-customer-signing-error").textContent).toBe(copy.unavailable);
      expect(screen.queryByTestId("mobile-customer-signing-qr")).toBeNull();
      expect(view.container.textContent).not.toContain("P0001");
      expect(view.container.textContent).not.toContain("RAW_ERR_");
      expect(view.container.textContent).not.toContain(SYNTHETIC_TOKEN_A);
      queryClient.clear();
    },
  );

  test("share failure shows localized openFailed copy, keeps QR visible, and logs zero raw tokens", async () => {
    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const consoleLogSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    const shareUrl = jest.fn().mockRejectedValue(new Error(`share_failed_${SYNTHETIC_TOKEN_A}`));
    const { client } = createApiMockClient(async (name) => {
      if (name === "contactless_pod_link_available_v1") return { data: true, error: null };
      if (name === "pending_customer_sign_events_v1") return { data: [], error: null };
      if (name === "mint_contactless_pod_token_v1") return { data: SYNTHETIC_URL_A, error: null };
      return { data: null, error: null };
    });
    const queryClient = createTestQueryClient();
    try {
      const view = render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(ContactlessPodHarness, { client, locale: "en-SA", shareUrl }),
        ),
      );

      await waitFor(() => {
        expect(screen.getByTestId("mobile-share-customer-signing-link")).toBeTruthy();
      });

      fireEvent.click(screen.getByTestId("mobile-share-customer-signing-link"));

      await waitFor(() => {
        expect(screen.getByTestId("mobile-customer-signing-error")).toBeTruthy();
      });
      expect(screen.getByTestId("mobile-customer-signing-error").textContent).toBe(
        EN_STRINGS.customerSigning.openFailed,
      );
      expect(screen.getByTestId("mobile-customer-signing-qr")).toBeTruthy();
      expect(view.container.textContent).not.toContain(SYNTHETIC_TOKEN_A);
      expect(view.container.textContent).not.toContain("share_failed_");

      const logged = [...consoleErrorSpy.mock.calls, ...consoleLogSpy.mock.calls].flat().join(" ");
      expect(logged).not.toContain(SYNTHETIC_TOKEN_A);
      expect(logged).not.toContain(SYNTHETIC_URL_A);
    } finally {
      consoleErrorSpy.mockRestore();
      consoleLogSpy.mockRestore();
      queryClient.clear();
    }
  });

  test("minted link expires cleanly after 14 minutes and resets immediately when switching stops", async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-12-06T12:00:00Z"));
    let mintCount = 0;
    const { client, rpc } = createApiMockClient(async (name) => {
      if (name === "contactless_pod_link_available_v1") return { data: true, error: null };
      if (name === "pending_customer_sign_events_v1") return { data: [], error: null };
      if (name === "mint_contactless_pod_token_v1") {
        mintCount += 1;
        return { data: mintCount === 1 ? SYNTHETIC_URL_A : SYNTHETIC_URL_B, error: null };
      }
      return { data: null, error: null };
    });
    const queryClient = createTestQueryClient();
    const flush = async () => {
      for (let i = 0; i < 4; i += 1) {
        await act(async () => {
          jest.advanceTimersByTime(0);
          await Promise.resolve();
        });
      }
    };

    try {
      const view = render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(ContactlessPodHarness, { client, locale: "en-SA", taskId: TASK_ID }),
        ),
      );

      await flush();
      expect(screen.getByTestId("mobile-show-customer-signing-qr")).toBeTruthy();

      fireEvent.click(screen.getByTestId("mobile-show-customer-signing-qr"));
      await flush();
      expect(screen.getByTestId("mobile-customer-signing-qr")).toBeTruthy();
      expect(mintCount).toBe(1);

      act(() => {
        jest.advanceTimersByTime(CONTACTLESS_SIGNING_LINK_TTL_MS);
      });
      await flush();

      expect(screen.queryByTestId("mobile-customer-signing-qr")).toBeNull();
      expect(screen.getByTestId("mobile-show-customer-signing-qr")).toBeTruthy();

      fireEvent.click(screen.getByTestId("mobile-show-customer-signing-qr"));
      await flush();
      expect(screen.getByTestId("mobile-customer-signing-qr")).toBeTruthy();
      expect(mintCount).toBe(2);

      // Switching to another stop clears the prior stop's QR immediately.
      view.rerender(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(ContactlessPodHarness, { client, locale: "en-SA", taskId: SECOND_TASK_ID }),
        ),
      );
      await flush();
      expect(screen.queryByTestId("mobile-customer-signing-qr")).toBeNull();
      expect(rpc).toHaveBeenCalledWith("contactless_pod_link_available_v1", { p_task_id: SECOND_TASK_ID });
    } finally {
      queryClient.clear();
      jest.useRealTimers();
    }
  });
});
