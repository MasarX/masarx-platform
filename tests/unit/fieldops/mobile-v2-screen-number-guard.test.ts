// #1761: a number shown in FieldOps goes through the numeral policy with the
// display locale. The guard reads every FieldOps .tsx file with the TypeScript
// checker and reports a number put into shown text as is (a JSX child, or a
// template or `+` in a JSX child, a text prop or a `.replace` argument), plus
// String(), toFixed(), toLocaleString() and bare counts. On main this fails:
// the Today screen alone shows seven String() values.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, relative, resolve } from "node:path";
import * as ts from "typescript";

const APP = resolve(__dirname, "../../../apps/fieldops");
const LITERAL_BASELINE = resolve(__dirname, "../../../scripts/tooling/i18n-literal-baseline/apps/fieldops");
const RAW_NUMBER: ReadonlyArray<readonly [string, RegExp]> = [
  ["String() of a shown value", /(?:\.replace\(\s*"[^"]*"\s*,\s*|\(\)\s*=>\s*|\{\s*)String\(/g],
  ["toFixed()", /\.toFixed\(/g],
  ["toLocaleString() without the policy", /\.toLocaleString\(\s*\)/g],
  ["a count inserted as is", /\{\s*[\w.?!]+\.length\s*\}/g],
];
// The text rule already reports these; the typed rule skips them so a site counts once.
const BARE_LENGTH = /^[\w.?!]+\.length$/;
const TEXT_PROP = /^(?:title|sub|subtitle|label|message|hint|placeholder|text|caption|aria-label|\w+Label|\w+Hint)$/;
const DISPLAY_LOCALE = /\b(?:props|ctx)\.locale\b/;

// #1806 moves these to the display locale with the catalog number functions.
const ISSUE_1806 = "https://github.com/MasarX/masarx-platform/issues/1806";
const EXCLUDED: Readonly<Record<string, string>> = {
  "App.tsx": ISSUE_1806,
  "src/mobile-task-controls.tsx": ISSUE_1806,
  "src/mobile-task-workspace.tsx": ISSUE_1806,
  "src/mobile-real-map.tsx": ISSUE_1806,
};
// Sites whose text is still English or a clock; each moves to the policy with its
// strings. A new raw number in one of these files goes over its ceiling.
const PENDING: Readonly<Record<string, { readonly max: number; readonly item: string }>> = {
  "src/mobile-v2-preview-screen.tsx": { max: 31, item: "#1760 header chain, #1191 English toasts and cards, #1653 clock" },
  "src/mobile-v2-stop-screen.tsx": { max: 1, item: "#1758 action readback count, pinned in Latin by a trunk test" },
  "src/mobile-v2-cash-drop-screen.tsx": { max: 6, item: "#1191 English-only screen" },
  "src/mobile-v2-loader-today-screen.tsx": { max: 8, item: "#1191 English-only screen" },
  "src/mobile-v2-wallet-screen.tsx": { max: 2, item: "#1191 English-only screen" },
  "src/mobile-v2-preview-gallery.tsx": { max: 2, item: "#1191 English-only audit gallery" },
};
const OPTIONS: ts.CompilerOptions = {
  jsx: ts.JsxEmit.Preserve, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  target: ts.ScriptTarget.ES2022, strict: true, esModuleInterop: true, resolveJsonModule: true, skipLibCheck: true, noEmit: true, types: [],
};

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

function isNumber(checker: ts.TypeChecker, node: ts.Node): boolean {
  const type = checker.getTypeAtLocation(node);
  return (type.isUnion() ? type.types : [type]).some((part) => (part.flags & ts.TypeFlags.NumberLike) !== 0);
}

const PASS_THROUGH = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.PlusToken,
]);

// Follow a built string out through parentheses, ternary branches, `??`, `||`,
// `&&`, `+` and enclosing templates to where it is shown.
function isShown(node: ts.Node): boolean {
  let child: ts.Node = node;
  let parent = node.parent;
  while (ts.isParenthesizedExpression(parent) || ts.isTemplateSpan(parent) || ts.isTemplateExpression(parent)
    || (ts.isConditionalExpression(parent) && parent.condition !== child)
    || (ts.isBinaryExpression(parent) && PASS_THROUGH.has(parent.operatorToken.kind))) {
    child = parent;
    parent = parent.parent;
  }
  if (ts.isJsxExpression(parent)) {
    const owner = parent.parent;
    return ts.isJsxElement(owner) || ts.isJsxFragment(owner) || (ts.isJsxAttribute(owner) && TEXT_PROP.test(owner.name.getText()));
  }
  if (ts.isArrowFunction(parent) && parent.body === child) [child, parent] = [parent, parent.parent];
  return ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression)
    && parent.expression.name.text === "replace" && parent.arguments[1] === child;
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
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return hits;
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
let program: ts.Program;

beforeAll(() => {
  program = ts.createProgram(files.map((name) => resolve(APP, name)), OPTIONS, ts.createCompilerHost(OPTIONS, true));
}, 180_000);

describe("FieldOps shows numbers through the numeral policy (#1761)", () => {
  test("the text scan finds each kind of raw number", () => {
    const sample = [
      'a.replace("{n}", String(n))',
      'a.replace("{n}", () => String(n))',
      "<Text>{String(n)}</Text>",
      "x.toFixed(1)",
      "x.toLocaleString()",
      "<Text>{rows.length}</Text>",
      "`${rows.length} rows`",
      "// x.toFixed(1)",
      "<View key={`${i}-${rows.length}`} />",
      'String(props.email ?? "").trim()',
    ].join("\n");
    expect(rawNumbers(sample).map((hit) => hit.split(":")[0])).toEqual(["1", "2", "3", "4", "5", "6", "7"]);
  });

  test("the typed scan fails each bare number and passes formatted ones", () => {
    const header = "declare const Text: any, View: any;\ndeclare function format(value: number): string;\n"
      + "declare const props: { readonly done: number; readonly label: string };\n";
    const failing = [
      "<Text>{props.done}</Text>;",
      "<Text>{`${props.done}%`}</Text>;",
      "<View accessibilityLabel={`${props.done} stops`} />;",
      'props.label.replace("{n}", () => `${props.done}`);',
      '<Text>{"Stops: " + props.done}</Text>;',
      '<Text>{props.done > 0 ? `+${props.done}` : "-"}</Text>;',
      "<View title={props.done > 1 ? `${props.done} left` : props.label} />;",
    ];
    const passing = [
      "<Text>{format(props.done)}</Text>;",
      "<Text>{props.done > 0 ? props.label : null}</Text>;",
      "<View key={`${props.done}`} testID={`row-${props.done}`} style={{ width: `${props.done}%` }} />;",
      'props.label.replace("{n}", () => format(props.done));',
      "({ id: `stop-${props.done}` });",
    ];
    const sources: Record<string, string> = { "/fixture/failing.tsx": header + failing.join("\n"), "/fixture/passing.tsx": header + passing.join("\n") };
    const host = ts.createCompilerHost(OPTIONS, true);
    const read = host.getSourceFile.bind(host);
    const exists = host.fileExists.bind(host);
    host.fileExists = (name) => name in sources || exists(name);
    host.getSourceFile = (name, language, ...rest) => sources[name] !== undefined
      ? ts.createSourceFile(name, sources[name], language, true, ts.ScriptKind.TSX) : read(name, language, ...rest);
    const fixtures = ts.createProgram(Object.keys(sources), OPTIONS, host);
    const scan = (name: string) => typedNumbers(fixtures.getTypeChecker(), fixtures.getSourceFile(name)!);
    expect(scan("/fixture/failing.tsx").map((hit) => Number(hit.split(":")[0]))).toEqual([4, 5, 6, 7, 8, 9, 10]);
    expect(scan("/fixture/passing.tsx")).toEqual([]);
  });

  test.each(files)("%s shows no raw number", (name) => {
    const source = readFileSync(resolve(APP, name), "utf8");
    const file = program.getSourceFile(resolve(APP, name));
    if (file === undefined) throw new Error(`${name} is not in the program`);
    const hits = [...rawNumbers(source), ...typedNumbers(program.getTypeChecker(), file)];
    const pending = PENDING[name];
    if (pending) {
      // Over the ceiling, every hit is listed so the new one can be found.
      expect(hits.length <= pending.max ? [] : hits).toEqual([]);
      return;
    }
    if (!DISPLAY_LOCALE.test(stripComments(source))) {
      // A file with no display locale is English-only (#1191); its literals are on the baseline.
      if (hits.length > 0) expect(existsSync(resolve(LITERAL_BASELINE, dirname(name), `literal-${basename(name)}.txt`))).toBe(true);
      return;
    }
    expect(hits).toEqual([]);
  });
});
