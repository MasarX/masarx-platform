import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { signingCopy } from "./i18n/strings";

const SHARED_TOKENS_LABEL = "packages/ui/src/tokens.css";
let cachedSharedTokenStyles: string | null = null;

function readSharedTokensCss(): string {
  const fromMonorepoRoot = join(process.cwd(), "packages", "ui", "src", "tokens.css");
  if (existsSync(fromMonorepoRoot)) return readFileSync(fromMonorepoRoot, "utf8");
  const fromPortalApp = join(process.cwd(), "..", "..", "packages", "ui", "src", "tokens.css");
  if (existsSync(fromPortalApp)) return readFileSync(fromPortalApp, "utf8");
  throw new Error(`${SHARED_TOKENS_LABEL}: shared token source not found`);
}

function extractUiTokenDeclarations(css: string, selector: string): string[] {
  const normalized = `\n${css.replace(/\r\n/g, "\n")}`;
  const start = normalized.indexOf(`\n${selector} {`);
  if (start < 0) throw new Error(`${SHARED_TOKENS_LABEL}: missing "${selector}" block`);
  const open = normalized.indexOf("{", start);
  const close = normalized.indexOf("}", open);
  if (open < 0 || close < 0) throw new Error(`${SHARED_TOKENS_LABEL}: malformed "${selector}" block`);
  const declarations = normalized
    .slice(open + 1, close)
    .split(";")
    .map((declaration) => declaration.trim())
    .filter((declaration) => declaration.startsWith("--ui-"));
  if (declarations.length === 0) {
    throw new Error(`${SHARED_TOKENS_LABEL}: "${selector}" has no --ui-* tokens`);
  }
  return declarations;
}

function sharedTokenStyles(): string {
  if (cachedSharedTokenStyles !== null) return cachedSharedTokenStyles;
  const raw = readSharedTokensCss();
  const light = extractUiTokenDeclarations(raw, ":root");
  const dark = extractUiTokenDeclarations(raw, ':root[data-theme="dark"]');
  cachedSharedTokenStyles = [
    "  :root {",
    "    color-scheme: light dark;",
    ...light.map((declaration) => `    ${declaration};`),
    "  }",
    "  @media (prefers-color-scheme: dark) {",
    "    :root {",
    ...dark.map((declaration) => `      ${declaration};`),
    "    }",
    "  }",
  ].join("\n");
  return cachedSharedTokenStyles;
}

export function signingDocument(nonce: string, language: keyof typeof signingCopy = "en"): string {
  const text = signingCopy[language];
  const tokens = sharedTokenStyles();
  return `<!doctype html>
<html lang="${language}" dir="${language === "ar" ? "rtl" : "ltr"}">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${text.title}</title>
<style>
${tokens}
  * { box-sizing: border-box; }
  body { margin: 0; background: rgb(var(--ui-paper)); color: rgb(var(--ui-ink)); font: 1rem/1.5 system-ui, sans-serif; }
  [dir="rtl"] { letter-spacing: 0; }
  main { width: min(100% - 2rem, 34rem); margin: clamp(1rem, 8vh, 5rem) auto; background: rgb(var(--ui-surface)); border: 1px solid rgb(var(--ui-border)); box-shadow: var(--ui-shadow-soft); padding: clamp(1rem, 5vw, 2rem); border-radius: .75rem; }
  h1 { margin: 0 0 .5rem; font-size: clamp(1.5rem, 5vw, 2rem); line-height: 1.2; }
  p { color: rgb(var(--ui-muted)); }
  fieldset { border: 0; margin: 0; padding: 0; min-width: 0; }
  legend { font-weight: 700; padding: 0; color: rgb(var(--ui-ink)); }
  canvas { display: block; width: 100%; height: auto; background: rgb(var(--ui-paper)); color: rgb(var(--ui-ink)); border: 1px solid rgb(var(--ui-muted)); border-radius: .375rem; touch-action: none; }
  [aria-disabled="true"] { pointer-events: none; }
  button { min-height: 44px; padding: .5rem 1rem; margin-block-start: .75rem; margin-inline-end: .25rem; border-radius: .375rem; border: 1px solid rgb(var(--ui-accent)); background: rgb(var(--ui-surface)); color: rgb(var(--ui-accent)); font: inherit; font-weight: 600; cursor: pointer; }
  button:not(:disabled):hover { background: rgb(var(--ui-accent-soft)); }
  button[type="submit"] { background: rgb(var(--ui-accent)); border-color: rgb(var(--ui-accent)); color: rgb(var(--ui-accent-ink)); }
  button[type="submit"]:not(:disabled):hover { background: rgb(var(--ui-accent-hover)); border-color: rgb(var(--ui-accent-hover)); }
  button:disabled { opacity: .65; cursor: not-allowed; }
  #status[data-tone="success"] { color: rgb(var(--ui-success)); }
  #status[data-tone="error"] { color: rgb(var(--ui-danger)); }
  :focus-visible { outline: 3px solid rgb(var(--ui-accent)); outline-offset: 3px; }
</style>
<main>
  <h1 id="title">${text.title}</h1>
  <p>${text.description}</p>
  <form aria-labelledby="title">
    <fieldset disabled>
      <legend>${text.legend}</legend>
      <p id="instructions">${text.instructions}</p>
      <canvas width="480" height="192" tabindex="-1" role="application" aria-label="${text.pad}" aria-describedby="instructions" aria-disabled="true"></canvas>
      <button type="button" id="clear">${text.clear}</button>
      <button type="submit" disabled>${text.submit}</button>
    </fieldset>
  </form>
  <p role="status" id="status"
    data-unavailable="${text.unavailable}" data-drawing="${text.drawing}" data-paused="${text.paused}"
    data-cleared="${text.cleared}" data-sending="${text.sending}" data-ready="${text.ready}"
    data-received="${text.received}" data-expired="${text.expired}" data-failed="${text.failed}">${text.open}</p>
</main>
<script src="/delivery-signing.js" nonce="${nonce}" defer></script>
</html>`;
}
