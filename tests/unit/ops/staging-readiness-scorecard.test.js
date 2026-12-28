const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const {
  candidateCheck,
  environmentCheck,
  requiredFileCheck,
  runScorecard,
} = require("../../../scripts/ops/ci/staging-readiness-scorecard");

const ref = "a".repeat(20);
const origins = "https://console.example.test,https://portal.example.test";
const valid = {
  DEPLOY_TARGET_ENV: "stg",
  SUPABASE_PROJECT_REF: ref,
  NEXT_PUBLIC_SUPABASE_URL: `https://${ref}.supabase.co`,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "synthetic-anon-key",
  CLOUDFLARE_WORKER_CONSOLE_V2: "console-v2",
  CLOUDFLARE_PAGES_PROJECT_LANDING: "landing",
  LANDING_TURNSTILE_SITE_KEY: "synthetic-site-key",
  CONSOLE_V2_STG_ORIGIN: "https://console-v2.example.test",
  PORTAL_STG_ORIGIN: "https://portal.example.test",
  CORS_ALLOW_ORIGIN: "https://console-v2.example.test," + origins,
  API_GATEWAY_CORS_ALLOW_ORIGINS: "https://console-v2.example.test," + origins,
  LABEL_RENDERER_CORS_ALLOW_ORIGINS:
    "https://console-v2.example.test," + origins,
  LANDING_CORS_ALLOW_ORIGINS: "https://landing.example.test",
  PUBLIC_TRACKING_CORS_ALLOW_ORIGINS: "https://landing.example.test",
  SUPABASE_ACCESS_TOKEN: "synthetic-token",
  SUPABASE_DB_PASSWORD: "synthetic-password",
  SUPABASE_JWT_SECRET: "synthetic-jwt",
  CLOUDFLARE_API_TOKEN: "synthetic-token",
  CLOUDFLARE_ACCOUNT_ID: "synthetic-account",
  CLOUDFLARE_CONSOLE_V2_API_TOKEN: "synthetic-token",
  CLOUDFLARE_CONSOLE_V2_ACCOUNT_ID: "synthetic-account",
  VERCEL_TOKEN: "synthetic-token",
  VERCEL_ORG_ID: "synthetic-org",
  VERCEL_PROJECT_ID_CONSOLE: "synthetic-console",
  VERCEL_PROJECT_ID_PORTAL: "synthetic-portal",
  MARKETING_TURNSTILE_SECRET_KEY: "synthetic-secret",
  MARKETING_IP_HASH_SALT: "synthetic-salt",
  STG_CONSOLE_HEALTH_BYPASS: "synthetic-bypass",
  STG_PORTAL_HEALTH_BYPASS: "synthetic-bypass",
  STG_BACKUP_POOLER_HOST: "aws-0-eu-central-1.pooler.supabase.com",
  STG_BACKUP_PASSPHRASE: "a".repeat(64),
};

test("passes the repository contract and skips live checks in offline mode", async () => {
  const scorecard = await runScorecard({
    root: join(__dirname, "../../.."),
    offline: true,
  });
  expect(scorecard.ok).toBe(true);
  expect(scorecard.checks).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: "repository_contract", status: "PASS" }),
      expect.objectContaining({ name: "staging_environment", status: "SKIP" }),
    ]),
  );
});

test("reports all invalid staging setting names without exposing values", async () => {
  const marker = "synthetic-secret-marker";
  const result = await environmentCheck({
    ...valid,
    SUPABASE_DB_PASSWORD: marker,
    DEPLOY_TARGET_ENV: "dev",
  });
  expect(result.status).toBe("FAIL");
  expect(result.detail).toContain("DEPLOY_TARGET_ENV");
  expect(result.detail).not.toContain(marker);
});

test("requires the exact release-candidate ref and full SHA", () => {
  expect(
    candidateCheck({
      GITHUB_REF: "refs/tags/v0.4.0-rc.2",
      GITHUB_REF_NAME: "v0.4.0-rc.2",
      GITHUB_SHA: "a".repeat(40),
    }).status,
  ).toBe("PASS");
  const failed = candidateCheck({
    GITHUB_REF: "refs/heads/main",
    GITHUB_SHA: "short",
  });
  expect(failed.status).toBe("FAIL");
  expect(failed.detail).toContain("GITHUB_REF");
  expect(failed.detail).toContain("GITHUB_SHA");
});

test("requires every scorecard file and strict mode for the backup rehearsal", () => {
  const root = mkdtempSync(join(tmpdir(), "staging-scorecard-"));
  try {
    mkdirSync(join(root, ".github/workflows"), { recursive: true });
    mkdirSync(join(root, "scripts/deploy"), { recursive: true });
    const mainWorkflowStub = [
      "jobs:",
      "  stg-admit:",
      "  stg-database:",
      "  stg-rollback:",
      "  stg-backup-restore:",
      "  production-preflight:",
      "",
    ].join("\n");
    for (const file of [
      "DELIVERY.md",
      ".github/workflows/main.yml",
      "scripts/deploy/check-stg-env.cjs",
      "scripts/deploy/require-production-preflight.cjs",
      "scripts/deploy/stg-health.cjs",
      "scripts/deploy/stg-backup-restore.sh",
    ])
      writeFileSync(
        join(root, file),
        file.endsWith(".sh")
          ? "#!/usr/bin/env bash\nset -euo pipefail\n"
          : file === ".github/workflows/main.yml"
            ? mainWorkflowStub
            : "fixture",
      );
    expect(requiredFileCheck(root)).toEqual(
      expect.objectContaining({ status: "PASS" }),
    );
    writeFileSync(
      join(root, ".github/workflows/main.yml"),
      "jobs:\n  stg-admit:\n",
    );
    expect(requiredFileCheck(root)).toEqual(
      expect.objectContaining({
        status: "FAIL",
        detail: expect.stringContaining("missing_main_workflow_jobs="),
      }),
    );
    writeFileSync(join(root, ".github/workflows/main.yml"), mainWorkflowStub);
    writeFileSync(
      join(root, "scripts/deploy/stg-backup-restore.sh"),
      "#!/usr/bin/env bash\n",
    );
    expect(requiredFileCheck(root)).toEqual(
      expect.objectContaining({ status: "FAIL" }),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
