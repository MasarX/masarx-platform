// #2300: the FieldOps role-switch errors and the live operations status lines read the FieldOps catalog in EN and
// AR, the role-switch notice never shows server text, and the live operations readout lines meant for support show
// only when diagnostics are on.
import * as fs from "node:fs";
import * as path from "node:path";

import { AR_STRINGS } from "../../../apps/fieldops/src/i18n/strings-ar";
import { EN_STRINGS } from "../../../apps/fieldops/src/i18n/strings-en";
import {
  formatFieldOpsRoleSwitchFailure,
  isMobileV2RpcAccessDenied,
} from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";

const REPO_ROOT = path.resolve(__dirname, "../../..");
const APP = fs.readFileSync(
  path.join(REPO_ROOT, "apps/fieldops/App.tsx"),
  "utf8",
);
const PREVIEW = fs.readFileSync(
  path.join(REPO_ROOT, "apps/fieldops/src/mobile-v2-preview-screen.tsx"),
  "utf8",
);

const NOT_ASSIGNED = {
  en: "This role is not assigned to your account",
  ar: "هذا الدور غير مُسند إلى حسابك",
} as const;
const SWITCH_FAILED_BODY = {
  en: "Your active role did not change. Try again, or contact your dispatcher if it keeps failing.",
  ar: "لم يتغيّر دورك النشط. حاول مرة أخرى، أو تواصل مع مسؤول الإرسال إذا تكرر ذلك.",
} as const;
const SWITCH_DENIED_BODY = {
  en: "You can't switch to this role on this device. Contact your dispatcher.",
  ar: "لا يمكنك التبديل إلى هذا الدور على هذا الجهاز. تواصل مع مسؤول الإرسال.",
} as const;

const MESSAGES = [
  ["more.roleNotAssigned", NOT_ASSIGNED.en, NOT_ASSIGNED.ar],
  ["more.roleSwitchFailed", "Role switch failed", "تعذّر تبديل الدور"],
  ["more.roleSwitchFailedBody", SWITCH_FAILED_BODY.en, SWITCH_FAILED_BODY.ar],
  ["more.roleSwitchDeniedBody", SWITCH_DENIED_BODY.en, SWITCH_DENIED_BODY.ar],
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
  [
    "shell.liveSources.ready",
    "Live updates are on.",
    "التحديثات المباشرة مفعّلة.",
  ],
] as const;

// The three 42501 messages `ui_set_fieldops_active_role_v1` raises
// (supabase/migrations/20260913094000_fieldops_active_role_v1.sql). They share SQLSTATE 42501 and carry no hint,
// detail or other field to tell them apart, so the app shows one body true for all three.
const TENANT_CONTEXT =
  "ui_set_fieldops_active_role_v1 requires authenticated tenant context";
const DEVICE_NOT_OWNED =
  "ui_set_fieldops_active_role_v1 device is not active and owned";
const NOT_ELIGIBLE = "ui_set_fieldops_active_role_v1 role is not eligible";
// Synthetic: any other database failure.
const OTHER_FAILURE = "ui_set_fieldops_active_role_v1 failed";

// What `client.rpc` returns at @supabase/postgrest-js 2.119.0 without `throwOnError`, the mode App.tsx uses: the
// parsed PostgREST body, a plain object rather than an Error.
function postgrestError(message: string, code: string) {
  return { message, code, details: null, hint: null };
}
// What the same call returns when the request never gets a response.
const TRANSPORT_FAILURE = {
  message: "FetchError: Network request failed",
  code: "",
  details: "",
  hint: "",
};

// What `callRpc` in mobile-v2-rpc-hooks.ts throws: an Error carrying the same `code`.
function rpcError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code, details: null, hint: null });
}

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
      /Work mode unavailable|Live sources could not be loaded|Loading scoped live sources|No visible live records|Live sources are not available|One or more scoped sources failed|Live updates are on/,
    );
    expect(APP).toContain(
      "showMobileNotice(strings.more.roleSwitchFailed, formatFieldOpsRoleSwitchFailure(error, strings));",
    );
    for (const key of [
      "loadFailed",
      "loading",
      "empty",
      "absent",
      "partialFailure",
      "ready",
    ]) {
      expect(APP).toContain(`{strings.shell.liveSources.${key}}`);
    }
  });

  test("the role-switch notice body never passes the server error text through", () => {
    const notices = APP.split("\n").filter((line) =>
      line.includes("showMobileNotice(strings.more.roleSwitchFailed"),
    );
    expect(notices).toHaveLength(1);
    expect(notices[0]).not.toMatch(
      /formatUnknownError|readRawErrorText|error\.message/,
    );
  });

  test("the postgrest fixtures are plain objects, as App.tsx receives them", () => {
    for (const fixture of [
      postgrestError(NOT_ELIGIBLE, "42501"),
      TRANSPORT_FAILURE,
    ]) {
      expect(fixture).not.toBeInstanceOf(Error);
    }
  });

  test.each([
    [postgrestError(NOT_ELIGIBLE, "42501"), true],
    [rpcError(NOT_ELIGIBLE, "42501"), true],
    [postgrestError(OTHER_FAILURE, "22023"), false],
    [TRANSPORT_FAILURE, false],
    ["42501", false],
    [null, false],
  ] as const)(
    "isMobileV2RpcAccessDenied reads the code of %p",
    (error, expected) => {
      expect(isMobileV2RpcAccessDenied(error)).toBe(expected);
    },
  );

  test.each([
    [
      "role not eligible (postgrest 42501)",
      postgrestError(NOT_ELIGIBLE, "42501"),
      SWITCH_DENIED_BODY,
    ],
    [
      "device not active and owned (postgrest 42501)",
      postgrestError(DEVICE_NOT_OWNED, "42501"),
      SWITCH_DENIED_BODY,
    ],
    [
      "missing tenant context (postgrest 42501)",
      postgrestError(TENANT_CONTEXT, "42501"),
      SWITCH_DENIED_BODY,
    ],
    [
      "other database error (postgrest P0001)",
      postgrestError(OTHER_FAILURE, "P0001"),
      SWITCH_FAILED_BODY,
    ],
    [
      "network failure (postgrest transport)",
      TRANSPORT_FAILURE,
      SWITCH_FAILED_BODY,
    ],
    [
      "role not eligible (Error carrying 42501)",
      rpcError(NOT_ELIGIBLE, "42501"),
      SWITCH_DENIED_BODY,
    ],
    [
      "network failure (thrown TypeError)",
      new TypeError("Network request failed"),
      SWITCH_FAILED_BODY,
    ],
    ["unknown value", null, SWITCH_FAILED_BODY],
  ] as const)(
    "a %s failure reads a catalog body in EN and AR, never the server text",
    (_name, error, expected) => {
      const en = formatFieldOpsRoleSwitchFailure(error, EN_STRINGS);
      const ar = formatFieldOpsRoleSwitchFailure(error, AR_STRINGS);
      expect(en).toBe(expected.en);
      expect(ar).toBe(expected.ar);
      expect(ar).not.toMatch(/[A-Za-z]/);
      // A 42501 never names a cause the server did not tell the app apart from the others.
      expect([en, ar]).not.toContain(NOT_ASSIGNED.en);
      expect([en, ar]).not.toContain(NOT_ASSIGNED.ar);
      for (const body of [en, ar]) {
        expect(body).not.toMatch(
          /ui_set_fieldops_active_role_v1|eligible|owned|tenant|42501|P0001|Network request failed/,
        );
      }
    },
  );

  test("the live operations card always carries one status line; the readout shows only when diagnostics are on", () => {
    const gate = APP.indexOf(
      "{diagnosticsEnabled ? (",
      APP.indexOf("{strings.shell.liveSources.absent}"),
    );
    expect(gate).toBeGreaterThan(-1);
    const gateEnd = APP.indexOf(") : null}", gate);
    const gated = APP.slice(gate, gateEnd);
    for (const label of [
      "{strings.app.diagnosticsWork}",
      "{strings.app.pickupIdentity}",
      "{strings.app.driverVehicle}",
      "{strings.app.throughputMinutes}",
    ]) {
      expect(gated).toContain(label);
      expect(APP.split(label)).toHaveLength(2);
    }
    // A partial failure replaces the ready summary; both sit above the gate, outside it.
    const status = APP.slice(
      APP.indexOf("{strings.shell.liveSources.absent}"),
      gate,
    );
    expect(status).toMatch(
      /liveOperationsQuery\.data\.state === "error" \? \(\s*<Text style=\{styles\.error\}>\{strings\.shell\.liveSources\.partialFailure\}<\/Text>\s*\) : \(\s*<Text style=\{styles\.noticeSubtext\}>\{strings\.shell\.liveSources\.ready\}<\/Text>\s*\)\}/,
    );
    expect(gated).not.toMatch(/liveSources\.(partialFailure|ready)/);
    expect(APP.split("{strings.shell.liveSources.ready}")).toHaveLength(2);
    expect(
      APP.split("{strings.shell.liveSources.partialFailure}"),
    ).toHaveLength(2);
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
