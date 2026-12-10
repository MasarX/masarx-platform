const fs = require("node:fs");
const path = require("node:path");
const { parse } = require("yaml");

const root = path.resolve(__dirname, "../../..");
const workflow = parse(
  fs.readFileSync(path.join(root, ".github/workflows/public-ci.yml"), "utf8"),
);
const visual = workflow.jobs["visual-baselines"];
const lock = require("../../../package-lock.json");

test("regenerates Console V2 candidates with the lockfile Playwright version in a digest-pinned container", () => {
  const version = lock.packages["node_modules/@playwright/test"].version;
  expect(
    visual.container.image.startsWith(
      `mcr.microsoft.com/playwright:v${version}-noble@sha256:`,
    ),
  ).toBe(true);
  expect(visual.container.image).toMatch(/@sha256:[a-f0-9]{64}$/);
  expect(
    visual.steps.some((step) => step.uses === "./.github/actions/ci-chromium"),
  ).toBe(false);
  expect(workflow.jobs["ci-gate"].needs).toContain("visual-baselines");
});

test("uploads only reviewable Console V2 candidates after successful regeneration", () => {
  const run = visual.steps.findIndex(
    (step) => step.run === "node scripts/ci-hosted/tasks.cjs visual",
  );
  const upload = visual.steps.findIndex(
    (step) => step.name === "Upload visual-baselines",
  );
  expect(run).toBeGreaterThan(-1);
  expect(upload).toBeGreaterThan(run);
  expect(visual.steps[upload]).toMatchObject({
    if: "success()",
    with: {
      name: "visual-baselines-${{ github.run_id }}-${{ github.run_attempt }}",
      path: "apps/console-v2/tests/visual/**/*-snapshots/*.png",
      "if-no-files-found": "error",
      "retention-days": 1,
    },
  });
});
