// #1761: a number shown in FieldOps goes through the numeral policy with the
// display locale. The guard builds the FieldOps program from
// apps/fieldops/tsconfig.json and, in every .tsx file that reads the display
// locale, reports a number shown as is: a JSX child, a template or `+` in a JSX
// child, a text prop, a text-named binding or object property, or a `.replace`
// argument. It reports String() of a number anywhere except a key, testID or id
// attribute or property. A text scan adds toFixed(),
// toLocaleString() and bare counts. On main this fails: the Today screen alone
// shows seven String() values.
import { existsSync, readdirSync } from "node:fs";
import { basename, dirname, relative, resolve } from "node:path";
import * as ts from "typescript";

const APP = resolve(__dirname, "../../../apps/fieldops");
const LITERAL_BASELINE = resolve(__dirname, "../../../scripts/tooling/i18n-literal-baseline/apps/fieldops");
const RAW_NUMBER: ReadonlyArray<readonly [string, RegExp]> = [
  ["toFixed()", /\.toFixed\(/g],
  ["toLocaleString() without the policy", /\.toLocaleString\(\s*\)/g],
  ["a count inserted as is", /\{\s*[\w.?!]+\.length\s*\}/g],
];
// The text rule already reports these; the typed rule skips them so a site counts once.
const BARE_LENGTH = /^[\w.?!]+\.length$/;
const TEXT_PROP = /^(?:title|sub|subtitle|label|message|hint|placeholder|text|caption|value|aria-label|\w+(?:Label|Hint|Text|Title))$/;
const ID_NAME = /^(?:key|testID|id)$/;
const LOCALE_HOOK = /^(?:useMobileV2Theme|useOptionalMobileV2Theme)$/;
// Without these the checker types their values as `any` and a shown number passes unseen.
const MUST_RESOLVE = /^(?:react|react-native|@masarx\/.+)$/;
// QA ruling https://github.com/MasarX/masarx-platform/pull/1774#issuecomment-7403317366 (this file only):
// the build budget is at most twice the hosted build time and never above 180 s,
// and a build over 60 s moves the guard to the FieldOps typecheck step.
const BUILD_BUDGET_MS = 160_000;
const BUILD_LIMIT_MS = 60_000;

// #1806 moves these to the display locale with the catalog number functions.
const ISSUE_1806 = "https://github.com/MasarX/masarx-platform/issues/1806";
const EXCLUDED: Readonly<Record<string, string>> = {
  "App.tsx": ISSUE_1806,
  "src/mobile-real-map.tsx": ISSUE_1806,
};
// Exact counts of sites whose text is still English or a clock; each moves to the
// policy with its strings, and the fix lowers the count in the same change.
const PENDING: Readonly<Record<string, { readonly max: number; readonly item: string }>> = {
  "src/mobile-v2-preview-screen.tsx": { max: 45, item: "#1760 header subtitles (22), #1191 English toasts, cards, outbox lines, handoff quantity and cleaning cadence (21), #1653 clock (2)" },
  "src/mobile-v2-stop-screen.tsx": { max: 1, item: "#1758 action readback count, pinned in Latin by a trunk test" },
  "src/mobile-v2-cash-drop-screen.tsx": { max: 5, item: "#1191 English-only screen" },
  "src/mobile-v2-loader-today-screen.tsx": { max: 8, item: "#1191 English-only screen" },
  "src/mobile-v2-wallet-screen.tsx": { max: 2, item: "#1191 English-only screen" },
  "src/mobile-v2-preview-gallery.tsx": { max: 3, item: "#1191 English-only audit gallery" },
  "src/mobile-v2-pre-shift-gate-screen.tsx": { max: 3, item: "#1191 English-only photo cadence and remaining-step messages" },
};

function parseFieldOpsConfig(): ts.ParsedCommandLine {
  const message = (diagnostic: ts.Diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
  const parsed = ts.getParsedCommandLineOfConfigFile(resolve(APP, "tsconfig.json"), undefined, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
      throw new Error(message(diagnostic));
    },
  });
  if (parsed === undefined || parsed.errors.length > 0) {
    throw new Error(`apps/fieldops/tsconfig.json does not parse: ${(parsed?.errors ?? []).map(message).join("; ")}`);
  }
  return parsed;
}
const config = parseFieldOpsConfig();

// Comments keep their line breaks so reported line numbers stay right.
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ""))
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

function rawNumbers(source: string): string[] {
  const code = stripComments(source.replace(/\r\n/g, "\n"));
  const lines = code.split("\n");
  const hits: string[] = [];
  for (const [why, pattern] of RAW_NUMBER) {
    for (const match of code.matchAll(pattern)) {
      const line = code.slice(0, match.index).split("\n").length;
      if (!/\bkey=\{/.test(lines[line - 1] ?? "")) hits.push(`${line}: ${why}`);
    }
  }
  return hits;
}

// A value counts only when every part of its type except null, undefined and
// boolean is a number, so `React.ReactNode` or `number | string` is not reported.
function isNumber(checker: ts.TypeChecker, node: ts.Node): boolean {
  const type = checker.getTypeAtLocation(node);
  const parts = (type.isUnion() ? type.types : [type])
    .filter((part) => (part.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void | ts.TypeFlags.BooleanLike)) === 0);
  return parts.length > 0 && parts.every((part) => (part.flags & ts.TypeFlags.NumberLike) !== 0);
}

const PASS_THROUGH = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.PlusToken,
]);

// Follow a built string out through parentheses, ternary branches, `??`, `||`,
// `&&`, `+` and enclosing templates to the node that receives it.
function climb(node: ts.Node): readonly [ts.Node, ts.Node] {
  let child: ts.Node = node;
  let parent = node.parent;
  while (ts.isParenthesizedExpression(parent) || ts.isTemplateSpan(parent) || ts.isTemplateExpression(parent)
    || (ts.isConditionalExpression(parent) && parent.condition !== child)
    || (ts.isBinaryExpression(parent) && PASS_THROUGH.has(parent.operatorToken.kind))) {
    child = parent;
    parent = parent.parent;
  }
  return [child, parent];
}

function propertyName(name: ts.PropertyName | ts.JsxAttributeName): string {
  if (ts.isComputedPropertyName(name) && ts.isStringLiteralLike(name.expression)) return name.expression.text;
  return ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : name.getText();
}

function isShown(node: ts.Node): boolean {
  let [child, parent] = climb(node);
  if (ts.isJsxExpression(parent)) {
    const owner = parent.parent;
    return ts.isJsxElement(owner) || ts.isJsxFragment(owner) || (ts.isJsxAttribute(owner) && TEXT_PROP.test(propertyName(owner.name)));
  }
  // Names identify text prepared for display outside the immediate JSX expression.
  if (ts.isPropertyAssignment(parent)) return parent.initializer === child && TEXT_PROP.test(propertyName(parent.name));
  if (ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isBindingElement(parent)) {
    return parent.initializer === child && ts.isIdentifier(parent.name) && TEXT_PROP.test(parent.name.text);
  }
  if (ts.isArrowFunction(parent) && parent.body === child) [child, parent] = [parent, parent.parent];
  return ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression)
    && parent.expression.name.text === "replace" && parent.arguments[1] === child;
}

function isIdentity(node: ts.Node): boolean {
  const [, parent] = climb(node);
  const owner = ts.isJsxExpression(parent) ? parent.parent : parent;
  return (ts.isJsxAttribute(owner) || ts.isPropertyAssignment(owner)) && ID_NAME.test(propertyName(owner.name));
}

function typedNumbers(checker: ts.TypeChecker, file: ts.SourceFile): string[] {
  const hits: string[] = [];
  const hit = (node: ts.Node, why: string): void => {
    if (BARE_LENGTH.test(node.getText(file))) return;
    const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
    hits.push(`${line}: ${why}: ${node.getText(file).replace(/\s+/g, " ").slice(0, 80)}`);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isJsxExpression(node) && node.expression !== undefined
      && (ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent)) && isNumber(checker, node.expression)) {
      hit(node.expression, "a number shown as a JSX child");
    } else if (ts.isTemplateSpan(node) && isNumber(checker, node.expression) && isShown(node.parent)) {
      hit(node.expression, "a number put into shown text");
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken && !isNumber(checker, node)
      && (isNumber(checker, node.left) || isNumber(checker, node.right)) && isShown(node)) {
      hit(node, "a number joined into shown text");
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "String"
      && node.arguments.length === 1 && isNumber(checker, node.arguments[0]!) && !isIdentity(node)) {
      hit(node, "String() of a number");
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return hits;
}

// A file reads the display locale through a theme hook, a `locale` property or a destructured `locale`.
function readsDisplayLocale(file: ts.SourceFile): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if ((ts.isIdentifier(node) && LOCALE_HOOK.test(node.text))
      || (ts.isPropertyAccessExpression(node) && node.name.text === "locale")
      || (ts.isBindingElement(node) && (node.propertyName ?? node.name).getText(file) === "locale")) found = true;
    if (!found) ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => entry.isDirectory()
    ? (entry.name === "node_modules" ? [] : sourceFiles(resolve(dir, entry.name)))
    : entry.name.endsWith(".tsx") ? [resolve(dir, entry.name)] : []);
}

const files = [resolve(APP, "App.tsx"), ...sourceFiles(resolve(APP, "src"))]
  .map((path) => relative(APP, path).replace(/\\/g, "/"))
  .filter((name) => EXCLUDED[name] === undefined)
  .sort();

const FIXTURE_DIR = `${APP.replace(/\\/g, "/")}/src/__number-guard-fixture__`;
const FIXTURE_HEADER = 'import type { ReactNode } from "react";\ndeclare const Text: any, View: any;\n'
  + "declare function format(value: number): string;\n"
  + "declare const props: { readonly done: number; readonly label: string; readonly children: ReactNode; readonly left: number | null };\n";
const FAILING = [
  "<Text>{props.done}</Text>;",
  "<Text>{`${props.done}%`}</Text>;",
  "<View accessibilityLabel={`${props.done} stops`} />;",
  'props.label.replace("{n}", () => `${props.done}`);',
  '<Text>{"Stops: " + props.done}</Text>;',
  '<Text>{props.done > 0 ? `+${props.done}` : "-"}</Text>;',
  "<View title={props.done > 1 ? `${props.done} left` : props.label} />;",
  "<View value={`${props.done} SAR`} />;",
  "const pin = { n: String(props.done) };",
  "<Text>{String(props.done)}</Text>;",
  "<Text>{props.left}</Text>;",
  "const chip = { label: `${props.done}d` };",
  "const card = { title: `${props.done} left` };",
  "const line = { text: `${props.done}` };",
  "const stat = { value: `${props.done} SAR` };",
  "const head = { subtitle: `Stop ${props.done}` };",
  "const media = { caption: `${props.done} photos` };",
  "const toast = { message: props.done > 1 ? `${props.done} saved` : props.label };",
  'const cell = { accessibilityLabel: "Stops: " + props.done };',
  "const subtitle = `${props.done} stops`; <Text>{subtitle}</Text>;",
  'const statusText = "Stops: " + props.done; <Text>{statusText}</Text>;',
  "const stepTitle = props.done > 1 ? `${props.done} left` : props.label; <Text>{stepTitle}</Text>;",
  "function Count({ hint = `${props.done}` } = {}) { return <Text>{hint}</Text>; }",
  "function Summary(caption = `${props.done} stops`) { return <Text>{caption}</Text>; }",
  'const icon = { "aria-label": `${props.done} stops` };',
  "const notice = { 'title': `Stop ${props.done}` };",
  'const alert = { ["message"]: props.done > 1 ? `${props.done} saved` : props.label };',
  "const photo = { [`caption`]: `${props.done} photos` };",
  "const detailsLabel = String(props.done); <Text>{detailsLabel}</Text>;",
];
const PASSING = [
  "<Text>{format(props.done)}</Text>;",
  "<Text>{props.done > 0 ? props.label : null}</Text>;",
  "<View key={`${props.done}`} testID={`row-${props.done}`} style={{ width: `${props.done}%` }} />;",
  'props.label.replace("{n}", () => format(props.done));',
  "const row = { id: `stop-${props.done}` };",
  "<Text>{props.children}</Text>;",
  "<View key={String(props.done)} testID={String(props.done)} id={String(props.done)} />;",
  "const item = { id: String(props.done), key: String(props.done) };",
  "<Text>{String(props.label)}</Text>;",
  "const entry = { key: `${props.done}`, id: `stop-${props.done}`, testID: `row-${props.done}` };",
  "const badge = { label: `${format(props.done)}d`, count: props.done };",
  "const rowKey = `row-${props.done}`;",
  "const key = `${props.done}`, id = `${props.done}`, testID = `${props.done}`, count = `${props.done}`, index = `${props.done}`;",
  "const choiceTitle = `${format(props.done)} stops`; <Text>{choiceTitle}</Text>;",
  "function Summary(caption = format(props.done)) { return <Text>{caption}</Text>; }",
  'const attributes = { "key": String(props.done), [`id`]: String(props.done), ["testID"]: String(props.done) };',
  'const label = props.label; const dynamic = { [label]: `${props.done}` };',
];
const FIXTURES: Readonly<Record<string, string>> = {
  [`${FIXTURE_DIR}/failing.tsx`]: FIXTURE_HEADER + FAILING.join("\n"),
  [`${FIXTURE_DIR}/passing.tsx`]: FIXTURE_HEADER + PASSING.join("\n"),
};

let program: ts.Program;
let fixtures: ts.Program;
let buildMs = 0;

beforeAll(() => {
  const started = Date.now();
  program = ts.createProgram(config.fileNames, config.options);
  program.getTypeChecker();
  buildMs = Date.now() - started;
  console.log(`FieldOps program built in ${buildMs} ms`);
  // The fixtures reuse the program's parsed files, so `react` types come from the same install.
  const host = ts.createCompilerHost(config.options, true);
  const read = host.getSourceFile.bind(host);
  const exists = host.fileExists.bind(host);
  host.fileExists = (name) => name in FIXTURES || exists(name);
  host.getSourceFile = (name, language, ...rest) => FIXTURES[name] !== undefined
    ? ts.createSourceFile(name, FIXTURES[name], language, true, ts.ScriptKind.TSX)
    : program.getSourceFile(name) ?? read(name, language, ...rest);
  fixtures = ts.createProgram(Object.keys(FIXTURES), config.options, host);
}, BUILD_BUDGET_MS);

describe("FieldOps shows numbers through the numeral policy (#1761)", () => {
  test("the FieldOps program builds within the runner limit", () => {
    expect(buildMs).toBeLessThan(BUILD_LIMIT_MS);
  });

  test("react, react-native and every @masarx package resolve", () => {
    const checked = new Set<string>();
    const unresolved: string[] = [];
    for (const name of files) {
      const file = program.getSourceFile(resolve(APP, name));
      for (const statement of file?.statements ?? []) {
        if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
        const specifier = statement.moduleSpecifier.text;
        if (!MUST_RESOLVE.test(specifier)) continue;
        checked.add(specifier);
        if (ts.resolveModuleName(specifier, file!.fileName, config.options, ts.sys).resolvedModule === undefined) {
          unresolved.push(`${name}: ${specifier}`);
        }
      }
    }
    expect([...checked]).toEqual(expect.arrayContaining(["react", "react-native", "@masarx/mobile-core"]));
    expect(unresolved).toEqual([]);
  });

  test("the text scan finds each kind of raw number", () => {
    const sample = [
      "x.toFixed(1)",
      "x.toLocaleString()",
      "<Text>{rows.length}</Text>",
      "`${rows.length} rows`",
      "// x.toFixed(1)",
      "<View key={`${i}-${rows.length}`} />",
    ].join("\n");
    expect(rawNumbers(sample).map((hit) => hit.split(":")[0])).toEqual(["1", "2", "3", "4"]);
  });

  test("the typed scan fails each bare number and passes formatted ones", () => {
    const scan = (name: string) => typedNumbers(fixtures.getTypeChecker(), fixtures.getSourceFile(`${FIXTURE_DIR}/${name}`)!);
    const first = FIXTURE_HEADER.split("\n").length;
    expect(scan("failing.tsx").map((hit) => Number(hit.split(":")[0]))).toEqual(FAILING.map((_, i) => first + i));
    expect(scan("passing.tsx")).toEqual([]);
  });

  test("the display-locale check sees each way a file reads it", () => {
    const reads = (source: string) => readsDisplayLocale(ts.createSourceFile("/f.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX));
    for (const source of ["props.locale;", "ctx.locale;", "useMobileV2Theme();", "useOptionalMobileV2Theme()?.locale;", "function A({ locale }: P) {}"]) {
      expect(reads(source)).toBe(true);
    }
    expect(reads("const label = props.title;")).toBe(false);
  });

  test.each(files)("%s shows no raw number", (name) => {
    const file = program.getSourceFile(resolve(APP, name));
    if (file === undefined) throw new Error(`${name} is not in the program`);
    const hits = [...rawNumbers(file.text), ...typedNumbers(program.getTypeChecker(), file)];
    const pending = PENDING[name];
    if (pending) {
      // Exact, so a fixed site lowers the count; on a mismatch every hit is listed.
      expect({ count: hits.length, hits: hits.length === pending.max ? [] : hits }).toEqual({ count: pending.max, hits: [] });
    }
    if (!readsDisplayLocale(file)) {
      // A file that never reads the display locale is English-only (#1191); its literals are on the baseline.
      if (hits.length > 0) expect({ hits, baseline: existsSync(resolve(LITERAL_BASELINE, dirname(name), `literal-${basename(name)}.txt`)) }).toEqual({ hits, baseline: true });
      return;
    }
    if (!pending) expect(hits).toEqual([]);
  });
});
