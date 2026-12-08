"use strict";
// Playwright globalSetup for the design-capture harness: fail before any
// capture runs when either server is down, and name which one.

const { servers } = require("./servers.js");

async function failure(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    return response.ok ? null : `HTTP ${response.status}`;
  } catch (error) {
    return error?.cause?.code || error?.cause?.message || error?.message || "unreachable";
  }
}

module.exports = async function preflight() {
  const down = [];
  for (const server of servers) {
    const reason = await failure(server.url);
    if (reason) down.push(`${server.name} is not reachable at ${server.url} (${reason}); start it or set ${server.env}.`);
  }
  if (down.length) {
    throw new Error(`FieldOps design capture needs both servers running:\n- ${down.join("\n- ")}`);
  }
};
