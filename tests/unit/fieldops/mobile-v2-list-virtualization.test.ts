import { readFileSync } from "node:fs";
import { resolve } from "node:path";

function source(file: string): string {
  return readFileSync(resolve(__dirname, "../../../apps/fieldops/src", file), "utf8");
}

describe("FieldOps bulk lists", () => {
  test.each([
    ["mobile-v2-route-screen.tsx", "rows", "item.id"],
    ["mobile-v2-cod-ledger-screen.tsx", "stops", "item.id"],
    ["mobile-v2-inbox-screen.tsx", "inbox.items", "item.id"],
  ])("%s uses a bounded virtualized list with stable identity", (file, data, key) => {
    const code = source(file);
    expect(code).toContain("FlatList");
    expect(code).toContain(`data={${data}}`);
    expect(code).toContain(`keyExtractor={(item) => ${key}}`);
    expect(code).toContain("initialNumToRender");
    expect(code).toContain("maxToRenderPerBatch");
    expect(code).toContain("windowSize");
  });

  test("pickups use the shared bounded virtualized screen with stable IDs", () => {
    const code = source("mobile-v2-pickups-screen.tsx");
    expect(code).toContain("HkVirtualizedScreen");
    expect(code).toContain("data={visible}");
    expect(code).toContain("keyExtractor={(item) => item.id}");
    expect(source("mobile-v2-hub-kit.tsx")).toContain("initialNumToRender={10}");
  });

  test("hub pickup queue uses stable identity and a bounded horizontal window", () => {
    const code = source("mobile-v2-hub-pickup-screen.tsx");
    expect(code).toContain('testID="mobile-v2-hub-pickup-queue"');
    expect(code).toContain("data={queue}");
    expect(code).toContain("keyExtractor={(item) => item.id}");
    expect(code).toContain("removeClippedSubviews");
  });
});
