// #1761: a number shown in FieldOps goes through the numeral policy with the
// display locale. The guard builds the FieldOps program from
// apps/fieldops/tsconfig.json and checks screens and their .ts display helpers
// for conversions of numbers to text, wherever the text goes:
// a template or `+` operand, String(), toString(), toFixed(), toPrecision(),
// join() of numbers, a JSX child, and a JSX prop that takes a node. It also
// reports date and number text made without a locale argument (toLocale*String,
// Intl.*Format, Date#toString and its siblings). Exemptions:
// - Identifier variables and properties (ID_NAME), and templates with the
//   uppercase hyphenated identifier head and identifier-only tails.
// - Geometry and style attributes (GEOMETRY_ATTRIBUTE), and x/y on tags
//   imported from react-native-svg.
// - The first key argument to Map/Set methods and arguments or returns of
//   named storage, cache and URL builders (KEY_BUILDER).
// - Comparisons, !, if and ternary conditions, and the in operator.
// - Local object property assignments, local initializers and non-exported
//   function returns when all receiver reads, uses or direct calls lead to
//   exempt sinks within three trace steps. An exported function's return is
//   not followed to its call sites.
// - Object literals returned as JsonRecord, optionally with null or undefined.
//   A `JsonRecord` property is treated as payload; a read of it that is later shown is not followed (#1850).
// - CSS custom-property pairs, SVG paths (one command head, at least two
//   substitutions, a whitespace or comma separator and path-only literals),
//   and <svg>/<path> markup without <text>.
// - URL templates with a scheme and whitespace-free literals. The guard
//   traces through encodeURIComponent and counts text= and body= values.
// - Non-decimal numeric radix encodings, Intl resolvedOptions, discarded
//   Intl format results, Intl formatToParts in explicitly string-free returns
//   or parsed only into numbers, and local Intl formatters whose every use
//   is machine-only.
// - Arguments to console methods, log[A-Z]\w* calls and *Breadcrumb calls.
// - The English-only catalog and the numeral-policy formatter itself.
// A syntax scan adds bare length counts. On main, the Today screen alone
// shows seven String() values.
import { ok } from "node:assert/strict";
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
const SVG_PATH_START = /^[MmLlHhVvCcSsQqTtAaZz]\s*$/;
const SVG_PATH_TEXT = /^[\sMmLlHhVvCcSsQqTtAaZz0-9.,-]*$/;
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/;
const TRACE_LIMIT = 3;
// Storage, cache and URL builders the repo names; a call's argument or a builder's result is a key, never shown.
const KEY_BUILDER = /^(?:URL|fetch|getItem|setItem|removeItem|build\w*(?:Url|Path|StorageKey)|\w*CacheKey)$/;
const LOG_SINK = /^log[A-Z]\w*$|Breadcrumb$/;
const COLLECTION = /^(?:Readonly)?(?:Weak)?(?:Map|Set)$/;
const COLLECTION_KEY_METHOD = /^(?:get|set|has|delete|add)$/;
const NUMBER_TO_TEXT = /^(?:toString|toFixed|toPrecision)$/;
const LOCALE_TEXT = /^toLocale(?:Date|Time)?String$/;
const DATE_TEXT = /^(?:toString|toDateString|toTimeString|toUTCString)$/;
const NUMERIC_PARSE = /^(?:Number|parseInt|parseFloat)$/;
const PARTS_LOOKUP = /^(?:find|at|trim)$/;
const COMPARISON = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.LessThanToken, ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.LessThanEqualsToken, ts.SyntaxKind.GreaterThanEqualsToken,
]);
const LOCALE_HOOK = /^(?:useMobileV2Theme|useOptionalMobileV2Theme)$/;
// Without these the checker types their values as `any` and a shown number passes unseen.
const MUST_RESOLVE = /^(?:react|react-native|@masarx\/.+)$/;
// QA build terms for this file: https://github.com/MasarX/masarx-platform/pull/1817#issuecomment-7410034159
// The first test asserts a budget of at most twice the hosted build time, capped at 180 s.
// A hosted build at or above 60 s moves the guard to the FieldOps typecheck step.
// Synchronous build budget ruling: https://github.com/MasarX/masarx-platform/pull/1817#issuecomment-7410419013
// Measured hosted build N = 5287 ms in run 47626986321 (artifact 15978366783); min(2 * 5287, 180_000) = 10_574 ms.
const BUILD_BUDGET_MS = 10_574;
const BUILD_LIMIT_MS = 60_000;

// #1806 moves these to the display locale with the catalog number functions.
const ISSUE_1806 = "https://github.com/MasarX/masarx-platform/issues/1806";
const EXCLUDED: Readonly<Record<string, string>> = {
  "App.tsx": ISSUE_1806,
  "src/mobile-real-map.tsx": ISSUE_1806,
  "src/i18n/strings-en.ts": "The English catalog is used only for English display, where Latin digits are correct.",
  "src/numeral-system-policy.ts": "the numeral-policy formatter itself; its fallbacks run only for non-finite values or when Intl fails",
};
const PENDING: Readonly<Record<string, { readonly max: number; readonly item: string }>> = {
  "src/i18n/strings-ar.ts": { max: 16, item: "#1191 Arabic catalog counts and accuracy" },
  "src/mobile-a11y-audit.ts": { max: 4, item: "#1191 accessibility findings shown in diagnostics" },
  "src/mobile-accessibility-audit.ts": { max: 3, item: "#1191 accessibility finding text" },
  "src/mobile-action-receipt.ts": { max: 6, item: "#1191 outbox sync failure messages" },
  "src/mobile-display-error.ts": { max: 1, item: "#1191 numeric error text" },
  "src/mobile-format-duration.ts": { max: 7, item: "#1191 relative duration text" },
  "src/mobile-lookup-labels.ts": { max: 1, item: "#1191 numeric lookup labels" },
  "src/mobile-outbox-aging.ts": { max: 6, item: "#1191 outbox banners and relative ages" },
  "src/mobile-shell-surface-helpers.ts": { max: 5, item: "#1191 money, value, ETA and priority labels" },
  "src/mobile-ui-event-log.ts": { max: 1, item: "guard limit: machine event type returned by exported firstMobileUiEventType (#1850)" },
  "src/mobile-v2-driver-signup.ts": { max: 1, item: "#1191 signup error fallback text" },
  "src/mobile-v2-loader-scan-input.ts": { max: 1, item: "#1191 loader scan time" },
  "src/mobile-v2-loader-submit-control.ts": { max: 2, item: "#1191 loader submit and confirmation counts" },
  "src/mobile-v2-ops-helpers.ts": { max: 3, item: "#1191 distance and speed labels" },
  "src/mobile-v2-reschedule-policy.ts": { max: 2, item: "#1191 reschedule labels" },
  "src/mobile-v2-route-map-location.ts": { max: 9, item: "#1758 route stop sequences, coordinates and accuracy" },
  "src/mobile-v2-rpc-hooks.ts": { max: 5, item: "#1191 scan-out labels" },
  "src/mobile-v2-tasks-types.ts": { max: 2, item: "#1191 task meta counts" },
  "src/mobile-wallet.ts": { max: 1, item: "#1806 wallet balance amounts shown at App.tsx:8670-8673" },
  "src/mobile-v2-preview-screen.tsx": { max: 53, item: "#1760 header subtitles (24), #1191 English toasts, cards, outbox lines, handoff quantity, cleaning cadence and earnings statement (24), #1653 clock (4), #1850 machine osVersion payload (1)" },
  "src/mobile-v2-stop-screen.tsx": { max: 1, item: "#1758 action readback count, pinned in Latin by a trunk test" },
  "src/mobile-status-announcement.tsx": { max: 1, item: "#1191 iOS status text assembled from numeric children" },
  "src/mobile-v2-cash-drop-screen.tsx": { max: 1, item: "#1653 device-locale time" },
  "src/mobile-v2-loader-today-screen.tsx": { max: 8, item: "#1191 English-only screen" },
  "src/mobile-v2-settlements-screen.tsx": { max: 2, item: "#1191 English-only screen (1), #1653 device-locale time (1)" },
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

function isCssValue(array: ts.ArrayLiteralExpression, child: ts.Node): boolean {
  const name = array.elements[0];
  return array.elements.length === 2 && array.elements[1] === child && name !== undefined
    && ((ts.isStringLiteralLike(name) && name.text.startsWith("--"))
      || (ts.isTemplateExpression(name) && name.head.text.startsWith("--")));
}

function stopsAtTemplate(template: ts.TemplateExpression): boolean {
  const head = template.head.text;
  const tails = template.templateSpans.map((span) => span.literal.text);
  return (URL_SCHEME.test(head) && [head, ...tails].every((literal) => !/\s/.test(literal)))
    || (ID_PREFIX.test(head) && tails.every((literal) => ID_SUFFIX.test(literal)))
    || (SVG_PATH_START.test(head) && tails.length >= 2 && /^[\s,]/.test(tails[0]!)
      && [head, ...tails].every((literal) => SVG_PATH_TEXT.test(literal)))
    || (/^<(?:svg|path)\b/.test(head) && [head, ...tails].every((literal) => !literal.includes("<text")));
}

function isUrlMessage(template: ts.TemplateExpression, span: ts.Node): boolean {
  const index = template.templateSpans.findIndex((part) => part === span);
  if (index < 0 || !URL_SCHEME.test(template.head.text)) return false;
  const prefix = index === 0 ? template.head.text : template.templateSpans[index - 1]!.literal.text;
  return /(?:text|body)=$/.test(prefix);
}

function returningFunction(child: ts.Node, parent: ts.Node): ts.SignatureDeclaration | undefined {
  if (ts.isArrowFunction(parent) && parent.body === child) return parent;
  return ts.isReturnStatement(parent) ? ts.findAncestor(parent, ts.isFunctionLike) : undefined;
}

// Follow converted text out through expressions that pass it on (ternary branches,
// `??`, `||`, `&&`, `+`, templates, arrays, spreads, objects, method chains such
// as `.join()`, callbacks and immediately called functions) to where it goes.
function climb(node: ts.Node): readonly [ts.Node, ts.Node] {
  let child: ts.Node = node;
  let parent = node.parent;
  for (;;) {
    if (ts.isParenthesizedExpression(parent) || ts.isTemplateSpan(parent)
      || (ts.isTemplateExpression(parent) && !stopsAtTemplate(parent))
      || (ts.isTaggedTemplateExpression(parent) && parent.template === child)
      || (ts.isArrayLiteralExpression(parent) && !isCssValue(parent, child))
      || ts.isSpreadElement(parent) || ts.isObjectLiteralExpression(parent)
      || ts.isAsExpression(parent) || ts.isNonNullExpression(parent)
      || (ts.isPropertyAssignment(parent) && !ID_NAME.test(propertyName(parent.name)))
      || (ts.isShorthandPropertyAssignment(parent) && parent.name === child && !ID_NAME.test(parent.name.text))
      || (ts.isConditionalExpression(parent) && parent.condition !== child)
      || (ts.isCallExpression(parent) && ts.isIdentifier(parent.expression) && parent.expression.text === "encodeURIComponent"
        && parent.arguments[0] === child)
      || (ts.isBinaryExpression(parent) && PASS_THROUGH.has(parent.operatorToken.kind))) {
      [child, parent] = [parent, parent.parent];
      continue;
    }
    if (ts.isPropertyAccessExpression(parent) && parent.expression === child && ts.isCallExpression(parent.parent)
      && parent.parent.expression === parent) {
      [child, parent] = [parent.parent, parent.parent.parent];
      continue;
    }
    const fn = returningFunction(child, parent);
    const call = fn === undefined ? undefined : callOf(fn);
    if (call === undefined) return [child, parent];
    [child, parent] = [call, call.parent];
  }
}

function functionBinding(fn: ts.SignatureDeclaration): ts.Identifier | undefined {
  if (ts.isFunctionDeclaration(fn)) return fn.name;
  return ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name) ? fn.parent.name : undefined;
}

function references(checker: ts.TypeChecker, name: ts.Identifier): ts.Identifier[] {
  const symbol = checker.getSymbolAtLocation(name);
  const scope = ts.findAncestor(name.parent, (node) => ts.isBlock(node) || ts.isSourceFile(node))!;
  const uses: ts.Identifier[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node !== name && node.text === name.text && (checker.getSymbolAtLocation(node) === symbol
      || (ts.isShorthandPropertyAssignment(node.parent) && checker.getShorthandAssignmentValueSymbol(node.parent) === symbol)
      || (ts.isExportSpecifier(node.parent) && checker.getExportSpecifierLocalTargetSymbol(node.parent) === symbol))) {
      uses.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(scope);
  return uses;
}

function declaresJsonRecord(type: ts.TypeNode): boolean {
  const parts = (ts.isUnionTypeNode(type) ? type.types : [type]).filter((part) =>
    part.kind !== ts.SyntaxKind.UndefinedKeyword
    && !(ts.isLiteralTypeNode(part) && part.literal.kind === ts.SyntaxKind.NullKeyword));
  return parts.length > 0 && parts.every((part) =>
    ts.isTypeReferenceNode(part) && ts.isIdentifier(part.typeName) && part.typeName.text === "JsonRecord");
}

function isSvgCoordinate(checker: ts.TypeChecker, attribute: ts.JsxAttribute, name: string): boolean {
  if (name !== "x" && name !== "y") return false;
  const tag = attribute.parent.parent.tagName;
  const binding = ts.isPropertyAccessExpression(tag) ? tag.expression : tag;
  return checker.getSymbolAtLocation(binding)?.declarations?.some((declaration) => {
    const source = ts.findAncestor(declaration, ts.isImportDeclaration)?.moduleSpecifier;
    return source !== undefined && ts.isStringLiteral(source) && source.text === "react-native-svg";
  }) ?? false;
}

// Identifier conversions and other non-display uses.
function isExempt(checker: ts.TypeChecker, node: ts.Node, depth = 0): boolean {
  const [child, parent] = climb(node);
  const owner = ts.isJsxExpression(parent) ? parent.parent : parent;
  if (ts.isJsxAttribute(owner)) {
    const name = propertyName(owner.name);
    return ID_NAME.test(name) || GEOMETRY_ATTRIBUTE.test(name) || isSvgCoordinate(checker, owner, name);
  }
  if (ts.isTemplateExpression(owner)) return !isUrlMessage(owner, child);
  if (ts.isArrayLiteralExpression(owner) || ts.isPropertyAssignment(owner) || ts.isShorthandPropertyAssignment(owner)) return true;
  if (ts.isIfStatement(owner) && owner.expression === child) return true;
  if (ts.isConditionalExpression(owner) && owner.condition === child) return true;
  if (ts.isPrefixUnaryExpression(owner) && owner.operator === ts.SyntaxKind.ExclamationToken) return true;
  if (ts.isBinaryExpression(owner)) {
    if (COMPARISON.has(owner.operatorToken.kind) || owner.operatorToken.kind === ts.SyntaxKind.InKeyword) return true;
    if (owner.operatorToken.kind !== ts.SyntaxKind.EqualsToken || owner.right !== child) return false;
    const target = owner.left;
    const name = ts.isPropertyAccessExpression(target) ? target.name
      : ts.isElementAccessExpression(target) && ts.isStringLiteralLike(target.argumentExpression) ? target.argumentExpression
      : ts.isIdentifier(target) ? target : undefined;
    if (name !== undefined && ID_NAME.test(name.text)) return true;
    if (depth >= TRACE_LIMIT || !ts.isPropertyAccessExpression(target) || !ts.isIdentifier(target.expression)) return false;
    const receiver = target.expression;
    const binding = checker.getSymbolAtLocation(receiver)?.valueDeclaration;
    if (binding === undefined || !ts.isVariableDeclaration(binding) || !ts.isIdentifier(binding.name)) return false;
    const reads = references(checker, binding.name).filter((use) => use !== receiver);
    return reads.length > 0 && reads.every((use) => isExempt(checker, use, depth + 1));
  }
  if (ts.isCallExpression(owner) || ts.isNewExpression(owner)) {
    const callee = owner.expression;
    const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
    if (ts.isCallExpression(owner) && owner.arguments.some((argument) => argument === child)
      && (LOG_SINK.test(name) || (ts.isPropertyAccessExpression(callee)
        && ts.isIdentifier(callee.expression) && callee.expression.text === "console"))) return true;
    return KEY_BUILDER.test(name) || (ts.isPropertyAccessExpression(callee) && owner.arguments?.[0] === child
      && COLLECTION_KEY_METHOD.test(name) && COLLECTION.test(checker.getTypeAtLocation(callee.expression).getSymbol()?.name ?? ""));
  }
  const fn = returningFunction(child, owner);
  if (fn !== undefined) {
    if (fn.type !== undefined && ts.isObjectLiteralExpression(child) && declaresJsonRecord(fn.type)) return true;
    const binding = functionBinding(fn);
    if (ts.isFunctionExpression(fn) && fn.name !== undefined && KEY_BUILDER.test(fn.name.text)) return true;
    if (binding === undefined) return false;
    if (KEY_BUILDER.test(binding.text)) return true;
    const declaration = binding.parent;
    if (depth >= TRACE_LIMIT || (!ts.isFunctionDeclaration(declaration) && !ts.isVariableDeclaration(declaration))
      || (ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Export) !== 0) return false;
    const calls = references(checker, binding);
    return calls.length > 0 && calls.every((use) => ts.isCallExpression(use.parent) && use.parent.expression === use
      && isExempt(checker, use.parent, depth + 1));
  }
  if (ts.isVariableDeclaration(owner) && owner.initializer === child && ts.isIdentifier(owner.name)) {
    if (ID_NAME.test(owner.name.text)) return true;
    // Other locals are exempt only when every use is exempt.
    if (depth < TRACE_LIMIT) {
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
  const convertsNumber = (value: ts.Node): boolean => canShowNumber(checker, value) || joinsNumbers(checker, value);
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
      && canShowNumber(checker, node.expression) && takesNode(checker, node.expression)
      && !isExempt(checker, node.expression)) {
      hit(node.expression, "a number given to a prop that shows it");
    } else if (ts.isTemplateSpan(node) && convertsNumber(node.expression) && !isExempt(checker, node)) {
      hit(node.expression, "a number put into text");
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken && !isNumber(checker, node)
      && (canShowNumber(checker, node.left) || canShowNumber(checker, node.right)) && !isExempt(checker, node)) {
      hit(node, "a number joined into text");
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "String"
      && node.arguments.length === 1 && convertsNumber(node.arguments[0]!) && !isExempt(checker, node)) {
      hit(node, "String() of a number");
    } else if (receiver !== undefined && NUMBER_TO_TEXT.test(method) && !usesRadixEncoding(method, call!.arguments?.[0])
      && (canShowNumber(checker, receiver) || (method === "toString" && joinsNumbers(checker, receiver))) && !isExempt(checker, node)) {
      hit(node, `${method}() of a number`);
    } else if (receiver !== undefined && method === "join" && joinsNumbers(checker, receiver) && !isExempt(checker, node)) {
      hit(node, "join() of numbers");
    } else if (((receiver !== undefined && ((LOCALE_TEXT.test(method) && (canShowNumber(checker, receiver) || isDate(checker, receiver))
        && lacksDisplayLocale(call!.arguments?.[0])) || (DATE_TEXT.test(method) && isDate(checker, receiver))))
      || (intl && lacksDisplayLocale(call!.arguments?.[0]) && !isMachineIntl(checker, node))) && !isExempt(checker, node)) {
      hit(node, "date or number text without the display locale");
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return hits;
}

function usesRadixEncoding(method: string, radix: ts.Expression | undefined): boolean {
  return method === "toString" && radix !== undefined && ts.isNumericLiteral(radix) && Number(radix.text) !== 10;
}

function hasNoStringPart(checker: ts.TypeChecker, typeNode: ts.TypeNode): boolean {
  const visited = new Set<ts.Type>();
  const visit = (type: ts.Type): boolean => valueParts(type).every((part) => {
    if (visited.has(part)) return true;
    visited.add(part);
    if ((part.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter)) !== 0) return false;
    if (part.isIntersection()) return part.types.every(visit);
    if ((part.flags & ts.TypeFlags.Object) === 0) return true;
    if (checker.isArrayType(part) || checker.isTupleType(part)) {
      return checker.getTypeArguments(part as ts.TypeReference).every(visit);
    }
    return part.getCallSignatures().length === 0
      && checker.getIndexInfosOfType(part).every((index) => visit(index.type))
      && checker.getPropertiesOfType(part).every((property) => visit(checker.getTypeOfSymbolAtLocation(property, typeNode)));
  });
  return visit(checker.getTypeFromTypeNode(typeNode));
}

function isMachinePartsResult(checker: ts.TypeChecker, node: ts.Node, depth = 0): boolean {
  let child: ts.Node = node;
  let parent = node.parent;
  for (;;) {
    if (ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent) || ts.isAsExpression(parent)
      || (ts.isElementAccessExpression(parent) && parent.expression === child)
      || (ts.isConditionalExpression(parent) && parent.condition !== child)) {
      [child, parent] = [parent, parent.parent];
      continue;
    }
    if (ts.isPropertyAccessExpression(parent) && parent.expression === child) {
      if (ts.isCallExpression(parent.parent) && parent.parent.expression === parent) {
        if (!PARTS_LOOKUP.test(parent.name.text)) return false;
        [child, parent] = [parent.parent, parent.parent.parent];
        continue;
      }
      if (parent.name.text !== "value") return false;
      [child, parent] = [parent, parent.parent];
      continue;
    }
    break;
  }
  if (ts.isIfStatement(parent) && parent.expression === child) return true;
  if (ts.isConditionalExpression(parent) && parent.condition === child) return true;
  if (ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken) return true;
  if (ts.isBinaryExpression(parent) && COMPARISON.has(parent.operatorToken.kind)) return true;
  if (ts.isCallExpression(parent) && ts.isIdentifier(parent.expression)
    && NUMERIC_PARSE.test(parent.expression.text) && parent.arguments[0] === child) return true;
  if (depth < TRACE_LIMIT && ts.isVariableDeclaration(parent) && parent.initializer === child && ts.isIdentifier(parent.name)) {
    const uses = references(checker, parent.name);
    return uses.length > 0 && uses.every((use) => isMachinePartsResult(checker, use, depth + 1));
  }
  return false;
}

function isMachineIntl(checker: ts.TypeChecker, formatter: ts.Node, depth = 0): boolean {
  let current: ts.Node = formatter;
  while (ts.isParenthesizedExpression(current.parent)) current = current.parent;
  const access = current.parent;
  if (ts.isPropertyAccessExpression(access) && access.expression === current
    && ts.isCallExpression(access.parent) && access.parent.expression === access) {
    if (access.name.text === "resolvedOptions") return true;
    if (access.name.text === "format") {
      let result: ts.Node = access.parent;
      while (ts.isParenthesizedExpression(result.parent)) result = result.parent;
      return ts.isExpressionStatement(result.parent);
    }
    if (access.name.text !== "formatToParts") return false;
    const type = ts.findAncestor(access.parent, ts.isFunctionLike)?.type;
    return (type !== undefined && hasNoStringPart(checker, type)) || isMachinePartsResult(checker, access.parent, depth);
  }
  if (depth >= TRACE_LIMIT) return false;
  let child: ts.Node = current;
  let parent = current.parent;
  while (ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent) || ts.isAsExpression(parent)
    || (ts.isConditionalExpression(parent) && parent.condition !== child)) {
    [child, parent] = [parent, parent.parent];
  }
  if (!ts.isVariableDeclaration(parent) || parent.initializer !== child || !ts.isIdentifier(parent.name)) return false;
  const uses = references(checker, parent.name);
  return uses.length > 0 && uses.every((use) => isMachineIntl(checker, use, depth + 1));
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
  + 'import { Text as SvgText } from "react-native-svg";\n'
  + "declare const storage: { setItem(key: string, value: string): void };\n"
  + "declare function format(value: number): string;\n"
  + "declare function formatMobileV2Number(value: number, locale?: string): string;\n"
  + "declare function share(text: string): void;\n"
  + "declare function tag(parts: TemplateStringsArray, ...values: unknown[]): string;\n"
  + "declare function buildStopUrl(path: string): string;\n"
  + "declare function Row(row: { readonly value: ReactNode }): ReactElement;\n"
  + "declare function Ring(ring: { readonly size: number | string }): ReactElement;\n"
  + "declare const rows: readonly string[];\n"
  + "type JsonRecord = Record<string, unknown>;\n"
  + "declare const props: { readonly done: number; readonly label: string; readonly locale: string; readonly children: ReactNode; readonly left: number | null };\n";
const TWO_NUMBER_LABEL = "share(`A${props.done}-${props.done}`);";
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
  "<View title={`M 0 ${props.done} stops`} />;",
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
  "const pair = [props.label, `${props.done} left`];",
  "share(`Me ${props.done}`);",
  "share(`<svg><text>${props.done}</text></svg>`);",
  "const msg = `${props.done} parcels`; share(`sms:1?body=${encodeURIComponent(msg)}`);",
  "function buildMessageUrl(): string { return `https://example.com/?text=${encodeURIComponent(String(props.done))}`; }",
  "props.done.toString(10);",
  'const formatted = new Intl.DateTimeFormat("en").format(0);',
  'function label(): string { return new Intl.DateTimeFormat("en").formatToParts(0).map((p) => p.value).join(""); }',
  'function labelRecord(): { label: string } { return { label: new Intl.DateTimeFormat("en").formatToParts(0)[0]!.value }; }',
  "function eventValue() { return String(props.done); } function event(): JsonRecord { return { value: eventValue() }; } share(eventValue());",
  "declare const spanNumber: string | number; const spanText = `${spanNumber} left`;",
  'declare const plusNumber: string | number; const plusText = "Stops: " + plusNumber;',
  "declare const stringNumber: string | number; String(stringNumber);",
  "declare const nodeNumber: string | number; <Row value={nodeNumber} />;",
  "declare function Caption(props: { x: ReactNode }): ReactElement; <Caption x={props.done} />;",
  "function wrap(): JsonRecord & { t: string } { return { t: `${props.done} stops` }; } <Text>{wrap().t}</Text>;",
  'share(`${props.left ?? "?"} left`);',
  "declare const textNumber: string | number; textNumber.toString();",
  "declare const localeNumber: string | number; localeNumber.toLocaleString();",
  "share(`A${props.done}`);",
  "share(`at ${props.done}`);",
  TWO_NUMBER_LABEL,
  "<Text>{`total: ${props.done} stops`}</Text>;",
  'const cachedFormat = new Intl.DateTimeFormat("en"); share(cachedFormat.format(0));',
  'const cachedParts = props.done > 0 ? null : new Intl.DateTimeFormat("en"); const badPart = cachedParts?.formatToParts(0).find((p) => p.type === "hour"); share(badPart?.value ?? "");',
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
  'const vars = [[`--gap-${props.label}`, `${props.done}px`], ["--w", String(props.done)]];',
  "share(`M${props.done} ${props.done}h1v1h-1z`);",
  'share(`<svg width="${props.done}">`);',
  "<SvgText x={props.done} y={String(props.done)} />;",
  "const dest = `${props.done},${props.done}`; share(`geo:${encodeURIComponent(dest)}`);",
  "props.done.toString(16);",
  'try { new Intl.DateTimeFormat("en").format(0); } catch {}',
  'function parts(): Record<string, number> { return Object.fromEntries(new Intl.DateTimeFormat("en").formatToParts(0).map((p) => [p.type, Number(p.value)])); }',
  'function eventValue() { return String(props.done); } function event(): JsonRecord | null { const value = eventValue(); if (!value) return null; const meta: JsonRecord = {}; if (value && !("at" in meta)) meta.at = value; return { value, meta }; }',
  'declare function logDebugFailure(label: string, message: string, namespace: string): void; logDebugFailure("x", `${props.left ?? "?"}`, "ns");',
  "console.info(`${props.done} stops`);",
  "declare function addBreadcrumb(message: string): void; addBreadcrumb(`${props.done} stops`);",
  'const hourClock = props.done > 0 ? null : new Intl.DateTimeFormat("en", { hour: "numeric" }); const hourPart = hourClock?.formatToParts(0).find((p) => p.type === "hour"); const localHour = hourPart ? Number(hourPart.value) : null;',
];
const FIXTURES: Readonly<Record<string, string>> = {
  [`${FIXTURE_DIR}/failing.tsx`]: FIXTURE_HEADER + FAILING.join("\n"),
  [`${FIXTURE_DIR}/passing.tsx`]: FIXTURE_HEADER + PASSING.join("\n"),
};

let program: ts.Program;
let fixtures: ts.Program | undefined;
let buildMs = 0;

function fixtureProgram(): ts.Program {
  if (fixtures !== undefined) return fixtures;
  // The fixtures reuse the program's parsed files, so `react` types come from the same install.
  const host = ts.createCompilerHost(config.options, true);
  const read = host.getSourceFile.bind(host);
  const exists = host.fileExists.bind(host);
  host.fileExists = (name) => name in FIXTURES || exists(name);
  host.getSourceFile = (name, language, ...rest) => FIXTURES[name] !== undefined
    ? ts.createSourceFile(name, FIXTURES[name], language, true, ts.ScriptKind.TSX)
    : program.getSourceFile(name) ?? read(name, language, ...rest);
  fixtures = ts.createProgram(Object.keys(FIXTURES), config.options, host);
  return fixtures;
}

const BUILD_TEST = "builds the FieldOps program";
test(BUILD_TEST, () => {
  const started = Date.now();
  const built = ts.createProgram(config.fileNames, config.options);
  built.getTypeChecker();
  buildMs = Date.now() - started;
  console.log(`FieldOps program built in ${buildMs} ms`);
  program = built;
  // Jest's timeout cannot stop a synchronous test, so the assertion enforces the budget.
  expect(buildMs).toBeLessThanOrEqual(BUILD_BUDGET_MS);
});

describe("FieldOps shows numbers through the numeral policy (#1761)", () => {
  beforeEach(() => {
    ok(program, `FieldOps program was not built by '${BUILD_TEST}'`);
  });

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
    expect(bareLengthNumbers(fixtureProgram().getTypeChecker(), file).map((hit) => hit.split(":")[0])).toEqual(["1", "2"]);
  });

  test("the typed scan fails each bare number and passes formatted ones", () => {
    const fixture = fixtureProgram();
    const checker = fixture.getTypeChecker();
    const scan = (name: string) => {
      const file = fixture.getSourceFile(`${FIXTURE_DIR}/${name}`)!;
      return [...bareLengthNumbers(checker, file), ...typedNumbers(checker, file)];
    };
    const first = FIXTURE_HEADER.split("\n").length;
    const expected = FAILING.flatMap((fixture, i) => {
      const line = first + i;
      return fixture === TWO_NUMBER_LABEL ? [line, line] : [line];
    });
    expect(scan("failing.tsx").map((hit) => Number(hit.split(":")[0])).sort((a, b) => a - b)).toEqual(expected);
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
      return;
    }
    if (name.endsWith(".ts") || readsDisplayLocale(file)) {
      expect(hits).toEqual([]);
      return;
    }
    // A .tsx file that never reads the display locale is English-only (#1191).
    if (hits.length > 0) expect({ hits, baseline: existsSync(resolve(LITERAL_BASELINE, dirname(name), `literal-${basename(name)}.txt`)) }).toEqual({ hits, baseline: true });
  });
});
