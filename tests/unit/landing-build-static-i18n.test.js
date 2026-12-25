const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");
const { spawnSync } = require("child_process");

describe("landing build", () => {
  test("renders static i18n and keeps the dedicated tenant endpoint", () => {
    const tenantEndpoint = "https://example.com/tenant-signup-intake";
    const repoRoot = path.resolve(__dirname, "..", "..");
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "landing-build-"));

    const env = {
      ...process.env,
      NEXT_PUBLIC_SUPABASE_URL: "",
      LANDING_SITE_URL: "https://example.com",
      LANDING_DOCS_URL: "https://example.com/docs",
      LANDING_APP_URL: "https://example.com/app",
      LANDING_CONTACT_ENDPOINT: "https://example.com/marketing-lead-intake",
      LANDING_TENANT_SIGNUP_ENDPOINT: tenantEndpoint,
      LANDING_DRIVER_APPLICATION_DOCUMENTS_ENDPOINT: "https://documents.example.test/return",
      LANDING_TURNSTILE_SITE_KEY: "0x4AAAAAAA",
    };

    const res = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "frontend", "build-landing.js"), "--out", outDir],
      {
        cwd: repoRoot,
        env,
        encoding: "utf8",
      }
    );

    if (res.status !== 0) {
      const stderr = res.stderr ? `\n${res.stderr}` : "";
      throw new Error(`build-landing.js failed (code=${res.status})${stderr}`);
    }

    const arHtml = fs.readFileSync(path.join(outDir, "ar", "index.html"), "utf8");
    const enHtml = fs.readFileSync(path.join(outDir, "index.html"), "utf8");
    const headers = fs.readFileSync(path.join(outDir, "_headers"), "utf8");
    const runtimeFile = fs
      .readdirSync(outDir)
      .find((name) => /^runtime\.[a-f0-9]{8}\.js$/.test(name));
    const runtimeJs = runtimeFile ? fs.readFileSync(path.join(outDir, runtimeFile), "utf8") : "";

    expect(enHtml).toContain('data-tenant-signup-submit');
    expect(arHtml).toContain('data-tenant-signup-submit');
    expect(enHtml).toContain('name="request_context"');
    expect(arHtml).toContain('طلب تسجيل منظمة');
    expect(runtimeJs).toContain('https://example.com/marketing-lead-intake');
    expect(enHtml).toContain('<html lang="en" dir="ltr"');
    expect(arHtml).toContain('<html lang="ar" dir="rtl"');
    expect(enHtml).toContain('data-i18n="nav_how">How it works');
    expect(arHtml).not.toContain('data-i18n="nav_how">How it works');
    expect(arHtml).toContain('data-i18n="cta_contact_sales">');
    expect(arHtml).not.toContain('data-i18n="cta_contact_sales">Contact sales');
    expect(enHtml).toContain('data-i18n="cap_6_title">Audit trail');
    expect(arHtml).toContain('data-i18n="cap_6_title">سجل التدقيق');
    expect(enHtml).toContain('data-i18n="hero_h1">Every delivery, on one live map');
    expect(arHtml).toContain('data-i18n="hero_h1">كل توصيلة، على خريطة حية واحدة');
    expect(enHtml).toContain('It depends on your setup.');
    expect(arHtml).toContain('يعتمد على إعداداتك.');
    expect(enHtml).not.toMatch(/(?:go live|onboard new clients|clients go live)[^<]{0,50}minutes/i);
    expect(arHtml).not.toMatch(/(?:التشغيل|عملاء)[^<]{0,50}دقائق/);
    expect(enHtml).not.toContain('quote-card');
    expect(arHtml).not.toContain('quote-card');
    expect(enHtml).not.toContain('60k+ monthly deliveries');
    expect(enHtml).not.toMatch(/mapping_config|priority_express|mapping config/);
    expect(arHtml).not.toMatch(/mapping_config|priority_express/);
    expect(enHtml).toContain('data-driver-review-note aria-live="polite" hidden');
    const pageText = (html) => {
      const [, file] = html.match(/src="\/(content-(?:home|track)\.[a-f0-9]{8}\.js)"/);
      const sandbox = { window: {} };
      vm.runInNewContext(fs.readFileSync(path.join(outDir, file), 'utf8'), sandbox);
      return sandbox.window.MASARX_LANDING.i18n;
    };
    const homeText = pageText(enHtml);
    expect(homeText.track_lookup_title).toBeUndefined();
    expect(homeText.driver_form_status_rate_limited.ar).toBeTruthy();
    // The map library and the anti-abuse check load only when a page needs them.
    expect(enHtml).not.toContain('challenges.cloudflare.com');
    expect(runtimeJs).toMatch(/"leafletScriptUrl":"\/leaflet\.[a-f0-9]{8}\.js","leafletStyleUrl":"\/leaflet\.[a-f0-9]{8}\.css"/);
    for (const lang of ['', 'ar']) {
      const trackHtml = fs.readFileSync(path.join(outDir, lang, 'track', 'index.html'), 'utf8');
      expect(trackHtml).toMatch(/href="#lookup" data-track-requests-link data-i18n="track_nav_lookup"/);
      expect(trackHtml).not.toContain('href="#actions" data-i18n="track_nav_actions"');
      expect(trackHtml).not.toMatch(/leaflet/i);
      expect(trackHtml).toContain('<link rel="preconnect" href="https://challenges.cloudflare.com" />');
      const trackText = pageText(trackHtml);
      expect(trackText.hero_h1).toBeUndefined();
      expect(trackText.driver_form_status_rate_limited).toBeUndefined();
      expect(trackText.track_courier_status_live).toBeDefined();
      for (const [html, text] of [[trackHtml, trackText], [lang ? arHtml : enHtml, homeText]]) {
        for (const [, key] of html.matchAll(/data-i18n(?:-[a-z]+)?="([^"]+)"/g)) {
          expect({ key, en: Boolean(text[key]?.en), ar: Boolean(text[key]?.ar) }).toEqual({ key, en: true, ar: true });
        }
      }
    }

    expect(enHtml).toMatch(/href="\/app\.[a-f0-9]{8}\.css"/);
    expect(arHtml).toMatch(/href="\/app\.[a-f0-9]{8}\.css"/);
    expect(enHtml).toMatch(/src="\/runtime\.[a-f0-9]{8}\.js"/);
    expect(arHtml).toMatch(/src="\/runtime\.[a-f0-9]{8}\.js"/);
    expect(enHtml).toContain('srcset="/assets/hero-phone.webp"');
    expect(enHtml).toContain('src="/assets/hero.webp"');
    expect(arHtml).toContain('srcset="/assets/hero-phone.webp"');
    expect(arHtml).toContain('src="/assets/hero.webp"');
    expect(enHtml).not.toContain('data-clients-row');
    expect(arHtml).not.toContain('data-clients-row');
    expect(arHtml).not.toContain('href="./app.');
    expect(arHtml).not.toContain('src="./app.');
    expect(arHtml).not.toContain('src="./runtime.');
    expect(arHtml).not.toContain('src="./brand/');

    expect(headers).toContain("connect-src");
    expect(headers).toContain("https://example.com");
    expect(headers).toContain("https://challenges.cloudflare.com");
    expect(runtimeJs).toContain(`"tenantSignupEndpoint":${JSON.stringify(tenantEndpoint)}`);
    expect(runtimeJs).toContain('"contactEndpoint":"https://example.com/marketing-lead-intake"');
    expect(headers).toContain("https://documents.example.test");
    expect(runtimeJs).toContain('"driverApplicationDocumentsEndpoint":"https://documents.example.test/return"');
    expect(enHtml).toContain('method="post" data-driver-documents-form hidden');
    expect(arHtml).toContain('data-i18n="driver_documents_abandon" hidden>إلغاء');
    expect(headers).toContain("/*.js");
  });

  test("scopes asset URLs to LANDING_SITE_URL subpath", () => {
    const repoRoot = path.resolve(__dirname, "..", "..");
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "landing-build-subpath-"));

    const env = {
      ...process.env,
      NEXT_PUBLIC_SUPABASE_URL: "https://example.com",
      LANDING_SITE_URL: "https://example.com/landing",
      LANDING_DOCS_URL: "https://example.com/docs",
      LANDING_APP_URL: "https://example.com/app",
      LANDING_TENANT_SIGNUP_ENDPOINT: "https://example.com/tenant-signup-intake",
      LANDING_CONTACT_ENDPOINT: "https://example.com/marketing-lead-intake",
      LANDING_TURNSTILE_SITE_KEY: "0x4AAAAAAA",
    };

    const res = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "frontend", "build-landing.js"), "--out", outDir],
      {
        cwd: repoRoot,
        env,
        encoding: "utf8",
      }
    );

    if (res.status !== 0) {
      const stderr = res.stderr ? `\n${res.stderr}` : "";
      throw new Error(`build-landing.js failed (code=${res.status})${stderr}`);
    }

    const enHtml = fs.readFileSync(path.join(outDir, "index.html"), "utf8");
    const arHtml = fs.readFileSync(path.join(outDir, "ar", "index.html"), "utf8");
    expect(arHtml).toMatch(/href="\/landing\/app\.[a-f0-9]{8}\.css"/);
    expect(arHtml).toMatch(/src="\/landing\/runtime\.[a-f0-9]{8}\.js"/);
    const runtimeFile = fs.readdirSync(outDir).find((name) => name.startsWith("runtime."));
    expect(fs.readFileSync(path.join(outDir, runtimeFile), "utf8")).toContain('"leafletScriptUrl":"/landing/leaflet.');
    expect(arHtml).toContain('src="/landing/assets/hero.webp"');
    expect(enHtml).not.toContain("data-clients-row");
    expect(arHtml).not.toContain("data-clients-row");
  });

  test.each([
    ["LANDING_CONTACT_ENDPOINT", "LANDING_CONTACT_ENDPOINT is required"],
    ["LANDING_TENANT_SIGNUP_ENDPOINT", "LANDING_TENANT_SIGNUP_ENDPOINT is required"],
  ])("rejects a missing %s at build time", (missing, message) => {
    const repoRoot = path.resolve(__dirname, "..", "..");
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "landing-build-default-demo-"));

    const env = {
      ...process.env,
      NEXT_PUBLIC_SUPABASE_URL: "https://example.com",
      LANDING_SITE_URL: "https://example.com",
      LANDING_DOCS_URL: "https://example.com/docs",
      LANDING_APP_URL: "https://example.com/app",
      LANDING_CONTACT_ENDPOINT: "https://example.com/marketing-lead-intake",
      LANDING_TENANT_SIGNUP_ENDPOINT: "https://example.com/tenant-signup-intake",
      [missing]: "",
      LANDING_TURNSTILE_SITE_KEY: "",
    };

    const res = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "frontend", "build-landing.js"), "--out", outDir],
      {
        cwd: repoRoot,
        env,
        encoding: "utf8",
      }
    );

    expect(res.status).toBe(1);
    expect(res.stderr).toContain(message);
  });
});

describe("landing asset minification", () => {
  const repoRoot = path.resolve(__dirname, "..", "..");
  const landingPath = path.join("docs", "marketing", "landing-v2");
  const sharedTokensPath = path.join("packages", "ui", "src", "tokens.css");
  let fixtureRoot;
  let outDir;

  beforeEach(() => {
    fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "landing-minify-"));
    outDir = path.join(fixtureRoot, "dist");
    fs.cpSync(path.join(repoRoot, landingPath), path.join(fixtureRoot, landingPath), { recursive: true });
    fs.mkdirSync(path.join(fixtureRoot, "docs", "marketing", "brand"));
    fs.mkdirSync(path.join(fixtureRoot, path.dirname(sharedTokensPath)), { recursive: true });
    fs.copyFileSync(path.join(repoRoot, sharedTokensPath), path.join(fixtureRoot, sharedTokensPath));
  });

  afterEach(() => {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  });

  function build() {
    return spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "frontend", "build-landing.js"), "--out", outDir],
      {
        cwd: fixtureRoot,
        encoding: "utf8",
        env: {
          ...process.env,
          ENV_FILE: "",
          DEPLOY_ENV: "",
          NEXT_PUBLIC_SUPABASE_URL: "",
          LANDING_SITE_URL: "https://example.com",
          LANDING_CONTACT_ENDPOINT: "https://example.com/marketing-lead-intake",
          LANDING_TENANT_SIGNUP_ENDPOINT: "https://example.com/tenant-signup-intake",
        },
      }
    );
  }

  test("emits minified landing scripts and stylesheet", () => {
    const assets = [
      ["app.css", /^app\.[a-f0-9]{8}\.css$/, ".minify-fixture { color: red; }", ".minify-fixture{color:red}"],
      ["app.js", /^app\.[a-f0-9]{8}\.js$/, "window.minifyFixture = 42;", "window.minifyFixture=42"],
      ["content.js", /^content-home\.[a-f0-9]{8}\.js$/, "window.MASARX_LANDING.minifyFixture = 42;", "minifyFixture:42"],
      ["content.js", /^content-track\.[a-f0-9]{8}\.js$/, "window.MASARX_LANDING.minifyFixture = 42;", "minifyFixture:42"],
    ];
    for (const [sourceFile, , snippet] of assets) {
      fs.appendFileSync(
        path.join(fixtureRoot, landingPath, sourceFile),
        `\n/* minification fixture comment */\n${snippet}\n`
      );
    }

    const result = build();
    expect({ status: result.status, stderr: result.stderr }).toMatchObject({ status: 0 });
    const outputFiles = fs.readdirSync(outDir);
    for (const [, outputPattern, , minifiedSnippet] of assets) {
      const outputFile = outputFiles.find((file) => outputPattern.test(file));
      expect(outputFile).toBeDefined();
      const output = fs.readFileSync(path.join(outDir, outputFile), "utf8");
      expect(output).toContain(minifiedSnippet);
      expect(output).not.toContain("minification fixture comment");
    }
  });

  test.each(["app.js", "content.js"])("fails the build with the esbuild diagnostic for %s", (sourceFile) => {
    fs.writeFileSync(path.join(fixtureRoot, landingPath, sourceFile), "const invalid = ;\n");

    const result = build();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Transform failed");
    expect(result.stderr).toContain(`${sourceFile}:1:`);
    expect(result.stderr).toContain('ERROR: Unexpected ";"');
    expect(fs.existsSync(path.join(outDir, "index.html"))).toBe(false);
  });
});
