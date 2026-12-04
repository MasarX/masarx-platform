import { getPublicConfigFromExpo } from "../../../apps/fieldops/src/mobile-public-config";

jest.mock("expo-constants", () => ({
  __esModule: true,
  default: {},
}), { virtual: true });

jest.mock("@masarx/config", () => ({
  getPublicConfigFromEnv: () => ({}),
}));

const timeoutKey = "EXPO_PUBLIC_FIELDOPS_DEVICE_POLICY_TIMEOUT_MS";
const defaultTimeoutMs = 4_000;
const timeoutCases: [string | undefined, number][] = [
  [undefined, defaultTimeoutMs],
  ["1", 1],
  ["10000", 10_000],
  ["0", defaultTimeoutMs],
  ["10001", defaultTimeoutMs],
  ["-1", defaultTimeoutMs],
  ["4.5", defaultTimeoutMs],
  ["invalid", defaultTimeoutMs],
  [" 2500 ", 2_500],
];

describe("FieldOps device policy timeout config", () => {
  const previousTimeout = process.env[timeoutKey];

  beforeEach(() => {
    delete process.env[timeoutKey];
  });

  afterEach(() => {
    if (previousTimeout === undefined) delete process.env[timeoutKey];
    else process.env[timeoutKey] = previousTimeout;
  });

  test.each(timeoutCases)("reads Expo extra %p as %i ms", (value, expected) => {
    const extra = value === undefined ? {} : { [timeoutKey]: value };
    expect(getPublicConfigFromExpo(extra).devicePolicyTimeoutMs).toBe(expected);
  });

  test.each(timeoutCases)("reads environment fallback %p as %i ms", (value, expected) => {
    if (value !== undefined) process.env[timeoutKey] = value;
    expect(getPublicConfigFromExpo().devicePolicyTimeoutMs).toBe(expected);
  });

  test("prefers explicit Expo extra over the environment fallback", () => {
    process.env[timeoutKey] = "3000";
    expect(getPublicConfigFromExpo({ [timeoutKey]: "2500" }).devicePolicyTimeoutMs).toBe(2_500);
  });
});
