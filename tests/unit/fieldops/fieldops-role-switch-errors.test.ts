// #2300: the FieldOps role-switch errors and the live operations status lines read the FieldOps catalog in EN and
// AR, and the live operations readout lines meant for support show only when diagnostics are on.
import * as fs from "node:fs";
import * as path from "node:path";

import { AR_STRINGS } from "../../../apps/fieldops/src/i18n/strings-ar";
import { EN_STRINGS } from "../../../apps/fieldops/src/i18n/strings-en";

const REPO_ROOT = path.resolve(__dirname, "../../..");
const APP = fs.readFileSync(
  path.join(REPO_ROOT, "apps/fieldops/App.tsx"),
  "utf8",
);
const PREVIEW = fs.readFileSync(
  path.join(REPO_ROOT, "apps/fieldops/src/mobile-v2-preview-screen.tsx"),
  "utf8",
);

const MESSAGES = [
  [
    "more.roleNotAssigned",
    "This role is not assigned to your account",
    "هذا الدور غير مُسند إلى حسابك",
  ],
  ["more.roleSwitchFailed", "Role switch failed", "تعذّر تبديل الدور"],
  [
    "shell.liveSources.loadFailed",
    "Live sources could not be loaded.",
    "تعذّر تحميل المصادر المباشرة.",
  ],
  [
    "shell.liveSources.loading",
    "Loading scoped live sources…",
    "جارٍ تحميل المصادر المباشرة ضمن نطاقك…",
  ],
  [
    "shell.liveSources.empty",
    "No visible live records in this scope.",
    "لا توجد سجلات مباشرة ظاهرة في هذا النطاق.",
  ],
  [
    "shell.liveSources.absent",
    "Live sources are not available for this scope.",
    "المصادر المباشرة غير متاحة لهذا النطاق.",
  ],
  [
    "shell.liveSources.partialFailure",
    "One or more scoped sources failed.",
    "تعذّر تحميل مصدر واحد أو أكثر ضمن هذا النطاق.",
  ],
] as const;

function read(strings: unknown, key: string): unknown {
  return key
    .split(".")
    .reduce<unknown>(
      (node, part) => (node as Record<string, unknown> | undefined)?.[part],
      strings,
    );
}

describe("FieldOps role-switch and live operations messages (#2300)", () => {
  test.each(MESSAGES)(
    "%s reads the FieldOps catalog in EN and AR",
    (key, en, ar) => {
      expect(read(EN_STRINGS, key)).toBe(en);
      expect(read(AR_STRINGS, key)).toBe(ar);
      expect(read(AR_STRINGS, key)).not.toMatch(/[A-Za-z]/);
    },
  );

  test("App.tsx shows the role-switch notice and live source states only through the catalog", () => {
    expect(APP).not.toMatch(
      /Work mode unavailable|Live sources could not be loaded|Loading scoped live sources|No visible live records|Live sources are not available|One or more scoped sources failed/,
    );
    expect(APP).toContain(
      "showMobileNotice(strings.more.roleSwitchFailed, formatUnknownError(error));",
    );
    for (const key of [
      "loadFailed",
      "loading",
      "empty",
      "absent",
      "partialFailure",
    ]) {
      expect(APP).toContain(`{strings.shell.liveSources.${key}}`);
    }
  });

  test("the live operations readout shows only when diagnostics are on; the partial failure always shows", () => {
    const gate = APP.indexOf(
      "{diagnosticsEnabled ? (",
      APP.indexOf("{strings.shell.liveSources.absent}"),
    );
    expect(gate).toBeGreaterThan(-1);
    const gateEnd = APP.indexOf(") : null}", gate);
    const gated = APP.slice(gate, gateEnd);
    for (const label of [
      "Work: ",
      "Pickup identity: ",
      "Driver / vehicle: ",
      "Throughput / minutes: ",
    ]) {
      expect(gated).toContain(label);
      expect(APP.split(`>${label}`)).toHaveLength(2);
    }
    expect(gated).not.toContain("liveSources.partialFailure");
    expect(
      APP.indexOf("{strings.shell.liveSources.partialFailure}"),
    ).toBeGreaterThan(gateEnd);
  });

  test("the preview screen's role-switch toasts read the catalog", () => {
    expect(PREVIEW).not.toMatch(
      /This role is not assigned to your account|"Role switch failed"/,
    );
    expect(PREVIEW).toContain("message: strings.more.roleNotAssigned,");
    expect(PREVIEW).toContain(
      "message: formatMobileV2UserError(error, strings.more.roleSwitchFailed),",
    );
  });
});
