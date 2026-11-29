/** Verify that the authenticated FieldOps V2 gate mounts the V2 driver shell (#974). */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AR_STRINGS, EN_STRINGS } from "../../../apps/fieldops/src/i18n";

const APP_TSX = readFileSync(join(__dirname, "../../../apps/fieldops/App.tsx"), "utf8");

function gateSlice(): string {
  const themeOpen = APP_TSX.indexOf("<MobileThemeBoot");
  const themeClose = APP_TSX.indexOf("</MobileThemeBoot>", themeOpen);
  const open = APP_TSX.indexOf("<FieldOpsV2Gate", themeOpen);
  const close = APP_TSX.indexOf("</FieldOpsV2Gate>", open);
  expect(themeOpen).toBeGreaterThan(-1);
  expect(open).toBeGreaterThan(themeOpen);
  expect(close).toBeGreaterThan(open);
  expect(close).toBeLessThan(themeClose);
  return APP_TSX.slice(open, close);
}

describe("FieldOps V2 gate after sign-in", () => {
  it("V2 on mounts MobileV2NativeShell with the live client, outbox, policy context and theme values", () => {
    const gate = gateSlice();
    expect(gate).toMatch(/enabled=\{fieldOpsV2Authorized\}/);
    const shellIdx = gate.indexOf("<MobileV2NativeShell");
    expect(shellIdx).toBeGreaterThan(gate.indexOf("{strings.bootstrap.v2Disabled}"));
    const shell = gate.slice(shellIdx);
    expect(shell).toMatch(/supabase=\{client\}/);
    expect(shell).toMatch(/outbox=\{outbox\}/);
    expect(shell).toMatch(/policyContext=\{mobileShellPolicyContext\}/);
    expect(shell).toMatch(/activeRole=\{normalizeMobileV2Role\(/);
    expect(shell).toMatch(/selectedThemeMode=\{selectedThemeMode\}/);
    expect(shell).toMatch(/themeTokens=\{themeTokens\}/);
    expect(shell).toMatch(/appliedTheme=\{appliedTheme\}/);
    expect(gate).not.toMatch(/<BootstrapAuthed[\s/>]/);
  });

  it("V2 on passes the app's outbox, cache and query client as localStores so sign-out clears them (#997)", () => {
    const gate = gateSlice();
    const shell = gate.slice(gate.indexOf("<MobileV2NativeShell"));
    expect(shell).toMatch(/localStores=\{\{ outboxStore, cacheStore, appQueryClient: queryClient \}\}/);
  });

  it("V2 off keeps the translated not-enabled message", () => {
    const gate = gateSlice();
    const disabled = gate.slice(gate.indexOf("disabled={("), gate.indexOf("<MobileV2NativeShell"));
    expect(disabled).toMatch(/\{strings\.bootstrap\.v2Disabled\}/);
    expect(EN_STRINGS.bootstrap.v2Disabled).toBe("FieldOps V2 is not enabled for this workspace.");
    expect(AR_STRINGS.bootstrap.v2Disabled.length).toBeGreaterThan(0);
    expect(AR_STRINGS.bootstrap.v2Disabled).not.toBe(EN_STRINGS.bootstrap.v2Disabled);
  });
});
