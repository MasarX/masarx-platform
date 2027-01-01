const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { prunePreviewDeployments } = require("../../../scripts/frontend/prune-landing-previews");
const test = globalThis.test ?? require("node:test").test;

const repo = path.resolve(__dirname, "../../..");
const devUrl = "https://dev.example.invalid";
const otherUrl = "https://other.example.invalid";
// Hosted builds refuse reserved test domains.
const hostedUrl = ["https:", "", ["api", "masarx-synthetic", "com"].join(".")].join("/");
const hosted = {
  LANDING_SITE_URL: hostedUrl.replace("api", "www"),
  LANDING_TURNSTILE_SITE_KEY: "0x4AAAAAAASynthetic",
  NEXT_PUBLIC_SUPABASE_URL: hostedUrl,
};
const intake = {
  LANDING_CONTACT_ENDPOINT: `${devUrl}/marketing-lead-intake`,
  LANDING_TENANT_SIGNUP_ENDPOINT: `${devUrl}/tenant-signup-intake`,
  LANDING_DRIVER_SIGNUP_ENDPOINT: `${devUrl}/signup`,
  LANDING_DRIVER_APPLICATION_STATUS_ENDPOINT: `${devUrl}/status`,
  LANDING_DRIVER_APPLICATION_DOCUMENTS_ENDPOINT: `${devUrl}/documents`,
  LANDING_TRACKING_ENDPOINT: `${devUrl}/tracking`,
};

// Expected count per landing route of forms that send data; track/ also has the delivery-options, delivery-feedback and contact forms.
const formCounts = { "": 4, "track/": 7, "drivers/": 4, "drivers/apply/": 4, "drivers/status/": 4 };

function withBuild(env, check, cwd = repo) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "landing-dev-test-"));
  try {
    const result = spawnSync(process.execPath, [path.join(repo, "scripts/frontend/build-landing.js"), "--out", out], {
      cwd,
      env: {
        ...process.env,
        ENV_FILE: "",
        LANDING_SITE_URL: "https://landing.example.invalid",
        // CI sets a loopback app link for its own site build; hosted builds here must not inherit it.
        LANDING_APP_URL: "",
        LANDING_DOCS_URL: "",
        LANDING_DRIVER_STATUS_ENDPOINT: "",
        NEXT_PUBLIC_SUPABASE_URL: devUrl,
        NEXT_PUBLIC_SUPABASE_ANON_KEY: "",
        SUPABASE_ANON_KEY: "",
        ...intake,
        ...env,
      },
      encoding: "utf8",
    });
    check(result, (file) => fs.readFileSync(path.join(out, file), "utf8"));
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}

for (const env of ["dev", "stg", "prod"]) {
  test(`landing robots rules and localized warnings in ${env}`, () => {
    const origin = env === "dev" ? devUrl : hostedUrl;
    withBuild({
      ...(env === "dev" ? {} : hosted),
      DEPLOY_ENV: env,
      NEXT_PUBLIC_SUPABASE_URL: origin,
      ...Object.fromEntries(Object.entries(intake).map(([name, url]) => [name, url.replace(devUrl, origin)])),
    }, (result, read) => {
      assert.equal(result.status, 0, result.stderr);
      const expected = env === "dev";
      const headers = read("_headers");
      assert.equal(headers.includes("  X-Robots-Tag: noindex, nofollow\n"), expected);
      assert.match(headers, /Content-Security-Policy:[^\n]*form-action 'self'/);
      for (const route of ["/track", "/track/*", "/ar/track", "/ar/track/*"]) {
        assert.match(
          headers,
          new RegExp(`^${route.replaceAll("*", "\\*")}\\n  ! Referrer-Policy\\n  Referrer-Policy: no-referrer$`, "m"),
        );
      }
      for (const route of ["/drivers/status/*", "/ar/drivers/status/*"]) {
        assert.match(
          headers,
          new RegExp(
            `^${route.replaceAll("*", "\\*")}\\n  ! Referrer-Policy\\n  Referrer-Policy: no-referrer\\n  ! Cache-Control\\n  Cache-Control: no-store$`,
            "m",
          ),
        );
      }
      for (const [prefix, notice] of [
        ["", "Test environment: do not enter real personal data."],
        ["ar/", "بيئة اختبار: لا تُدخل بيانات شخصية حقيقية."],
      ]) {
        for (const route of Object.keys(formCounts)) {
          const html = read(`${prefix}${route}index.html`);
          assert.equal(html.includes('<meta name="robots" content="noindex, nofollow">'), expected);
          const forms = [...html.matchAll(/<form\b(?![^>]*method="get")/g)];
          const notices = [...html.matchAll(
            /<div class="dev-form-wrap">\s*<p id="(dev-form-notice-\d+)" class="dev-form-notice" data-i18n="dev_form_notice">([^<]+)<\/p>\s*<form\b[^>]*aria-describedby="\1"[^>]*>[\s\S]*?<\/form>\s*<\/div>/g
          )];
          assert.equal(forms.length, formCounts[route]);
          assert.equal(notices.length, expected ? forms.length : 0);
          assert.equal(html.includes("dev-form-wrap"), expected);
          assert.equal(html.includes("dev-form-notice"), expected);
          assert.equal(html.includes("dev_form_notice"), expected);
          assert.ok(!html.includes("dev-form-disabled"));
          for (const [, , text] of notices) assert.equal(text, notice);

          const stylesheet = html.match(/<link rel="stylesheet" href="\/(app\.[a-f0-9]{8}\.css)"/);
          assert.ok(stylesheet, `Missing Landing stylesheet on /${prefix}${route}`);
          const css = read(stylesheet[1]);
          if (expected) {
            assert.match(css, /\.dev-form-wrap:has\(\s*>\s*form\[hidden\]\s*\)\s*\{\s*display:\s*none\s*;?\s*\}/);
            assert.match(css, /\.dev-form-notice\s*\{[^}]*color:\s*inherit\s*;/);
          } else {
            assert.doesNotMatch(css, /\.dev-form-wrap\b/);
          }
        }
      }
      assert.equal(read("404.html").includes('<meta name="robots" content="noindex, nofollow">'), expected);
    });
  });
}

test("staging rejects a Landing intake endpoint on a different origin without logging it", () => {
  withBuild({
    ...hosted,
    DEPLOY_ENV: "stg",
    LANDING_CONTACT_ENDPOINT: `${otherUrl}/marketing-lead-intake`,
  }, (result) => {
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes("LANDING_CONTACT_ENDPOINT must use the NEXT_PUBLIC_SUPABASE_URL origin"));
    assert.ok(!result.stderr.includes("example.invalid"));
  });
});

for (const [label, change, reason] of [
  ["no backend address", { NEXT_PUBLIC_SUPABASE_URL: "" }, "NEXT_PUBLIC_SUPABASE_URL is required"],
  ["a loopback backend", { NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:54321" }, "NEXT_PUBLIC_SUPABASE_URL must be"],
  ["a loopback site address", { LANDING_SITE_URL: "http://127.0.0.1:3333" }, "LANDING_SITE_URL must be"],
  ["no site address", { LANDING_SITE_URL: "" }, "LANDING_SITE_URL is required"],
  ["no Turnstile site key", { LANDING_TURNSTILE_SITE_KEY: "" }, "LANDING_TURNSTILE_SITE_KEY must be"],
  ["a Turnstile test key", { LANDING_TURNSTILE_SITE_KEY: `1x${"0".repeat(20)}AA` }, "LANDING_TURNSTILE_SITE_KEY must be"],
  ["a secret public key", { NEXT_PUBLIC_SUPABASE_ANON_KEY: "sb_secret_synthetic" }, "must not hold a secret"],
  ["a secret fallback key", { SUPABASE_ANON_KEY: "sb_secret_synthetic" }, "must not hold a secret"],
  ["a placeholder fallback key", { SUPABASE_ANON_KEY: "dummy-anon-key" }, "must be an anon JWT"],
  ["a local app link", { LANDING_APP_URL: "http://localhost:3000" }, "LANDING_APP_URL must be"],
]) {
  test(`production refuses ${label}`, () => {
    withBuild({
      ...Object.fromEntries(Object.entries(intake).map(([name, url]) => [name, url.replace(devUrl, hostedUrl)])),
      ...hosted, DEPLOY_ENV: "prod", ...change,
    }, (result) => {
      assert.equal(result.status, 1);
      assert.ok(result.stderr.includes(reason), result.stderr);
    });
  });
}

test("dev refuses a service-role fallback key", () => {
  const key = [{ alg: "HS256" }, { role: "service_role" }]
    .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url")).concat("synthetic-signature").join(".");
  withBuild({ DEPLOY_ENV: "dev", SUPABASE_ANON_KEY: key }, (result) => {
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes("must not hold a secret"), result.stderr);
    assert.ok(!result.stderr.includes(key));
  });
});

test("staging and production builds read only the env file that ENV_FILE names", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "landing-env-test-"));
  try {
    for (const name of ["docs", "packages"]) fs.symlinkSync(path.join(repo, name), path.join(root, name), "junction");
    fs.mkdirSync(path.join(root, "config/env"), { recursive: true });
    for (const file of ["config/env/.env.cloud", "config/env/.env.local", "config/env/.env", ".env"]) {
      fs.writeFileSync(path.join(root, file), "SUPABASE_ANON_KEY=sb_publishable_local\n");
    }
    fs.writeFileSync(path.join(root, "release.env"), "SUPABASE_ANON_KEY=sb_publishable_named\n");
    const release = {
      ...Object.fromEntries(Object.entries(intake).map(([name, url]) => [name, url.replace(devUrl, hostedUrl)])),
      ...hosted,
    };
    for (const [env, expected] of [
      [{ DEPLOY_ENV: "dev" }, "sb_publishable_local"],
      [{ ...release, DEPLOY_ENV: "stg" }, null],
      [{ ...release, DEPLOY_ENV: "prod" }, null],
      [{ ...release, DEPLOY_ENV: "prod", ENV_FILE: "missing.env" }, null],
      [{ ...release, DEPLOY_ENV: "prod", ENV_FILE: "release.env", ENV_FILE_APPEND: "1" }, "sb_publishable_named"],
    ]) {
      withBuild({ SUPABASE_ANON_KEY: undefined, ...env }, (result, read) => {
        assert.equal(result.status, 0, result.stderr);
        const runtime = read(read("index.html").match(/runtime\.[a-f0-9]{8}\.js/)[0]);
        assert.equal(runtime.match(/sb_publishable_\w+/)?.[0] ?? null, expected);
      }, root);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("dev builds with all endpoints empty and disables every form", () => {
  const emptyEndpoints = Object.fromEntries(Object.keys(intake).map((name) => [name, ""]));
  withBuild({ DEPLOY_ENV: "dev", NEXT_PUBLIC_SUPABASE_URL: "", ...emptyEndpoints }, (result, read) => {
    assert.equal(result.status, 0, result.stderr);
    for (const prefix of ["", "ar/"]) {
      for (const route of Object.keys(formCounts)) {
        const html = read(`${prefix}${route}index.html`);
        const forms = [...html.matchAll(/<form\b(?![^>]*method="get")[^>]*>([\s\S]*?)<\/form>/g)];
        assert.equal(forms.length, formCounts[route]);
        for (const [, contents] of forms) {
          assert.match(contents, /^<fieldset class="dev-form-disabled" disabled>[\s\S]*<\/fieldset>$/);
        }
      }
    }
  });
});

for (const [name, url] of Object.entries(intake)) {
  test(`dev rejects a different origin for ${name} without logging it`, () => {
    withBuild({ DEPLOY_ENV: "dev", [name]: url.replace(devUrl, otherUrl) }, (result) => {
      assert.equal(result.status, 1);
      assert.ok(result.stderr.includes(`${name} must use the NEXT_PUBLIC_SUPABASE_URL origin`));
      assert.ok(!result.stderr.includes("example.invalid"));
    });
  });
}

test("dev rejects missing authority and relative or malformed intake URLs", () => {
  for (const env of [
    { NEXT_PUBLIC_SUPABASE_URL: "" },
    { LANDING_CONTACT_ENDPOINT: "/marketing-lead-intake" },
    { LANDING_CONTACT_ENDPOINT: "//other.example.invalid/marketing-lead-intake" },
    { LANDING_CONTACT_ENDPOINT: "https://[" },
    { LANDING_DRIVER_APPLICATION_STATUS_ENDPOINT: "", LANDING_DRIVER_STATUS_ENDPOINT: `${otherUrl}/status` },
  ]) {
    withBuild({ DEPLOY_ENV: "dev", ...env }, (result) => {
      assert.equal(result.status, 1);
      assert.ok(result.stderr.includes("NEXT_PUBLIC_SUPABASE_URL"));
      assert.ok(!result.stderr.includes("example.invalid"));
    });
  }
});

const pagesEnv = {
  DEPLOY_ENV: "dev",
  CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef".repeat(2),
  CLOUDFLARE_PAGES_PROJECT_LANDING: "example-preview",
  CLOUDFLARE_API_TOKEN: "synthetic-token",
};

function deployment(day, fields = {}) {
  return {
    id: `abcdef${String(day).padStart(2, "0")}-1234-1234-1234-123456789abc`,
    created_on: `2026-01-${String(day).padStart(2, "0")}T00:00:00Z`,
    aliases: [],
    environment: "preview",
    ...fields,
  };
}

const created = deployment(3, { latest_stage: { name: "deploy", status: "success" } });
const receipt = {
  deployment_id: created.id,
  environment: "preview",
  pages_project: pagesEnv.CLOUDFLARE_PAGES_PROJECT_LANDING,
};

test("pruning keeps the three newest, the new deployment and current alias targets", async () => {
  const older = deployment(1);
  const old = deployment(2);
  const currentAlias = deployment(4, { aliases: ["https://dev.preview.example.invalid"] });
  const prod = deployment(8, { environment: "production" });
  const pages = [[deployment(5), currentAlias, created, deployment(6)], [older, deployment(7), old, prod]];
  const deleted = [];
  const messages = [];
  const log = { log: (line) => messages.push(line), warn: assert.fail };

  await prunePreviewDeployments(pagesEnv, receipt, async (url, options) => {
    const parsed = new URL(url);
    if (options.method === "GET") {
      assert.equal(parsed.searchParams.get("env"), "preview");
      const page = Number(parsed.searchParams.get("page"));
      return { ok: true, json: async () => ({ success: true, result: pages[page - 1], result_info: { total_pages: 2 } }) };
    }
    assert.equal(options.method, "DELETE");
    assert.equal(parsed.searchParams.get("force"), "false");
    deleted.push(parsed.pathname.split("/").at(-1));
    return { ok: true, json: async () => ({ success: true }) };
  }, log);

  assert.deepEqual(deleted, [old.id, older.id]);
  assert.deepEqual(messages, [
    `Deleted landing preview ${old.id.slice(0, 8)}`,
    `Deleted landing preview ${older.id.slice(0, 8)}`,
    "Landing previews listed: 7, kept: 5, deleted: 2",
  ]);
});

test("pruning makes no deletions if a later list page fails", async () => {
  const requests = [];
  const warnings = [];
  const log = { log: assert.fail, warn: (line) => warnings.push(line) };
  await prunePreviewDeployments(pagesEnv, receipt, async (url, { method }) => {
    requests.push(method);
    if (new URL(url).searchParams.get("page") === "2") throw new Error("synthetic list error");
    return {
      ok: true,
      json: async () => ({
        success: true,
        result: [created, deployment(4), deployment(5), deployment(6), deployment(1)],
        result_info: { total_pages: 2 },
      }),
    };
  }, log);
  assert.deepEqual(requests, ["GET", "GET"]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /pruning skipped/);
});

test("a failed preview deletion warns and the prune command exits successfully", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "landing-prune-test-"));
  try {
    const receiptPath = path.join(dir, "deploy.ndjson");
    const mockPath = path.join(dir, "mock-fetch.cjs");
    fs.writeFileSync(receiptPath, JSON.stringify({ type: "pages-deploy-detailed", version: 1, ...receipt }));
    const previews = [created, deployment(4), deployment(5), deployment(1)];
    fs.writeFileSync(mockPath, `
      globalThis.fetch = async (_, { method }) => {
        if (method === "DELETE") return { ok: false, status: 409 };
        return { ok: true, json: async () => ({ success: true, result: ${JSON.stringify(previews)} }) };
      };
    `);
    const result = spawnSync(process.execPath, [
      "--require", mockPath, "scripts/frontend/prune-landing-previews.js", receiptPath,
    ], { cwd: repo, env: { ...process.env, ...pagesEnv }, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "Landing previews listed: 4, kept: 4, deleted: 0");
    assert.equal(result.stderr.trim(), "::warning::Landing preview deletions incomplete: 1");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pruning stays off outside dev and without a successful preview", async () => {
  await prunePreviewDeployments({ ...pagesEnv, DEPLOY_ENV: "stg" }, receipt, assert.fail, { log: assert.fail, warn: assert.fail });
  const requests = [];
  const warnings = [];
  await prunePreviewDeployments(pagesEnv, receipt, async (url, { method }) => {
    requests.push(method);
    return { ok: true, json: async () => ({ success: true, result: [deployment(3)] }) };
  }, { log: assert.fail, warn: (line) => warnings.push(line) });
  assert.deepEqual(requests, ["GET"]);
  assert.equal(warnings.length, 1);
});

for (const [name, value] of [
  ["LANDING_TENANT_SIGNUP_STATUS_ENDPOINT", devUrl + "/marketing-lead-intake"],
  ["LANDING_PORTAL_URL", "https://user@portal.example.invalid"],
  ["LANDING_PORTAL_URL", "http://portal.example.invalid"],
]) {
  test(`rejects an unsafe signup destination in ${name} (${value})`, () => {
    withBuild({ DEPLOY_ENV: "dev", [name]: value }, (result) => {
      assert.equal(result.status, 1);
      assert.ok(result.stderr.includes(name));
      assert.ok(!result.stderr.includes(value));
    });
  });
}
