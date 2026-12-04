// #1761: a number shown in FieldOps goes through the numeral policy with the
// display locale. The guard builds the FieldOps program from
// apps/fieldops/tsconfig.json and checks screens and their .ts display helpers
// for conversions of numbers to text, wherever the text goes:
// a template or `+` operand, String(), toString(), toFixed(), toPrecision(),
// join() of numbers, a JSX child, and a JSX prop that takes a node. It also
// reports date and number text made without a locale argument (toLocale*String,
// Intl.*Format, Date#toString and its siblings). Only non-display uses are
// exempt: identifier conversions, geometry attributes, Map or Set keys,
// storage, cache and URL builders, comparisons, and locals used only there.
// A syntax scan adds bare length counts. On main, the Today screen alone
// shows seven String() values.
import { existsSync, readdirSync } from "node:fs";
import { basename, dirname, relative, resolve } from "node:path";
import * as ts from "typescript";

const APP = resolve(__dirname, "../../../apps/fieldops");
const LITERAL_BASELINE = resolve(__dirname, "../../../scripts/tooling/i18n-literal-baseline/apps/fieldops");
// The bare length check reports these even when their type is unknown.
const BARE_LENGTH = /^[\w.?!]+\.length$/;
const ID_NAME = /^(?:key|testID|nativeID|id|code|tracking|trackingNumber|barcode|reference|ref)$|(?:Id|Code)$/;
const ID_PREFIX = /^[A-Z][A-Z0-9]*-(?:[A-Z0-9]+-)*$/;
const ID_SUFFIX = /^[-A-Z0-9]*$/;
const GEOMETRY_ATTRIBUTE = /^(?:style|viewBox|d|points|transform|strokeDasharray)$/;
// Storage, cache and URL builders the repo names; a call's argument or a builder's result is a key, never shown.
const KEY_BUILDER = /^(?:URL|fetch|getItem|setItem|removeItem|build\w*(?:Url|Path|StorageKey)|\w*CacheKey)$/;
const COLLECTION = /^(?:Readonly)?(?:Weak)?(?:Map|Set)$/;
const COLLECTION_KEY_METHOD = /^(?:get|set|has|delete|add)$/;
const NUMBER_TO_TEXT = /^(?:toString|toFixed|toPrecision)$/;
const LOCALE_TEXT = /^toLocale(?:Date|Time)?String$/;
const DATE_TEXT = /^(?:toString|toDateString|toTimeString|toUTCString)$/;
const COMPARISON = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.LessThanToken, ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.LessThanEqualsToken, ts.SyntaxKind.GreaterThanEqualsToken,
]);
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
  "src/i18n/strings-en.ts": "The English catalog is used only for English display, where Latin digits are correct.",
};
// Lower each exact count when its display text is formatted or the guard
// recognizes the conversion's machine-only destination.
const PENDING: Readonly<Record<string, { readonly max: number; readonly item: string }>> = {
  "src/i18n/strings-ar.ts": { max: 16, item: "#1191 Arabic catalog counts and accuracy" },
  "src/mobile-a11y-audit.ts": { max: 4, item: "#1191 accessibility findings shown in diagnostics" },
  "src/mobile-accessibility-audit.ts": { max: 3, item: "#1191 accessibility finding text" },
  "src/mobile-action-receipt.ts": { max: 6, item: "#1191 outbox sync failure messages" },
  "src/mobile-display-error.ts": { max: 1, item: "#1191 numeric error text" },
  "src/mobile-format-duration.ts": { max: 7, item: "#1191 relative duration text" },
  "src/mobile-lookup-labels.ts": { max: 1, item: "#1191 numeric lookup labels" },
  "src/mobile-outbox-aging.ts": { max: 6, item: "#1191 outbox banners and relative ages" },
  "src/mobile-push-batching.ts": { max: 1, item: "#1191 push digest title" },
  "src/mobile-qr-bitmap.ts": { max: 2, item: "#1191 QR geometry classification" },
  "src/mobile-shell-surface-helpers.ts": { max: 7, item: "#1191 money, value, ETA and priority labels (5), navigation URL classification (2)" },
  "src/mobile-theme.ts": { max: 5, item: "#1191 CSS variable classification" },
  "src/mobile-ui-event-log.ts": { max: 1, item: "#1191 UI event payload classification" },
  "src/mobile-v2-connectivity.ts": { max: 1, item: "#1191 cash drop outbox amount label" },
  "src/mobile-v2-driver-signup.ts": { max: 1, item: "#1191 signup error fallback text" },
  "src/mobile-v2-intent-helpers.ts": { max: 2, item: "#1191 directions URL classification" },
  "src/mobile-v2-loader-scan-input.ts": { max: 1, item: "#1191 loader scan time" },
  "src/mobile-v2-loader-submit-control.ts": { max: 2, item: "#1191 loader submit and confirmation counts" },
  "src/mobile-v2-ops-helpers.ts": { max: 3, item: "#1191 distance and speed labels" },
  "src/mobile-v2-pod-artifacts.ts": { max: 8, item: "#1191 signature SVG geometry classification" },
  "src/mobile-v2-reschedule-policy.ts": { max: 4, item: "#1191 reschedule labels (2), time zone computation classification (2)" },
  "src/mobile-v2-route-map-location.ts": { max: 9, item: "#1758 route stop sequences, coordinates and accuracy" },
  "src/mobile-v2-rpc-hooks.ts": { max: 8, item: "#1191 SLA time and scan-out labels (7), idempotency key classification (1)" },
  "src/mobile-v2-tasks-types.ts": { max: 2, item: "#1191 task meta counts" },
  "src/mobile-v2-trace-context.ts": { max: 2, item: "#1191 trace identifiers classification" },
  "src/mobile-wallet.ts": { max: 1, item: "#1191 decimal payload classification" },
  "src/numeral-system-policy.ts": { max: 2, item: "#1191 display-number formatter fallbacks" },
  "src/mobile-v2-preview-screen.tsx": { max: 53, item: "#1760 header subtitles (25), #1191 English toasts, cards, outbox lines, handoff quantity, cleaning cadence and earnings statement (24), #1653 clock (4)" },
  "src/mobile-v2-stop-screen.tsx": { max: 1, item: "#1758 action readback count, pinned in Latin by a trunk test" },
  "src/mobile-v2-cash-drop-screen.tsx": { max: 6, item: "#1191 English-only screen (5), #1653 device-locale time (1)" },
  "src/mobile-v2-loader-today-screen.tsx": { max: 8, item: "#1191 English-only screen" },
  "src/mobile-v2-wallet-screen.tsx": { max: 4, item: "#1191 English-only screen (3), #1653 device-locale date (1)" },
  "src/mobile-v2-sheet-damage-hold.tsx": { max: 1, item: "#1653 device-locale time" },
  "src/mobile-v2-sheet-incident.tsx": { max: 1, item: "#1653 device-locale time" },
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

function valueParts(type: ts.Type): readonly ts.Type[] {
  return (type.isUnion() ? type.types : [type])
    .filter((part) => (part.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void | ts.TypeFlags.BooleanLike)) === 0);
}

function isNumber(checker: ts.TypeChecker, node: ts.Node): boolean {
  const parts = valueParts(checker.getTypeAtLocation(node));
  return parts.length > 0 && parts.every((part) => (part.flags & ts.TypeFlags.NumberLike) !== 0);
}

function canShowNumber(checker: ts.TypeChecker, node: ts.Node): boolean {
  const parts = valueParts(checker.getTypeAtLocation(node));
  return parts.some((part) => (part.flags & ts.TypeFlags.NumberLike) !== 0)
    && parts.every((part) => (part.flags & ts.TypeFlags.Object) === 0);
}

function isDate(checker: ts.TypeChecker, node: ts.Node): boolean {
  return checker.getNonNullableType(checker.getTypeAtLocation(node)).getSymbol()?.name === "Date";
}

// An array of text and numbers only, so a ReactNode list (children) is not counted twice.
function joinsNumbers(checker: ts.TypeChecker, receiver: ts.Node): boolean {
  const type = checker.getTypeAtLocation(receiver);
  if (!checker.isArrayType(type) && !checker.isTupleType(type)) return false;
  const parts = checker.getTypeArguments(type as ts.TypeReference).flatMap(valueParts);
  return parts.some((part) => (part.flags & ts.TypeFlags.NumberLike) !== 0)
    && parts.every((part) => (part.flags & (ts.TypeFlags.NumberLike | ts.TypeFlags.StringLike)) !== 0);
}

// A prop typed as a node (string and element parts) shows a number it is given.
function takesNode(checker: ts.TypeChecker, node: ts.Expression): boolean {
  const type = checker.getContextualType(node);
  const parts = type === undefined ? [] : valueParts(type);
  return parts.some((part) => (part.flags & ts.TypeFlags.StringLike) !== 0) && parts.some((part) => (part.flags & ts.TypeFlags.Object) !== 0);
}

// A locale argument that is missing, `undefined`, `[]` or a literal is not the display locale.
function lacksDisplayLocale(argument: ts.Expression | undefined): boolean {
  return argument === undefined || (ts.isIdentifier(argument) && argument.text === "undefined") || ts.isStringLiteralLike(argument)
    || (ts.isArrayLiteralExpression(argument) && argument.elements.every(ts.isStringLiteralLike));
}

const PASS_THROUGH = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.PlusToken,
]);

function propertyName(name: ts.PropertyName | ts.JsxAttributeName): string {
  if (ts.isComputedPropertyName(name) && ts.isStringLiteralLike(name.expression)) return name.expression.text;
  return ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : name.getText();
}

// The call that receives a function's result: a callback's call or an immediate call.
function callOf(fn: ts.Node): ts.CallExpression | undefined {
  let outer = fn;
  while (ts.isParenthesizedExpression(outer.parent)) outer = outer.parent;
  const call = outer.parent;
  return ts.isCallExpression(call) && (call.expression === outer || call.arguments.some((argument) => argument === outer)) ? call : undefined;
}

// Follow converted text out through expressions that pass it on (ternary branches,
// `??`, `||`, `&&`, `+`, templates, arrays, spreads, objects, method chains such
// as `.join()`, callbacks and immediately called functions) to where it goes.
function climb(node: ts.Node): readonly [ts.Node, ts.Node] {
  let child: ts.Node = node;
  let parent = node.parent;
  for (;;) {
    if (ts.isParenthesizedExpression(parent) || ts.isTemplateSpan(parent)
      || (ts.isTemplateExpression(parent) && !(ID_PREFIX.test(parent.head.text)
        && parent.templateSpans.every((span) => ID_SUFFIX.test(span.literal.text))))
      || (ts.isTaggedTemplateExpression(parent) && parent.template === child)
      || ts.isArrayLiteralExpression(parent) || ts.isSpreadElement(parent) || ts.isObjectLiteralExpression(parent)
      || ts.isAsExpression(parent) || ts.isNonNullExpression(parent)
      || (ts.isPropertyAssignment(parent) && !ID_NAME.test(propertyName(parent.name)))
      || (ts.isConditionalExpression(parent) && parent.condition !== child)
      || (ts.isBinaryExpression(parent) && PASS_THROUGH.has(parent.operatorToken.kind))) {
      [child, parent] = [parent, parent.parent];
      continue;
    }
    if (ts.isPropertyAccessExpression(parent) && parent.expression === child && ts.isCallExpression(parent.parent)
      && parent.parent.expression === parent) {
      [child, parent] = [parent.parent, parent.parent.parent];
      continue;
    }
    const fn = ts.isReturnStatement(parent) ? ts.findAncestor(parent, ts.isFunctionLike)
      : ts.isArrowFunction(parent) && parent.body === child ? parent : undefined;
    const call = fn === undefined ? undefined : callOf(fn);
    if (call === undefined) return [child, parent];
    [child, parent] = [call, call.parent];
  }
}

function functionName(fn: ts.Node): string {
  if ((ts.isFunctionDeclaration(fn) || ts.isFunctionExpression(fn)) && fn.name !== undefined) return fn.name.text;
  return ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name) ? fn.parent.name.text : "";
}

function references(checker: ts.TypeChecker, name: ts.Identifier): ts.Identifier[] {
  const symbol = checker.getSymbolAtLocation(name);
  const scope = ts.findAncestor(name.parent, (node) => ts.isBlock(node) || ts.isSourceFile(node))!;
  const uses: ts.Identifier[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node !== name && node.text === name.text && (checker.getSymbolAtLocation(node) === symbol
      || (ts.isShorthandPropertyAssignment(node.parent) && checker.getShorthandAssignmentValueSymbol(node.parent) === symbol))) {
      uses.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(scope);
  return uses;
}

// Identifier conversions and other non-display uses.
function isExempt(checker: ts.TypeChecker, node: ts.Node, depth = 0): boolean {
  const [child, parent] = climb(node);
  const owner = ts.isJsxExpression(parent) ? parent.parent : parent;
  if (ts.isJsxAttribute(owner)) {
    const name = propertyName(owner.name);
    return ID_NAME.test(name) || GEOMETRY_ATTRIBUTE.test(name);
  }
  // climb stops at a template or property only when it makes an identifier.
  if (ts.isTemplateExpression(owner) || ts.isPropertyAssignment(owner)) return true;
  if (ts.isBinaryExpression(owner)) {
    if (COMPARISON.has(owner.operatorToken.kind)) return true;
    if (owner.operatorToken.kind !== ts.SyntaxKind.EqualsToken || owner.right !== child) return false;
    const target = owner.left;
    const name = ts.isPropertyAccessExpression(target) ? target.name
      : ts.isElementAccessExpression(target) && ts.isStringLiteralLike(target.argumentExpression) ? target.argumentExpression
      : ts.isIdentifier(target) ? target : undefined;
    return name !== undefined && ID_NAME.test(name.text);
  }
  if (ts.isCallExpression(owner) || ts.isNewExpression(owner)) {
    const callee = owner.expression;
    const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
    return KEY_BUILDER.test(name) || (ts.isPropertyAccessExpression(callee) && owner.arguments?.[0] === child
      && COLLECTION_KEY_METHOD.test(name) && COLLECTION.test(checker.getTypeAtLocation(callee.expression).getSymbol()?.name ?? ""));
  }
  if (ts.isReturnStatement(owner) || ts.isArrowFunction(owner)) {
    const fn = ts.isArrowFunction(owner) ? owner : ts.findAncestor(owner, ts.isFunctionLike);
    return fn !== undefined && KEY_BUILDER.test(functionName(fn));
  }
  if (ts.isVariableDeclaration(owner) && owner.initializer === child && ts.isIdentifier(owner.name)) {
    if (ID_NAME.test(owner.name.text)) return true;
    // Other locals are exempt only when every use is exempt, following at most three locals.
    if (depth < 3) {
      const uses = references(checker, owner.name);
      return uses.length > 0 && uses.every((use) => isExempt(checker, use, depth + 1));
    }
  }
  return false;
}

function bareLengthNumbers(checker: ts.TypeChecker, file: ts.SourceFile): string[] {
  const hits: string[] = [];
  const visit = (node: ts.Node): void => {
    const value = ts.isJsxExpression(node) || ts.isTemplateSpan(node) ? node.expression : undefined;
    if (value !== undefined && BARE_LENGTH.test(value.getText(file))
      && (!ts.isJsxAttribute(node.parent) || takesNode(checker, value)) && !isExempt(checker, value)) {
      const line = file.getLineAndCharacterOfPosition(value.getStart(file)).line + 1;
      hits.push(`${line}: a count inserted as is`);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return hits;
}

function typedNumbers(checker: ts.TypeChecker, file: ts.SourceFile): string[] {
  const hits: string[] = [];
  const convertsNumber = (value: ts.Node): boolean => isNumber(checker, value) || joinsNumbers(checker, value);
  const hit = (node: ts.Node, why: string): void => {
    if (BARE_LENGTH.test(node.getText(file))) return;
    const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
    hits.push(`${line}: ${why}: ${node.getText(file).replace(/\s+/g, " ").slice(0, 80)}`);
  };
  const visit = (node: ts.Node): void => {
    const call = ts.isCallExpression(node) || ts.isNewExpression(node) ? node : undefined;
    const access = call !== undefined && ts.isPropertyAccessExpression(call.expression) ? call.expression : undefined;
    const method = access?.name.text ?? "";
    const receiver = ts.isCallExpression(node) ? access?.expression : undefined;
    const intl = access !== undefined && ts.isIdentifier(access.expression) && access.expression.text === "Intl" && method.endsWith("Format");
    if (ts.isJsxExpression(node) && node.expression !== undefined && canShowNumber(checker, node.expression)
      && (ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent))) {
      hit(node.expression, "a number shown as a JSX child");
    } else if (ts.isJsxExpression(node) && node.expression !== undefined && ts.isJsxAttribute(node.parent)
      && isNumber(checker, node.expression) && takesNode(checker, node.expression)) {
      hit(node.expression, "a number given to a prop that shows it");
    } else if (ts.isTemplateSpan(node) && convertsNumber(node.expression) && !isExempt(checker, node)) {
      hit(node.expression, "a number put into text");
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken && !isNumber(checker, node)
      && (isNumber(checker, node.left) || isNumber(checker, node.right)) && !isExempt(checker, node)) {
      hit(node, "a number joined into text");
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "String"
      && node.arguments.length === 1 && convertsNumber(node.arguments[0]!) && !isExempt(checker, node)) {
      hit(node, "String() of a number");
    } else if (receiver !== undefined && NUMBER_TO_TEXT.test(method)
      && (isNumber(checker, receiver) || (method === "toString" && joinsNumbers(checker, receiver))) && !isExempt(checker, node)) {
      hit(node, `${method}() of a number`);
    } else if (receiver !== undefined && method === "join" && joinsNumbers(checker, receiver) && !isExempt(checker, node)) {
      hit(node, "join() of numbers");
    } else if (((receiver !== undefined && ((LOCALE_TEXT.test(method) && (isNumber(checker, receiver) || isDate(checker, receiver))
        && lacksDisplayLocale(call!.arguments?.[0])) || (DATE_TEXT.test(method) && isDate(checker, receiver))))
      || (intl && lacksDisplayLocale(call!.arguments?.[0]) && !onlyReadsIntlOptions(node))) && !isExempt(checker, node)) {
      hit(node, "date or number text without the display locale");
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return hits;
}

function onlyReadsIntlOptions(formatter: ts.Node): boolean {
  while (ts.isParenthesizedExpression(formatter.parent)) formatter = formatter.parent;
  const access = formatter.parent;
  return ts.isPropertyAccessExpression(access) && access.expression === formatter && access.name.text === "resolvedOptions"
    && ts.isCallExpression(access.parent) && access.parent.expression === access;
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
  const inFixtures = relative(APP, dir).split(/[\\/]/).includes("fixtures");
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sourceFiles(path);
    const checksTs = entry.name.endsWith(".ts") && !inFixtures && !/\.test\.|\.d\.ts$/.test(entry.name);
    return entry.name.endsWith(".tsx") || checksTs ? [path] : [];
  });
}

const files = [resolve(APP, "App.tsx"), ...sourceFiles(resolve(APP, "src"))]
  .map((path) => relative(APP, path).replace(/\\/g, "/"))
  .filter((name) => EXCLUDED[name] === undefined)
  .sort();

const FIXTURE_DIR = `${APP.replace(/\\/g, "/")}/src/__number-guard-fixture__`;
const FIXTURE_HEADER = 'import type { ReactElement, ReactNode } from "react";\ndeclare const Text: any, View: any;\n'
  + "declare const storage: { setItem(key: string, value: string): void };\n"
  + "declare function format(value: number): string;\n"
  + "declare function formatMobileV2Number(value: number, locale?: string): string;\n"
  + "declare function share(text: string): void;\n"
  + "declare function tag(parts: TemplateStringsArray, ...values: unknown[]): string;\n"
  + "declare function buildStopUrl(path: string): string;\n"
  + "declare function Row(row: { readonly value: ReactNode }): ReactElement;\n"
  + "declare function Ring(ring: { readonly size: number | string }): ReactElement;\n"
  + "declare const rows: readonly string[];\n"
  + "declare const props: { readonly done: number; readonly label: string; readonly locale: string; readonly children: ReactNode; readonly left: number | null };\n";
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
  "const stopCard = { title: `${props.done} left` };",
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
  // Conversions reported wherever the text goes: an array joined into text, a call argument,
  // a returned value, an unnamed property, a method, a tagged template, a joined number array.
  '<Text>{[`${props.done} left`, props.label].join(" ")}</Text>;',
  "share(`${props.done} SAR`);",
  "<Text>{(() => `${props.done} left`)()}</Text>;",
  "function formatLeft(): string { return `${props.done}m`; }",
  "const row = { meta: `${props.done} stops` };",
  "<Text>{props.done.toString()}</Text>;",
  "const price = props.done.toFixed(2);",
  "<Text>{props.done.toPrecision(3)}</Text>;",
  "tag`${props.done}`;",
  'const total = [props.done, 2].join(" + ");',
  'const parts = [props.done, props.label].join(" ");',
  "<Row value={props.done} />;",
  // Date and number text without the display locale.
  'const at = new Date().toLocaleTimeString([], { hour: "2-digit" });',
  "const day = new Date().toLocaleDateString();",
  "const sum = props.done.toLocaleString(undefined);",
  'const stamp = new Date().toLocaleString("en-US");',
  'const week = new Intl.DateTimeFormat(undefined, { weekday: "short" });',
  "const count = Intl.NumberFormat([]).format(props.done);",
  "const clock = new Date().toTimeString().slice(0, 5);",
  "const date = new Date(props.done).toDateString();",
  "const utc = new Date().toString();",
  "<Text>{`Order ${props.done} ready`}</Text>;",
  "<View title={`M 0 ${props.done}`} />;",
  "const both = String(props.done); <View key={both} />; <Text>{both}</Text>;",
  "const one = String(props.done); const two = one; const three = two; const four = three; <View key={four} />;",
  "<Text>{`1-${props.done}`}</Text>;",
  "<Text>{`DLX-${props.done} stops`}</Text>;",
  "<Text>{`DLX-${props.label} · ${props.done} left`}</Text>;",
  "const codeLabel = `${props.done} stops`; <Text>{codeLabel}</Text>;",
  "const card = { idleText: `${props.done} left` };",
  "declare const mixed: string | number; <Text>{mixed}</Text>;",
  "const listed = `${[props.done, 2]}`;",
  "String([props.done, props.label]);",
  "([props.done, 2] as const).toString();",
  "<Row value={rows.length} />;",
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
  "const rowKey = `row-${props.done}`; <View key={rowKey} />;",
  "const choiceTitle = `${format(props.done)} stops`; <Text>{choiceTitle}</Text>;",
  "function Summary(caption = format(props.done)) { return <Text>{caption}</Text>; }",
  'const attributes = { "key": String(props.done), [`id`]: String(props.done), ["testID"]: String(props.done) };',
  // The display-locale formatter does the conversion.
  "<Text>{formatMobileV2Number(props.done, props.locale)}</Text>;",
  "function formatLeft(): string { return format(props.done); }",
  // Non-display uses: identity and geometry attributes, a local used only there, a URL or path
  // builder, a Map or Set key, a storage key, a comparison, a prop that takes no node.
  "<View nativeID={`${props.done}`} viewBox={`0 0 ${props.done} ${props.done}`} strokeDasharray={`${props.done} 4`} />;",
  'const path = [`M ${props.done}`, ...[props.done].map((y) => `L ${y}`)].join(" "); <View d={path} />;',
  "function buildRoutePath(): string { return `M${props.done} 0`; }",
  "new Map<string, number>().get(`${props.done}`); new Set<string>().add(String(props.done));",
  "storage.setItem(`stop-${props.done}`, props.label); new URL(`/stops/${props.done}`, props.label); buildStopUrl(`${props.done}`);",
  "props.label === `${props.done}`; String(props.done) !== props.label;",
  "<Ring size={props.done} />; <Ring size={rows.length} />; <View numberOfLines={2} />;",
  // Locale-taking calls and machine time.
  "new Date().toLocaleTimeString(props.locale); new Intl.NumberFormat(props.locale).format(props.done); new Date().toISOString();",
  '[props.label].join(" ");',
  "<Text>{`DLX-PREVIEW-${props.done}`}</Text>;",
  "<Text>{`DLX-LD-${props.done}-A${props.done}`}</Text>;",
  "const trackingNumber = String(props.done); <Text>{trackingNumber}</Text>;",
  "const reference = tag`${props.done}`;",
  'const identifiers = { code: String(props.done), "shipmentId": String(props.done) };',
  'const parcel = { parcelCode: "" }; parcel.parcelCode = String(props.done);',
  "const one = String(props.done); const two = one; const three = two; <View key={three} />;",
  'const zone = Intl.DateTimeFormat().resolvedOptions().timeZone; (new Intl.NumberFormat("en")).resolvedOptions();',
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

  test("bare length counts respect the same exemptions", () => {
    const sample = [
      "<Text>{rows.length}</Text>;",
      "`${rows.length} rows`;",
      "// <Text>{rows.length}</Text>",
      "<View key={`${i}-${rows.length}`} />;",
      "<Text>{`DLX-${rows.length}`}</Text>;",
      "const tracking = `${rows.length}`;",
    ].join("\n");
    const file = ts.createSourceFile("/f.tsx", sample, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    expect(bareLengthNumbers(fixtures.getTypeChecker(), file).map((hit) => hit.split(":")[0])).toEqual(["1", "2"]);
  });

  test("the typed scan fails each bare number and passes formatted ones", () => {
    const checker = fixtures.getTypeChecker();
    const scan = (name: string) => {
      const file = fixtures.getSourceFile(`${FIXTURE_DIR}/${name}`)!;
      return [...bareLengthNumbers(checker, file), ...typedNumbers(checker, file)];
    };
    const first = FIXTURE_HEADER.split("\n").length;
    expect(scan("failing.tsx").map((hit) => Number(hit.split(":")[0])).sort((a, b) => a - b)).toEqual(FAILING.map((_, i) => first + i));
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
    const checker = program.getTypeChecker();
    const hits = [...bareLengthNumbers(checker, file), ...typedNumbers(checker, file)];
    const pending = PENDING[name];
    if (pending) {
      // Exact, so a fixed site lowers the count; on a mismatch every hit is listed.
      expect({ count: hits.length, hits: hits.length === pending.max ? [] : hits }).toEqual({ count: pending.max, hits: [] });
    }
    if (name.endsWith(".ts") || readsDisplayLocale(file)) {
      if (!pending) expect(hits).toEqual([]);
      return;
    }
    // A .tsx file that never reads the display locale is English-only (#1191).
    if (hits.length > 0) expect({ hits, baseline: existsSync(resolve(LITERAL_BASELINE, dirname(name), `literal-${basename(name)}.txt`)) }).toEqual({ hits, baseline: true });
  });
});
