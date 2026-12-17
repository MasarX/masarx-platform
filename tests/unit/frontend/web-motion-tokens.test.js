const fs = require("node:fs");
const path = require("node:path");
const postcss = require("postcss");
const tailwindcss = require("tailwindcss");
const preset = require("../../../packages/ui/tailwind-preset");
const { readSharedUiTokenCss } = require("../../../scripts/frontend/landing-shared-tokens");

const root = path.resolve(__dirname, "../../..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

function durations(css) {
  const result = {};
  postcss.parse(css).walkDecls(/^--(ui-dur|dur|table-transition)/, ({ prop, value }) => {
    expect(result).not.toHaveProperty(prop);
    result[prop] = value;
  });
  return result;
}

test("the landing build ships the Console V2 scale and each surface aliases it", () => {
  expect(durations(readSharedUiTokenCss(root))).toEqual({
    "--ui-dur-fast": "100ms",
    "--ui-dur-base": "160ms",
    "--ui-dur-drawer": "220ms",
  });
  expect(durations(read("apps/console-v2/src/styles/tokens.css"))).toEqual({
    "--dur-fast": "var(--ui-dur-fast)",
    "--dur-base": "var(--ui-dur-base)",
    "--dur-drawer": "var(--ui-dur-drawer)",
  });
  expect(durations(read("packages/ui/src/styles.css"))).toEqual({
    "--table-transition-fast": "var(--ui-dur-fast)",
    "--table-transition-normal": "var(--ui-dur-base)",
  });
  expect(durations(read("docs/marketing/landing-v2/app.css"))).toEqual({
    "--dur-fast": "var(--ui-dur-fast)",
    "--dur": "var(--ui-dur-base)",
    "--dur-slow": "var(--ui-dur-drawer)",
  });
});

test("shared transitions and motion-safe animations keep their keyframes, easing and fill", async () => {
  const animations = {
    "fade-in": "fade-in var(--ui-dur-base) ease-out",
    "fade-up": "fade-up var(--ui-dur-base) ease-out",
    "scale-in": "scale-in var(--ui-dur-base) ease-out",
    "drawer-fade-in": "fade-in var(--ui-dur-drawer) ease-out",
    "slide-up": "slide-up var(--ui-dur-drawer) ease-out",
    "slide-down": "slide-down var(--ui-dur-drawer) ease-in forwards",
    "slide-in-right": "slide-in-right var(--ui-dur-drawer) ease-out",
    "slide-out-right": "slide-out-right var(--ui-dur-drawer) ease-in forwards",
    "pulse-dot": "pulse-dot 1.5s ease-in-out infinite",
    shimmer: "shimmer 2s ease-in-out infinite",
  };
  const classes = Object.keys(animations).map((name) => "motion-safe:animate-" + name);
  const result = await postcss([
    tailwindcss({ presets: [preset], content: [{ raw: ["transition", ...classes].join(" ") }] }),
  ]).process("@tailwind utilities;", { from: undefined });

  expect(result.css).toContain("transition-duration: var(--ui-dur-base)");
  const generated = {};
  result.root.walkAtRules("media", (media) => {
    if (media.params !== "(prefers-reduced-motion: no-preference)") return;
    media.walkDecls("animation", (decl) => {
      generated[decl.parent.selector.split("animate-")[1]] = decl.value;
    });
  });
  expect(generated).toEqual(animations);
});
