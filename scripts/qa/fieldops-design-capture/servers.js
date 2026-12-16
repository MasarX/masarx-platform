"use strict";
// Single source for the local FieldOps design-capture harness: the two
// servers it reads and the folder it writes for the diff scripts
// (`scripts/qa/fieldops-v2-pixel-diff.js`, `fieldops-v2-element-diff.js`).
// The harness is local-only (#2151): no CI config runs it, and it starts
// no server itself.

const path = require("node:path");

// objectives:allow LOCALHOST Justification: the design prototype is served by hand on this machine; it is not in the repo.
const DEFAULT_DESIGN_URL = "http://localhost:8090";
// objectives:allow LOCALHOST Justification: same local Expo web default as playwright.fieldops.config.ts.
const DEFAULT_APP_URL = "http://127.0.0.1:8081";

function serverUrl(name, fallback) {
  const value = process.env[name]?.trim() || fallback;
  try {
    const parsed = new URL(value);
    return (parsed.origin + parsed.pathname).replace(/\/+$/, "");
  } catch (error) {
    throw new Error(`Invalid ${name} "${value}". Expected an absolute URL.`, { cause: error });
  }
}

const designUrl = serverUrl("FIELDOPS_DESIGN_URL", DEFAULT_DESIGN_URL);
const appUrl = serverUrl("FIELDOPS_BASE_URL", DEFAULT_APP_URL);

module.exports = Object.freeze({
  designUrl,
  appUrl,
  outDir: path.join(__dirname, "__screenshots__", "visual-diff"),
  servers: Object.freeze([
    { name: "design prototype server", env: "FIELDOPS_DESIGN_URL", url: `${designUrl}/canvas.html` },
    { name: "FieldOps app server", env: "FIELDOPS_BASE_URL", url: `${appUrl}/` },
  ]),
});
