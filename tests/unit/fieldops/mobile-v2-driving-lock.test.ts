/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react";

const mockSupabase = {};
let mockPolicy: { data?: unknown; isError: boolean };
let mockPermission = "granted";
type Fix = { coords: { speed: number | null; accuracy: number | null } };
let mockOnFix: ((fix: Fix) => void) | null = null;
const mockRemove = jest.fn();

jest.mock("react-native", () => jest.requireActual("react-native-web"));
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
jest.mock("expo-location", () => ({
  Accuracy: { High: 4 },
  getForegroundPermissionsAsync: async () => ({ status: mockPermission }),
  watchPositionAsync: async (_options: unknown, onFix: (fix: Fix) => void) => {
    mockOnFix = onFix;
    return { remove: mockRemove };
  },
}));
jest.mock("../../../apps/fieldops/src/mobile-v2-rpc-hooks", () => ({
  useMobileV2Rpc: () => ({ supabase: mockSupabase }),
  useFieldopsPolicy: () => mockPolicy,
}));

import { normalizeMobileDriverSafetyPolicy } from "../../../apps/fieldops/src/mobile-shell-policy";
import {
  resolveMobileV2DrivingLockNextStop,
  useMobileV2DrivingLock,
} from "../../../apps/fieldops/src/mobile-v2-driving-lock";
import type { MobileV2RouteEnvelope } from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";

const policy = (enabled: boolean) => normalizeMobileDriverSafetyPolicy({
  driving_mode: { enabled, lock_when_moving: true, lock_threshold_kph: 10 },
});
const drive = (speed: number | null, accuracy = 5) => act(() => mockOnFix?.({ coords: { speed, accuracy } }));

beforeEach(() => {
  mockPolicy = { data: policy(true), isError: false };
  mockPermission = "granted";
  mockOnFix = null;
  mockRemove.mockClear();
});

test("the phone's speed locks the screen, a stop opens it", async () => {
  const { result, unmount } = renderHook(() => useMobileV2DrivingLock("driver"));
  await waitFor(() => expect(mockOnFix).not.toBeNull());
  expect(result.current.locked).toBe(false);
  drive(10);
  expect(result.current).toMatchObject({ locked: true, speedKph: 36, thresholdKph: 10 });
  drive(-1);
  expect(result.current.locked).toBe(false);
  drive(10, 900);
  expect(result.current.locked).toBe(false);
  unmount();
  expect(mockRemove).toHaveBeenCalledTimes(1);
});

test("a bypass lasts until the vehicle slows down", async () => {
  const { result } = renderHook(() => useMobileV2DrivingLock("driver"));
  await waitFor(() => expect(mockOnFix).not.toBeNull());
  drive(10);
  act(() => result.current.bypass());
  drive(12);
  expect(result.current.locked).toBe(false);
  drive(0);
  drive(10);
  expect(result.current.locked).toBe(true);
});

test("lost position data does not hold the lock", async () => {
  const { result } = renderHook(() => useMobileV2DrivingLock("driver"));
  await waitFor(() => expect(mockOnFix).not.toBeNull());
  jest.useFakeTimers();
  try {
    drive(10);
    act(() => { jest.advanceTimersByTime(20_000); });
    expect(result.current.locked).toBe(false);
  } finally {
    jest.useRealTimers();
  }
});

test.each([
  ["the policy is off", "driver", { data: policy(false), isError: false }, "granted", false],
  ["the policy is loading", "driver", { isError: false }, "granted", false],
  ["the policy could not be read", "driver", { isError: true }, "granted", true],
  ["location is not allowed", "driver", { data: policy(true), isError: false }, "denied", false],
  ["the role does not drive", "loader", { data: policy(true), isError: false }, "granted", false],
] as const)("when %s, only a due watch starts", async (_name, role, policyState, permission, watched) => {
  mockPolicy = policyState;
  mockPermission = permission;
  renderHook(() => useMobileV2DrivingLock(role));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(mockOnFix !== null).toBe(watched);
});

test("the next stop is the route's own, or none", () => {
  const route = (activeStop: unknown) => ({ today: { activeStop } }) as MobileV2RouteEnvelope;
  expect(resolveMobileV2DrivingLockNextStop(undefined, "en-SA")).toBeNull();
  expect(resolveMobileV2DrivingLockNextStop(route(null), "en-SA")).toBeNull();
  expect(resolveMobileV2DrivingLockNextStop(route({ seq: 3, customer: "Test Recipient", address: "", sla: "—" }), "en-SA"))
    .toEqual({ tracking: "3", addressLine1: "Test Recipient", arrival: "" });
});
