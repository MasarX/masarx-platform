import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import type { BrowserContext, Request, Response } from "@playwright/test";
import { getConsoleBaseUrl } from "../../e2e/utils/base-urls";
import {
  CONSOLE_SIGNED_IN_SHELL,
  strictConsoleSignIn,
} from "../../e2e/utils/strict-console-sign-in";

jest.mock("node:fs", () => ({ readFileSync: jest.fn() }));

jest.mock("../../e2e/utils/base-urls", () => ({
  getConsoleBaseUrl: () => ["https:", "", "console.example.test"].join("/"),
}));

const syntheticAddress = ["fixture-user", "example.test"].join("@");

function useSyntheticCredentials() {
  const env = jest.replaceProperty(process, "env", {
    ...process.env,
    E2E_SWEEP_CREDENTIALS_FILE: "unused",
  });
  jest.mocked(readFileSync).mockReturnValue(JSON.stringify({
    finance_viewer: {
      email: syntheticAddress,
      password: ["synthetic", "fixture"].join("-"),
    },
  }));
  return env;
}

test("drops the runner error and exposes only the fixed sign-in failure code", async () => {
  const env = useSyntheticCredentials();
  const context = {
    newPage: jest.fn().mockRejectedValue(new Error("Unexpected value " + syntheticAddress)),
  };

  try {
    await expect(strictConsoleSignIn(context as unknown as BrowserContext, "finance_viewer", "/"))
      .rejects.toHaveProperty("message", "SIGN_IN_FAILED/FORM_NOT_READY");
  } finally {
    env.restore();
  }
});

type MockRequest = Pick<Request, "method" | "url">;
type MockResponse = Pick<Response, "ok" | "status"> & { request: () => MockRequest };

function mockTokenResponse(grantType: string, status: number): MockResponse {
  const request = {
    method: () => "POST",
    url: () => new URL("/auth/v1/token?grant_type=" + grantType, getConsoleBaseUrl()).href,
  };
  return { request: () => request, ok: () => status === 200, status: () => status };
}

function mockSubmittedSignIn({
  responseStatus = 200,
  responseMissing = false,
  requestCount = 1,
  shellReady = true,
  sessionEmail = syntheticAddress,
  landedUrl = getConsoleBaseUrl(),
} = {}) {
  const response = mockTokenResponse("password", responseStatus);
  const events = new EventEmitter<{ request: [MockRequest]; response: [MockResponse] }>();
  const submit = async (respondDuringClick = false) => {
    for (let index = 0; index < requestCount; index += 1) {
      events.emit("request", response.request());
      if (respondDuringClick) events.emit("response", response);
    }
  };
  const locator = {
    and: jest.fn().mockReturnThis(),
    locator: jest.fn().mockReturnThis(),
    waitFor: jest.fn().mockResolvedValue(undefined),
    count: jest.fn().mockResolvedValue(0),
    evaluate: jest.fn().mockResolvedValue(true),
    click: jest.fn(() => submit()),
  };
  const shell = {
    waitFor: shellReady
      ? jest.fn().mockResolvedValue(undefined)
      : jest.fn().mockRejectedValue(new Error("Shell never became visible")),
  };
  const page = Object.assign(events, {
    goto: jest.fn().mockResolvedValue(undefined),
    url: () => landedUrl,
    getByTestId: (id: string) => id === CONSOLE_SIGNED_IN_SHELL ? shell : locator,
    locator: () => locator,
    waitForResponse: responseMissing
      ? jest.fn().mockRejectedValue(new Error("Response timed out"))
      : jest.fn().mockResolvedValue(response),
  });
  jest.spyOn(page, "on");
  const context = {
    newPage: jest.fn().mockResolvedValue(page),
    cookies: jest.fn().mockResolvedValue([{
      name: "fixture-session",
      value: JSON.stringify({
        access_token: ["synthetic", "session"].join("-"),
        user: { email: sessionEmail },
      }),
    }]),
  };
  return { page, locator, submit, context: context as unknown as BrowserContext };
}

test.each([0, 2])("reports an invalid password grant count (%i)", async (requestCount) => {
  const env = useSyntheticCredentials();
  const { context } = mockSubmittedSignIn({ requestCount });

  try {
    await expect(strictConsoleSignIn(context, "finance_viewer", "/"))
      .rejects.toHaveProperty("message", "SIGN_IN_FAILED/REQUEST_COUNT");
  } finally {
    env.restore();
  }
});

test("stops before entering credentials after a cross-origin redirect", async () => {
  const env = useSyntheticCredentials();
  const { context, locator } = mockSubmittedSignIn({ landedUrl: "https://other.example.test" });

  try {
    await expect(strictConsoleSignIn(context, "finance_viewer", "/"))
      .rejects.toHaveProperty("message", "SIGN_IN_FAILED/FORM_NOT_READY");
    expect(locator.evaluate).not.toHaveBeenCalled();
    expect(locator.click).not.toHaveBeenCalled();
  } finally {
    env.restore();
  }
});

test("returns the signed-in page after one password grant", async () => {
  const env = useSyntheticCredentials();
  const { context, page } = mockSubmittedSignIn();
  const responseListener = jest.fn();
  page.on("response", responseListener);

  try {
    await expect(strictConsoleSignIn(context, "finance_viewer", "/")).resolves.toBe(page);
    expect(page.on).toHaveBeenCalledWith("request", expect.any(Function));
    expect(responseListener).not.toHaveBeenCalled();
    expect(page.listenerCount("request")).toBe(0);
    expect(page.listeners("response")).toEqual([responseListener]);
  } finally {
    env.restore();
  }
});

test("starts a full response wait after the submit click resolves", async () => {
  const env = useSyntheticCredentials();
  const { context, locator, page, submit } = mockSubmittedSignIn();
  let startClick!: () => void;
  let finishClick!: () => void;
  const clickStarted = new Promise<void>((resolve) => { startClick = resolve; });
  const clickCanFinish = new Promise<void>((resolve) => { finishClick = resolve; });
  locator.click.mockImplementationOnce(async () => {
    startClick();
    await clickCanFinish;
    await submit();
  });

  try {
    const signIn = strictConsoleSignIn(context, "finance_viewer", "/");
    await Promise.race([clickStarted, signIn]);
    const waitsDuringClick = page.waitForResponse.mock.calls.length;
    finishClick();

    await expect(signIn).resolves.toBe(page);
    expect(locator.click).toHaveBeenCalledWith({ timeout: 10_000 });
    expect(waitsDuringClick).toBe(0);
    expect(page.waitForResponse).toHaveBeenCalledTimes(1);
    expect(page.waitForResponse).toHaveBeenCalledWith(expect.any(Function), { timeout: 10_000 });
  } finally {
    env.restore();
  }
});

test.each([
  { responseStatus: 200, requestCount: 1, message: null },
  { responseStatus: 401, requestCount: 1, message: "SIGN_IN_FAILED/REJECTED_401" },
  { responseStatus: 200, requestCount: 2, message: "SIGN_IN_FAILED/REQUEST_COUNT" },
])("uses the response received during the click ($responseStatus, $requestCount requests)", async ({
  responseStatus, requestCount, message,
}) => {
  const env = useSyntheticCredentials();
  const { context, locator, page, submit } = mockSubmittedSignIn({ responseStatus, requestCount });
  locator.click.mockImplementationOnce(() => submit(true));

  try {
    const signIn = strictConsoleSignIn(context, "finance_viewer", "/");
    if (message) {
      await expect(signIn).rejects.toHaveProperty("message", message);
    } else {
      await expect(signIn).resolves.toBe(page);
    }
    expect(page.waitForResponse).not.toHaveBeenCalled();
    expect(page.listenerCount("response")).toBe(0);
  } finally {
    env.restore();
  }
});

test("ignores a non-password-grant response received during the click", async () => {
  const env = useSyntheticCredentials();
  const { context, locator, page, submit } = mockSubmittedSignIn();
  locator.click.mockImplementationOnce(async () => {
    await submit();
    page.emit("response", mockTokenResponse("refresh_token", 401));
  });

  try {
    await expect(strictConsoleSignIn(context, "finance_viewer", "/")).resolves.toBe(page);
    expect(page.waitForResponse).toHaveBeenCalledTimes(1);
  } finally {
    env.restore();
  }
});

test("reports a failed submit click and removes the response listener", async () => {
  const env = useSyntheticCredentials();
  const { context, locator, page, submit } = mockSubmittedSignIn();
  locator.click.mockImplementationOnce(async () => {
    await submit(true);
    throw new Error("Submit click timed out");
  });

  try {
    await expect(strictConsoleSignIn(context, "finance_viewer", "/"))
      .rejects.toHaveProperty("message", "SIGN_IN_FAILED/FORM_NOT_READY");
    expect(page.waitForResponse).not.toHaveBeenCalled();
    expect(page.listenerCount("response")).toBe(0);
  } finally {
    env.restore();
  }
});

test.each([
  { options: { responseStatus: 401 }, message: "SIGN_IN_FAILED/REJECTED_401" },
  { options: { responseMissing: true, requestCount: 0 }, message: "SIGN_IN_FAILED/NO_GRANT_REQUEST" },
  { options: { responseMissing: true }, message: "SIGN_IN_FAILED/GRANT_NO_RESPONSE" },
  { options: { shellReady: false }, message: "SIGN_IN_FAILED/SHELL_NOT_READY" },
  {
    options: { sessionEmail: ["other-user", "example.test"].join("@") },
    message: "SIGN_IN_FAILED/IDENTITY_MISMATCH",
  },
])("reports $message for a submitted sign-in", async ({ options, message }) => {
  const env = useSyntheticCredentials();
  const { context } = mockSubmittedSignIn(options);

  try {
    await expect(strictConsoleSignIn(context, "finance_viewer", "/"))
      .rejects.toThrow(new Error(message));
  } finally {
    env.restore();
  }
});
