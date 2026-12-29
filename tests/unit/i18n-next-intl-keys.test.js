const fs = require("node:fs");
const path = require("node:path");

const REPO_ROOT = path.resolve(__dirname, "..", "..");

const CATALOG_DIRS = [
  "packages/config/messages",
  "apps/console/messages",
  "apps/portal/messages",
];

function collectJsonFiles(dirPath, out = []) {
  if (!fs.existsSync(dirPath)) return out;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      collectJsonFiles(fullPath, out);
    } else if (entry.isFile() && entry.name.endsWith(".json")) {
      out.push(fullPath);
    }
  }
  return out;
}

function findDottedKeys(node, pathPrefix = "") {
  const dotted = [];
  if (!node || typeof node !== "object" || Array.isArray(node)) return dotted;
  for (const [key, value] of Object.entries(node)) {
    const nextPath = pathPrefix ? `${pathPrefix} > ${key}` : key;
    if (key.includes(".")) {
      dotted.push(nextPath);
    }
    dotted.push(...findDottedKeys(value, nextPath));
  }
  return dotted;
}

const EXPECTED_DASHBOARD_COMMAND_LABELS = [
  ["route_runs.assign", "Assign run", "إسناد التشغيل"],
  ["route_runs.confirm_departure", "Confirm departure", "تأكيد المغادرة"],
  ["warehouse_transfers.dispatch", "Dispatch transfer", "ترحيل التحويل"],
  ["shipments.edit", "Edit shipment", "تعديل الشحنة"],
  ["workflow.bindings", "Bindings & triggers", "الارتباطات والمشغلات"],
  ["route_plans.solve_sequence", "Optimize sequence", "تحسين تسلسل المسار"],
  ["route_plans.publish", "Publish execution pack", "نشر حزمة التنفيذ"],
  ["route_stops.reassign", "Reassign stops", "إعادة إسناد المحطات"],
  ["route_plans.rebalance", "Rebalance route plan", "إعادة موازنة خطة المسار"],
  ["warehouse_transfers.reconcile_destination", "Reconcile transfer", "مطابقة التحويل"],
  ["user_devices.revoke", "Revoke device", "إلغاء صلاحية الجهاز"],
  ["warehouse_transfers.scan_arrival", "Scan arrival", "مسح الوصول"],
  ["warehouse_transfers.scan_departure", "Scan departure", "مسح المغادرة"],
  ["tasks.transition", "Transition task", "نقل المهمة"],
  ["shipments.reschedule", "Reschedule shipments", "إعادة جدولة الشحنات"],
];

describe("next-intl catalog keys", () => {
  test("forbids period characters in every next-intl message catalog key", () => {
    const files = CATALOG_DIRS.flatMap((relDir) =>
      collectJsonFiles(path.join(REPO_ROOT, relDir)),
    ).sort();

    expect(files.length).toBeGreaterThan(0);

    const violations = [];
    for (const filePath of files) {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      const dotted = findDottedKeys(parsed);
      for (const keyPath of dotted) {
        violations.push(`${path.relative(REPO_ROOT, filePath)}: ${keyPath}`);
      }
    }

    expect(violations).toEqual([]);
  });

  test("resolves normalized dashboard command labels in English and Arabic via next-intl with zero errors", async () => {
    const { createTranslator } = await import("next-intl");
    const enMessages = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "packages/config/messages/en.json"),
        "utf8",
      ),
    );
    const arMessages = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "packages/config/messages/ar.json"),
        "utf8",
      ),
    );

    const errors = [];
    const onError = (err) => {
      errors.push({ code: err?.code, message: err?.message });
    };

    const enT = createTranslator({
      locale: "en",
      messages: enMessages,
      namespace: "ui.dashboard.commandLabels",
      onError,
    });
    const arT = createTranslator({
      locale: "ar",
      messages: arMessages,
      namespace: "ui.dashboard.commandLabels",
      onError,
    });

    for (const [commandKey, expectedEn, expectedAr] of EXPECTED_DASHBOARD_COMMAND_LABELS) {
      const normalizedKey = commandKey.replace(/\./g, "_");
      expect(enT.has(normalizedKey)).toBe(true);
      expect(enT(normalizedKey)).toBe(expectedEn);
      expect(arT.has(normalizedKey)).toBe(true);
      expect(arT(normalizedKey)).toBe(expectedAr);
    }

    expect(errors).toEqual([]);
  });
});
