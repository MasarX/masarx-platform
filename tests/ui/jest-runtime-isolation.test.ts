import * as dns from "node:dns";
import * as path from "node:path";
import { execFileSync, execSync, fork } from "node:child_process";

// The jsdom runner shares config/tooling/jest.runtime-env-isolation.js with Unit Jest.
const dnsError = /Jest isolation: blocked non-loopback DNS lookup/;

test("jsdom blocks external fetch and still accepts a test transport", async () => {
  const url = "https://example.invalid";
  await expect(fetch(url)).rejects.toThrow("Jest isolation: blocked non-loopback");
  const mock = jest.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fixture"));
  try {
    await expect(fetch(url)).rejects.toThrow("fixture");
  } finally {
    mock.mockRestore();
  }
});

test("jsdom cannot launch Playwright", async () => {
  const { chromium } = require("@playwright/test");
  await expect(chromium.launch()).rejects.toThrow("Jest isolation: blocked browser launch");
});

test("DNS rejects non-loopback names in the jsdom runner", async () => {
  expect(() => dns.lookup("example.invalid", () => {})).toThrow(dnsError);
  expect(() => new dns.Resolver().resolveTxt("example.invalid", () => {})).toThrow(dnsError);
  await expect(dns.promises.resolve4("example.invalid")).rejects.toThrow(dnsError);
  await expect(dns.promises.lookup("127.0.0.1")).resolves.toEqual({ address: "127.0.0.1", family: 4 });
});

test("browser processes cannot start through a shell, exec or fork", () => {
  for (const attempt of [
    () => execSync("/ms-playwright/chrome-linux/headless_shell --remote-debugging-pipe"),
    () => execFileSync("bash", ["-c", "webkit-1/pw_run.sh --inspector-pipe"]),
    () => fork(path.resolve("fixture", "pw_run.sh")),
  ]) {
    expect(attempt).toThrow("Jest isolation: blocked browser launch");
  }
});

test("subprocesses do not inherit host runner paths or the job token", () => {
  const host = Object.entries(process.env).filter(
    ([key, value]) => key.startsWith("GITHUB_") && (key === "GITHUB_TOKEN" || path.isAbsolute(value ?? "")),
  );
  const script = "process.stdout.write(JSON.stringify(process.env))";
  const env = JSON.parse(execFileSync(process.execPath, ["-e", script], { encoding: "utf8" })) as Record<string, string>;
  // Report leaked names only: values include runner paths and the job token.
  expect(host.filter(([key, value]) => env[key] === value).map(([key]) => key)).toEqual([]);
});
