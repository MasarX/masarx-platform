const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

// #1677: the client-logo row was retired (PR #10), so the build must not wire its feed back in.
const FEED_ORIGIN = "https://clients-feed.example.test";

function readTree(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? readTree(full) : [[full, fs.readFileSync(full, "utf8")]];
  });
}

test("landing build carries no client-logo feed setting or CSP origin", () => {
  const repoRoot = path.resolve(__dirname, "..", "..");
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "landing-build-no-clients-"));
  const res = spawnSync(
    process.execPath,
    [path.join(repoRoot, "scripts", "frontend", "build-landing.js"), "--out", outDir],
    {
      cwd: repoRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        NEXT_PUBLIC_SUPABASE_URL: "",
        LANDING_SITE_URL: "https://example.com",
        LANDING_CONTACT_ENDPOINT: "https://example.com/marketing-lead-intake",
        LANDING_TENANT_SIGNUP_ENDPOINT: "https://example.com/tenant-signup-intake",
        LANDING_CLIENTS_ENDPOINT: `${FEED_ORIGIN}/marketing-lead-intake/clients`,
      },
    }
  );
  if (res.status !== 0) throw new Error(`build-landing.js failed (code=${res.status})\n${res.stderr || ""}`);

  const headers = fs.readFileSync(path.join(outDir, "_headers"), "utf8");
  expect(headers).toMatch(/connect-src [^\n]*https:\/\/example\.com/);
  expect(headers).not.toContain(FEED_ORIGIN);

  const offenders = readTree(outDir)
    .filter(([, text]) => /clientsEndpoint|clients-feed\.example\.test|client-logo|data-clients-row/.test(text))
    .map(([file]) => path.relative(outDir, file));
  expect(offenders).toEqual([]);
});
