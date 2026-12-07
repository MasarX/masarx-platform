import sharedAr from "../../packages/config/messages/ar.json";
import sharedEn from "../../packages/config/messages/en.json";
import consoleAr from "../../apps/console/messages/ar.json";
import consoleEn from "../../apps/console/messages/en.json";
import portalAr from "../../apps/portal/messages/ar.json";
import portalEn from "../../apps/portal/messages/en.json";
import { messagePlaceholders } from "./icu-message-arguments";

// Explicit allow-list of non-Arabic strings that are intentionally kept in Latin script (#712).
// Pure placeholder/symbol templates (no Latin letters outside `{token}`) are allowed structurally.
const SHARED_LATIN_ALLOWED: Record<string, string> = {
  "ui.auth.signIn.emailPlaceholder": "RFC 2606 synthetic email placeholder",
  "ui.workflowStudio.create.fields.namePlaceholder":
    "machine workflow slug example",
  "ui.workflowStudio.overlapExplorer.filters.sourcePlaceholder":
    "machine field identifier example",
  "ui.workflowStudio.overlapExplorer.filters.eventPlaceholder":
    "machine event field name example",
  "ui.workflowStudio.triggers.workflowRuns.editor.statusesPlaceholder":
    "machine status tokens",
  "ui.workflowStudio.steps.builder.add.fields.handlerPlaceholder":
    "machine handler key identifier",
  "ui.workflowStudio.steps.builder.editor.routing.fields.nextOperationPlaceholder":
    "machine operation identifier",
  "ui.workflowStudio.steps.builder.editor.routing.fields.nextPriorityPlaceholder":
    "machine priority field identifier",
  "ui.workflowStudio.steps.builder.editor.routing.fields.nextDelayPlaceholder":
    "machine delay field identifier",
  "ui.workflowStudio.steps.builder.editor.metadata.modes.json":
    "data format acronym",
  "ui.accessPolicyEditor.roles.add.keyPlaceholder": "machine role key example",
  "ui.accessPolicyEditor.capabilities.add.keyPlaceholder":
    "machine capability key example",
  "ui.accessPolicyEditor.denies.add.capabilityPlaceholder":
    "machine capability key example",
  "ui.accessPolicyRequest.scope.typePlaceholder":
    "server scope type enum tokens",
  "ui.labelDesigner.studio.acceptedImages": "image format acronyms",
  "ui.labelDesigner.blockProps.code128": "barcode symbology standard",
  "ui.labelDesigner.blockProps.ean13": "barcode symbology standard",
  "ui.labelDesigner.blockProps.upcA": "barcode symbology standard",
  "ui.labelDesigner.blockProps.code39": "barcode symbology standard",
  "ui.labelDesigner.blockProps.pdf417": "barcode symbology standard",
  "ui.labelDesigner.blockProps.dataMatrix": "barcode symbology standard",
  "ui.marketplace.requestCreate.form.privatePoolIdsPlaceholder":
    "synthetic organization id example",
  "ui.marketplace.participantReview.inviteRedirectPlaceholder":
    "RFC 2606 synthetic callback URL example",
  "ui.mappingStudio.page.sourceTypes.csv": "data format acronym",
  "ui.mappingStudio.page.sourceTypes.xlsx": "spreadsheet format acronym",
  "ui.mappingStudio.page.sourceTypes.curl": "CLI tool name",
  "ui.mappingStudio.page.sourceTypes.openapi": "API specification name",
};

const ARABIC_RE = /[\u0600-\u06FF]/;

function flattenLeaves(value: unknown, prefix = ""): Record<string, string> {
  if (typeof value === "string") return { [prefix]: value };
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Invalid message leaf at ${prefix}`);
  }
  const out: Record<string, string> = {};
  for (const [key, child] of Object.entries(value)) {
    Object.assign(out, flattenLeaves(child, prefix ? `${prefix}.${key}` : key));
  }
  return out;
}

function isPurePlaceholderOrSymbol(value: string): boolean {
  const withoutPlaceholders = value.replace(/\{\w+\}/g, "");
  return !/[A-Za-z]/.test(withoutPlaceholders);
}

const CATALOGS = [
  {
    name: "packages/config/messages/ar.json",
    ar: sharedAr,
    en: sharedEn,
    latinAllowed: SHARED_LATIN_ALLOWED,
  },
  {
    name: "apps/console/messages/ar.json",
    ar: consoleAr,
    en: consoleEn,
    latinAllowed: {} as Record<string, string>,
  },
  {
    name: "apps/portal/messages/ar.json",
    ar: portalAr,
    en: portalEn,
    latinAllowed: {} as Record<string, string>,
  },
] as const;

describe("Arabic catalog completeness across shared, console, and portal catalogs (#712)", () => {
  it.each(CATALOGS)(
    "$name has exact key and placeholder parity with en.json",
    ({ ar, en }) => {
      const arLeaves = flattenLeaves(ar);
      const enLeaves = flattenLeaves(en);

      expect(Object.keys(arLeaves).sort()).toEqual(
        Object.keys(enLeaves).sort(),
      );

      for (const [key, enValue] of Object.entries(enLeaves)) {
        const arValue = arLeaves[key];
        expect(arValue).not.toContain("\uFFFD");
        expect(messagePlaceholders(arValue)).toEqual(
          messagePlaceholders(enValue),
        );
      }
    },
  );

  it.each(CATALOGS)(
    "$name translates every user-facing entry into Arabic",
    ({ ar, latinAllowed }) => {
      const arLeaves = flattenLeaves(ar);

      const untranslated = Object.entries(arLeaves)
        .filter(
          ([key, value]) =>
            !ARABIC_RE.test(value) &&
            !isPurePlaceholderOrSymbol(value) &&
            !(key in latinAllowed),
        )
        .map(([key]) => key);

      expect(untranslated).toEqual([]);

      const staleAllowListKeys = Object.keys(latinAllowed).filter(
        (key) => !(key in arLeaves) || ARABIC_RE.test(arLeaves[key]),
      );
      expect(staleAllowListKeys).toEqual([]);
    },
  );

  it("resolves translated Arabic values for dashboard, command catalog, tracking, console, and portal", () => {
    const shared = flattenLeaves(sharedAr);
    const consoleCatalog = flattenLeaves(consoleAr);
    const portalCatalog = flattenLeaves(portalAr);

    expect(shared["ui.resourcePage.titleDefault"]).toBe("المورد");
    expect(shared["ui.dashboard.unknown"]).toBe("غير معروف");
    expect(shared["ui.dashboard.healthChecks.identity.missing"]).toBe(
      "لم يتم رصد جلسة مستخدم.",
    );
    expect(shared["ui.dashboard.healthChecks.scope.missing"]).toBe(
      "نطاق الوصول مفقود.",
    );
    expect(shared["ui.dashboard.healthChecks.capabilities.missing"]).toBe(
      "لم يتم تحديد أي صلاحيات لهذه الجلسة.",
    );
    expect(shared["ui.dashboard.healthChecks.navigation.missing"]).toBe(
      "لم يُرجع سجل التنقل أي أقسام.",
    );
    expect(shared["ui.dashboard.healthChecks.commands.missing"]).toBe(
      "لم يُرجع سجل الأوامر أي أوامر.",
    );
    expect(shared["ui.dashboard.healthChecks.resources.missing"]).toBe(
      "لم يُرجع سجل قراءة الواجهة أي موارد.",
    );
    expect(shared["ui.dashboard.healthChecks.settings.missing"]).toBe(
      "معرّف تحديد الإعدادات مفقود؛ تحقّق من تسلسل الإعدادات.",
    );
    expect(shared["ui.commandCatalog.unknown"]).toBe("غير معروف");
    expect(shared["ui.commandPalette.sections.resources"]).toBe("الموارد");
    expect(shared["ui.tracking.form.label"]).toBe("رقم التتبع");

    expect(consoleCatalog["app.title"]).toBe("لوحة تحكم MasarX");
    expect(consoleCatalog["observability.trace.title"]).toBe(
      "الخط الزمني للتتبع",
    );
    expect(consoleCatalog["observability.workflowRun.steps.title"]).toBe(
      "خطوات التشغيل",
    );
    expect(
      consoleCatalog["observability.workflowRun.logs.controls.replayLabel"],
    ).toBe("خيارات إعادة التشغيل");

    expect(portalCatalog["app.title"]).toBe("بوابة MasarX");
    expect(portalCatalog["observability.workflowRun.title"]).toBe(
      "تشغيل سير العمل",
    );
    expect(portalCatalog["observability.workflowRun.steps.title"]).toBe(
      "خطوات التشغيل",
    );
    expect(
      portalCatalog["observability.workflowRun.logs.controls.replayLabel"],
    ).toBe("خيارات إعادة التشغيل");
  });
});
