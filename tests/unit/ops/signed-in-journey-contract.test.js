const { readFileSync } = require("node:fs");
const { join, resolve } = require("node:path");

const root = resolve(__dirname, "../../..");

const contracts = [
  {
    file: "tests/e2e/console-signed-in-coverage.spec.ts",
    signIn: "strictConsoleSignIn",
    routes: [
      "/",
      "/commands/shipments.create",
      "/operate/shipments",
      "/operations/shipment-amend-cancel",
      "/resources/shipments/new",
    ],
    markers: [
      "console-dashboard-ready",
      "console-dashboard-module-finance-settlements",
      "captureRouteEvidence",
    ],
  },
  {
    file: "tests/e2e/console-pickup-batch2.spec.ts",
    signIn: "strictConsoleSignIn",
    routes: [
      "/operations/routes",
      "/operations/pickups/waves",
      "/operations/pickups/requests",
    ],
    markers: [
      'prefix: "console-route-operations"',
      'prefix: "console-pickup-waves"',
      'prefix: "console-pickup-requests"',
      "captureRouteEvidence",
    ],
  },
  {
    file: "tests/e2e/portal-signed-in-coverage.spec.ts",
    signIn: "strictPortalSenderSignIn",
    routes: ["/resources/shipments"],
    markers: [
      "sender_user",
      "strictPortalSenderSignIn",
      "portal-resource-ready",
      "excludedReference",
      "captureRouteEvidence",
    ],
  },
];

test.each(contracts)(
  "$file remains a live signed-in product journey",
  ({ file, signIn, routes, markers }) => {
    const source = readFileSync(join(root, file), "utf8");

    expect(source).toContain(`import { expect, test }`);
    expect(source).toContain(signIn);
    expect(source).not.toMatch(/test\.(?:skip|fixme)\s*\(/);
    expect(source).not.toMatch(/describe\.(?:skip|fixme)\s*\(/);
    for (const route of routes) expect(source).toContain(JSON.stringify(route));
    for (const marker of markers) expect(source).toContain(marker);
  },
);
