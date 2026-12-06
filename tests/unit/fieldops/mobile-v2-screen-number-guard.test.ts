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
// - Local object property assignments (dot and bracket), local initializers,
//   function returns (local and exported across files, with cycle detection;
//   exported returns must reach at least one cross-file caller, so uncalled
//   or same-file-only exports fail closed), known function arguments, React
//   useState/useCallback flows and JSX component props when all tracked
//   property reads, uses or direct calls lead to exempt sinks (including
//   .rpc() and outbox .enqueue() transport calls, and Object.freeze /
//   JSON.stringify / attestRpc pass-throughs).
// - Property reads on JsonRecord and plain objects are followed to their
//   actual use; a read that reaches display produces a guard hit, while
//   machine-only reads and unrelated properties are exempt (#1850).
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
const CALL_TRACE_LIMIT = 12;
// Storage, cache and URL builders the repo names; a call's argument or a builder's result is a key, never shown.
const KEY_BUILDER = /^(?:URL|fetch|getItem|setItem|removeItem|build\w*(?:Url|Path|StorageKey)|\w*CacheKey)$/;
const LOG_SINK = /^log[A-Z]\w*$|Breadcrumb$/;
const RPC_SINK = /^(?:rpc|enqueue)$/;
const REACT_HOOK_DEPS = /^(?:useCallback|useMemo|useEffect|useLayoutEffect)$/;
const OBJECT_COERCE = /^(?:toString|valueOf|toJSON)$/;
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
  "src/mobile-outbox-aging.ts": { max: 3, item: "#1191 outbox banners" },
  "src/mobile-shell-surface-helpers.ts": { max: 5, item: "#1191 money, value, ETA and priority labels" },
  "src/mobile-v2-driver-signup.ts": { max: 1, item: "#1191 signup error fallback text" },
  "src/mobile-v2-loader-scan-input.ts": { max: 1, item: "#1191 loader scan time" },
  "src/mobile-v2-ops-helpers.ts": { max: 3, item: "#1191 distance and speed labels" },
  "src/mobile-v2-reschedule-policy.ts": { max: 2, item: "#1191 reschedule labels" },
  "src/mobile-v2-route-map-location.ts": { max: 9, item: "#1758 route stop sequences, coordinates and accuracy" },
  "src/mobile-v2-rpc-hooks.ts": { max: 5, item: "#1191 scan-out labels" },
  "src/mobile-v2-tasks-types.ts": { max: 2, item: "#1191 task meta counts" },
  "src/mobile-wallet.ts": { max: 1, item: "#1806 wallet balance amounts shown at App.tsx:8670-8673" },
  "src/mobile-v2-preview-screen.tsx": { max: 52, item: "#1760 header subtitles (24), #1191 English toasts, cards, outbox lines, handoff quantity, cleaning cadence and earnings statement (24), #1653 clock (4)" },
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

function isUseCallbackWrapper(node: ts.Node, child: ts.Node): boolean {
  if (!ts.isCallExpression(node) || node.arguments[0] !== child) return false;
  const callee = node.expression;
  const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
  return name === "useCallback";
}

function isHookDependencyRef(node: ts.Node): boolean {
  const array = node.parent;
  if (!ts.isArrayLiteralExpression(array)) return false;
  const call = array.parent;
  if (!ts.isCallExpression(call) || call.arguments[1] !== array) return false;
  const callee = call.expression;
  const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
  return REACT_HOOK_DEPS.test(name);
}

// The call that receives a function's result: a callback's call or an immediate call.
function callOf(fn: ts.Node): { readonly call: ts.CallExpression; readonly immediate: boolean } | undefined {
  let outer = fn;
  while (ts.isParenthesizedExpression(outer.parent)) outer = outer.parent;
  const call = outer.parent;
  if (!ts.isCallExpression(call) || isUseCallbackWrapper(call, outer)) return undefined;
  if (call.expression === outer) return { call, immediate: true };
  return call.arguments.some((argument) => argument === outer) ? { call, immediate: false } : undefined;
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

function isPassThroughCall(call: ts.CallExpression, child: ts.Node): "preserve" | "clear" | undefined {
  const callee = call.expression;
  if (ts.isIdentifier(callee) && callee.text === "encodeURIComponent" && call.arguments[0] === child) return "clear";
  if (ts.isPropertyAccessExpression(callee)) {
    if (ts.isIdentifier(callee.expression) && callee.expression.text === "Object"
      && callee.name.text === "freeze" && call.arguments[0] === child) return "preserve";
    if (ts.isIdentifier(callee.expression) && callee.expression.text === "JSON"
      && callee.name.text === "stringify" && call.arguments[0] === child) return "clear";
    if (callee.name.text === "attestRpc" && call.arguments[1] === child) return "preserve";
  }
  return undefined;
}

// Follow converted text out through expressions that pass it on (ternary branches,
// `??`, `||`, `&&`, `+`, await, templates, arrays, spreads, objects, pass-through
// wrappers, method chains such as `.join()`, callbacks and immediately called
// functions) while tracking the property path inside plain objects / JsonRecords.
function climb(node: ts.Node, initialPath: readonly string[] = []): {
  readonly child: ts.Node;
  readonly parent: ts.Node;
  readonly path: readonly string[];
} {
  let child: ts.Node = node;
  let parent = node.parent;
  let path = initialPath;
  for (;;) {
    if (ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isNonNullExpression(parent)
      || ts.isSatisfiesExpression(parent) || ts.isAwaitExpression(parent)
      || ts.isSpreadAssignment(parent) || ts.isObjectLiteralExpression(parent)
      || (ts.isConditionalExpression(parent) && parent.condition !== child)) {
      [child, parent] = [parent, parent.parent];
      continue;
    }
    if (ts.isBinaryExpression(parent) && PASS_THROUGH.has(parent.operatorToken.kind)) {
      if (parent.operatorToken.kind === ts.SyntaxKind.PlusToken) path = [];
      [child, parent] = [parent, parent.parent];
      continue;
    }
    if (ts.isPropertyAssignment(parent) && parent.initializer === child) {
      const isDynamic = ts.isComputedPropertyName(parent.name) && !ts.isStringLiteralLike(parent.name.expression);
      const name = isDynamic ? undefined : propertyName(parent.name);
      if (name !== undefined && ID_NAME.test(name)) return { child, parent, path };
      path = name !== undefined ? [name, ...path] : [];
      [child, parent] = [parent, parent.parent];
      continue;
    }
    if (ts.isShorthandPropertyAssignment(parent) && parent.name === child) {
      if (ID_NAME.test(parent.name.text)) return { child, parent, path };
      path = [parent.name.text, ...path];
      [child, parent] = [parent, parent.parent];
      continue;
    }
    if (ts.isTemplateSpan(parent)
      || (ts.isTemplateExpression(parent) && !stopsAtTemplate(parent))
      || (ts.isTaggedTemplateExpression(parent) && parent.template === child)
      || (ts.isArrayLiteralExpression(parent) && !isCssValue(parent, child))
      || ts.isSpreadElement(parent)) {
      path = [];
      [child, parent] = [parent, parent.parent];
      continue;
    }
    if (ts.isCallExpression(parent)) {
      const passThrough = isPassThroughCall(parent, child);
      if (passThrough !== undefined) {
        if (passThrough === "clear") path = [];
        [child, parent] = [parent, parent.parent];
        continue;
      }
    }
    if (path.length === 0 && ts.isPropertyAccessExpression(parent) && parent.expression === child
      && ts.isCallExpression(parent.parent) && parent.parent.expression === parent) {
      [child, parent] = [parent.parent, parent.parent.parent];
      continue;
    }
    const fn = returningFunction(child, parent);
    const received = fn === undefined ? undefined : callOf(fn);
    if (received === undefined) return { child, parent, path };
    if (!received.immediate) path = [];
    [child, parent] = [received.call, received.call.parent];
  }
}

function functionBinding(fn: ts.SignatureDeclaration): ts.Identifier | undefined {
  if (ts.isFunctionDeclaration(fn)) return fn.name;
  let holder: ts.Node = fn;
  while (ts.isParenthesizedExpression(holder.parent)) holder = holder.parent;
  if (isUseCallbackWrapper(holder.parent, holder)) holder = holder.parent;
  return ts.isVariableDeclaration(holder.parent) && ts.isIdentifier(holder.parent.name) ? holder.parent.name : undefined;
}

function resolveSymbol(checker: ts.TypeChecker, symbol: ts.Symbol | undefined): ts.Symbol | undefined {
  let current = symbol;
  const seen = new Set<ts.Symbol>();
  while (current !== undefined && (current.flags & ts.SymbolFlags.Alias) !== 0 && !seen.has(current)) {
    seen.add(current);
    current = checker.getAliasedSymbol(current);
  }
  return current;
}

function isExportedSymbol(checker: ts.TypeChecker, file: ts.SourceFile, symbol: ts.Symbol): boolean {
  const fileSymbol = checker.getSymbolAtLocation(file);
  if (fileSymbol === undefined) return false;
  return checker.getExportsOfModule(fileSymbol).some((exported) => resolveSymbol(checker, exported) === symbol);
}

interface ProgramIndex {
  readonly importersByFile: ReadonlyMap<string, ReadonlySet<ts.SourceFile>>;
  readonly exportedUses: Map<ts.Symbol, readonly ts.Node[]>;
}

const programIndexes = new WeakMap<ts.Program, ProgramIndex>();

function getProgramIndex(program: ts.Program, checker: ts.TypeChecker): ProgramIndex {
  const cached = programIndexes.get(program);
  if (cached !== undefined) return cached;
  const importersByFile = new Map<string, Set<ts.SourceFile>>();
  for (const sf of program.getSourceFiles()) {
    if (sf.isDeclarationFile) continue;
    for (const statement of sf.statements) {
      if ((!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement))
        || statement.moduleSpecifier === undefined || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
      const modSymbol = checker.getSymbolAtLocation(statement.moduleSpecifier);
      const target = modSymbol?.valueDeclaration ?? modSymbol?.declarations?.[0];
      if (target !== undefined && ts.isSourceFile(target) && !target.isDeclarationFile) {
        let importers = importersByFile.get(target.fileName);
        if (importers === undefined) {
          importers = new Set<ts.SourceFile>();
          importersByFile.set(target.fileName, importers);
        }
        importers.add(sf);
      }
    }
  }
  const created: ProgramIndex = { importersByFile, exportedUses: new Map() };
  programIndexes.set(program, created);
  return created;
}

function importingFiles(index: ProgramIndex, declFile: ts.SourceFile): readonly ts.SourceFile[] {
  const visited = new Set<ts.SourceFile>([declFile]);
  const queue: ts.SourceFile[] = [declFile];
  for (let i = 0; i < queue.length; i++) {
    const current = queue[i];
    if (current === undefined) continue;
    const importers = index.importersByFile.get(current.fileName);
    if (importers === undefined) continue;
    for (const importer of importers) {
      if (!visited.has(importer)) {
        visited.add(importer);
        queue.push(importer);
      }
    }
  }
  return queue;
}

function localNamesForSymbol(
  checker: ts.TypeChecker,
  sf: ts.SourceFile,
  symbol: ts.Symbol,
  bindingName: string,
): ReadonlySet<string> {
  const names = new Set<string>([bindingName, symbol.name]);
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement) || statement.importClause === undefined) continue;
    const clause = statement.importClause;
    if (clause.name !== undefined && resolveSymbol(checker, checker.getSymbolAtLocation(clause.name)) === symbol) {
      names.add(clause.name.text);
    }
    const bindings = clause.namedBindings;
    if (bindings !== undefined && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        if (resolveSymbol(checker, checker.getSymbolAtLocation(element.name)) === symbol) {
          names.add(element.name.text);
        }
      }
    } else if (bindings !== undefined && ts.isNamespaceImport(bindings) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const modSymbol = checker.getSymbolAtLocation(statement.moduleSpecifier);
      if (modSymbol !== undefined) {
        for (const exported of checker.getExportsOfModule(modSymbol)) {
          if (resolveSymbol(checker, exported) === symbol) names.add(exported.name);
        }
      }
    }
  }
  return names;
}

function crossFileUses(
  program: ts.Program,
  checker: ts.TypeChecker,
  binding: ts.Identifier,
  symbol: ts.Symbol,
): readonly ts.Node[] {
  const index = getProgramIndex(program, checker);
  const cached = index.exportedUses.get(symbol);
  if (cached !== undefined) return cached;
  const uses: ts.Node[] = [];
  for (const sf of importingFiles(index, binding.getSourceFile())) {
    const names = localNamesForSymbol(checker, sf, symbol, binding.text);
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && node !== binding && names.has(node.text)) {
        const parent = node.parent;
        const isSkippedSyntax = ts.isImportSpecifier(parent)
          || ts.isImportClause(parent)
          || ts.isNamespaceImport(parent)
          || ts.isExportSpecifier(parent)
          || (ts.isExportAssignment(parent) && parent.expression === node)
          || (ts.isFunctionDeclaration(parent) && parent.name === node)
          || ts.findAncestor(node, ts.isTypeNode) !== undefined;
        if (!isSkippedSyntax) {
          const rawSym = ts.isShorthandPropertyAssignment(parent) && parent.name === node
            ? checker.getShorthandAssignmentValueSymbol(parent)
            : checker.getSymbolAtLocation(node);
          if (resolveSymbol(checker, rawSym) === symbol) {
            uses.push(ts.isPropertyAccessExpression(parent) && parent.name === node ? parent : node);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  index.exportedUses.set(symbol, uses);
  return uses;
}

function references(checker: ts.TypeChecker, name: ts.Identifier): ts.Identifier[] {
  const symbol = checker.getSymbolAtLocation(name);
  const param = ts.findAncestor(name.parent, ts.isParameter);
  const scope = param !== undefined
    ? param.parent
    : ts.findAncestor(name.parent, (node) => ts.isBlock(node) || ts.isSourceFile(node))!;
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

function isArrayOrTuple(checker: ts.TypeChecker, node: ts.Node): boolean {
  const parts = valueParts(checker.getTypeAtLocation(node));
  return parts.length > 0 && parts.every((part) => checker.isArrayType(part) || checker.isTupleType(part));
}

function unwrapCallable(node: ts.Expression): ts.SignatureDeclaration | undefined {
  let current: ts.Expression = node;
  for (;;) {
    if (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isNonNullExpression(current)) {
      current = current.expression;
      continue;
    }
    if (ts.isCallExpression(current)) {
      const callee = current.expression;
      const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
      const first = current.arguments[0];
      if (first !== undefined && (name === "useCallback" || name === "memo" || name === "forwardRef")) {
        current = first;
        continue;
      }
    }
    break;
  }
  return (ts.isFunctionExpression(current) || ts.isArrowFunction(current)) && current.body !== undefined
    ? current
    : undefined;
}

function resolveCallable(checker: ts.TypeChecker, expression: ts.Node): ts.SignatureDeclaration | undefined {
  const symbol = resolveSymbol(checker, checker.getSymbolAtLocation(expression));
  if (symbol === undefined) return undefined;
  for (const declaration of symbol.declarations ?? []) {
    if (declaration.getSourceFile().isDeclarationFile) continue;
    if (ts.isFunctionDeclaration(declaration) && declaration.body !== undefined) return declaration;
    if (ts.isVariableDeclaration(declaration) && declaration.initializer !== undefined) {
      const fn = unwrapCallable(declaration.initializer);
      if (fn !== undefined) return fn;
    }
  }
  return undefined;
}

function resolveStateSetterBinding(checker: ts.TypeChecker, callee: ts.Identifier): ts.Identifier | undefined {
  const declaration = checker.getSymbolAtLocation(callee)?.valueDeclaration;
  if (declaration === undefined || !ts.isBindingElement(declaration) || !ts.isIdentifier(declaration.name)) return undefined;
  const pattern = declaration.parent;
  if (!ts.isArrayBindingPattern(pattern) || pattern.elements[1] !== declaration) return undefined;
  const stateElement = pattern.elements[0];
  if (stateElement === undefined || !ts.isBindingElement(stateElement) || !ts.isIdentifier(stateElement.name)) return undefined;
  const variable = pattern.parent;
  if (!ts.isVariableDeclaration(variable) || variable.initializer === undefined || !ts.isCallExpression(variable.initializer)) {
    return undefined;
  }
  const hook = variable.initializer.expression;
  const hookName = ts.isIdentifier(hook) ? hook.text : ts.isPropertyAccessExpression(hook) ? hook.name.text : "";
  return hookName === "useState" ? stateElement.name : undefined;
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

type TraceResult = "exempt" | "cycle" | "unsafe";

interface CallFrame {
  readonly fn: ts.SignatureDeclaration;
  readonly call: ts.CallExpression;
}

interface TraceState {
  readonly program: ts.Program;
  readonly checker: ts.TypeChecker;
  readonly localDepth: number;
  readonly callDepth: number;
  readonly path: readonly string[];
  readonly active: ReadonlySet<string>;
  readonly frames: readonly CallFrame[];
  readonly escapedFiles?: Set<string>;
}

function combineResults(results: readonly TraceResult[]): TraceResult {
  if (results.length === 0 || results.some((result) => result === "unsafe")) return "unsafe";
  return results.some((result) => result === "exempt") ? "exempt" : "cycle";
}

function traceBinding(
  state: TraceState,
  binding: ts.Identifier,
  path: readonly string[],
  isLocal: boolean,
): TraceResult {
  if (isLocal && state.localDepth >= TRACE_LIMIT) return "unsafe";
  if (!isLocal && state.callDepth >= CALL_TRACE_LIMIT) return "unsafe";
  const key = `var:${binding.getSourceFile().fileName}:${binding.pos}:${path.join(".")}`;
  if (state.active.has(key)) return "cycle";
  const nextActive = new Set(state.active);
  nextActive.add(key);
  const uses = references(state.checker, binding);
  return combineResults(uses.map((use) =>
    traceExempt({
      ...state,
      localDepth: isLocal ? state.localDepth + 1 : 0,
      callDepth: isLocal ? state.callDepth : state.callDepth + 1,
      path,
      active: nextActive,
    }, use)));
}

function traceObjectBindingPattern(
  state: TraceState,
  pattern: ts.ObjectBindingPattern,
  path: readonly string[],
  isLocal: boolean,
): TraceResult {
  const head = path[0];
  const results: TraceResult[] = [];
  const excluded = new Set<string>();
  for (const element of pattern.elements) {
    if (element.dotDotDotToken !== undefined) {
      if (head !== undefined && excluded.has(head)) continue;
      if (!ts.isIdentifier(element.name)) return "unsafe";
      results.push(traceBinding(state, element.name, path, isLocal));
      continue;
    }
    const key = element.propertyName !== undefined
      ? (ts.isComputedPropertyName(element.propertyName) && !ts.isStringLiteralLike(element.propertyName.expression)
        ? undefined
        : propertyName(element.propertyName))
      : ts.isIdentifier(element.name) ? element.name.text : undefined;
    if (key !== undefined) excluded.add(key);
    if (head !== undefined && key !== undefined && key !== head) continue;
    const nextPath = head !== undefined && key === head ? path.slice(1) : [];
    if (ts.isIdentifier(element.name)) {
      if (ID_NAME.test(element.name.text)) {
        results.push("exempt");
      } else {
        results.push(traceBinding(state, element.name, nextPath, isLocal));
      }
    } else if (ts.isObjectBindingPattern(element.name)) {
      results.push(traceObjectBindingPattern(state, element.name, nextPath, isLocal));
    } else {
      return "unsafe";
    }
  }
  if (head !== undefined && results.length === 0) return "exempt";
  return combineResults(results);
}

function traceParameter(
  state: TraceState,
  fn: ts.SignatureDeclaration,
  argIndex: number,
  path: readonly string[],
  call: ts.CallExpression | undefined,
): TraceResult {
  if (state.callDepth >= CALL_TRACE_LIMIT) return "unsafe";
  const param = fn.parameters[argIndex];
  if (param === undefined || param.dotDotDotToken !== undefined) return "unsafe";
  const nextFrames = call !== undefined ? [...state.frames, { fn, call }] : state.frames;
  const nextState: TraceState = { ...state, frames: nextFrames };
  if (ts.isIdentifier(param.name)) {
    return traceBinding(nextState, param.name, path, false);
  }
  if (ts.isObjectBindingPattern(param.name)) {
    return traceObjectBindingPattern(nextState, param.name, path, false);
  }
  return "unsafe";
}

// Identifier conversions and other non-display uses.
function traceExempt(state: TraceState, node: ts.Node): TraceResult {
  state.escapedFiles?.add(node.getSourceFile().fileName);
  const { program, checker, localDepth, callDepth, active, frames } = state;
  const { child, parent, path } = climb(node, state.path);
  const owner = ts.isJsxExpression(parent) ? parent.parent : parent;
  const head = path[0];

  if (ts.isPropertyAccessExpression(parent) && parent.expression === child) {
    const prop = parent.name.text;
    const isMethodCall = ts.isCallExpression(parent.parent) && parent.parent.expression === parent;
    if (head !== undefined) {
      if (isMethodCall) return traceExempt({ ...state, path: [] }, parent.parent);
      if (prop === head) return traceExempt({ ...state, path: path.slice(1) }, parent);
      if (OBJECT_COERCE.test(prop)) return traceExempt({ ...state, path: [] }, parent);
      return "exempt";
    }
    if (prop === "length" && !isMethodCall && isArrayOrTuple(checker, child)) return "exempt";
    if (!isMethodCall) return traceExempt({ ...state, path: [] }, parent);
  }
  if (ts.isElementAccessExpression(parent) && parent.expression === child) {
    if (head !== undefined && ts.isStringLiteralLike(parent.argumentExpression)) {
      const prop = parent.argumentExpression.text;
      if (prop === head) return traceExempt({ ...state, path: path.slice(1) }, parent);
      if (OBJECT_COERCE.test(prop)) return traceExempt({ ...state, path: [] }, parent);
      return "exempt";
    }
    return traceExempt({ ...state, path: [] }, parent);
  }
  if (ts.isJsxAttribute(owner)) {
    const name = propertyName(owner.name);
    if (ID_NAME.test(name) || GEOMETRY_ATTRIBUTE.test(name) || isSvgCoordinate(checker, owner, name)) return "exempt";
    if (callDepth < CALL_TRACE_LIMIT) {
      const component = resolveCallable(checker, owner.parent.parent.tagName);
      if (component !== undefined) return traceParameter(state, component, 0, [name, ...path], undefined);
    }
    return "unsafe";
  }
  if (ts.isTemplateExpression(owner)) return !isUrlMessage(owner, child) ? "exempt" : "unsafe";
  if (ts.isArrayLiteralExpression(owner) || ts.isPropertyAssignment(owner) || ts.isShorthandPropertyAssignment(owner)) {
    return "exempt";
  }
  if (ts.isIfStatement(owner) && owner.expression === child) return "exempt";
  if (ts.isConditionalExpression(owner) && owner.condition === child) return "exempt";
  if (ts.isPrefixUnaryExpression(owner) && owner.operator === ts.SyntaxKind.ExclamationToken) return "exempt";
  if (ts.isBinaryExpression(owner)) {
    if (COMPARISON.has(owner.operatorToken.kind) || owner.operatorToken.kind === ts.SyntaxKind.InKeyword) return "exempt";
    if (owner.operatorToken.kind !== ts.SyntaxKind.EqualsToken || owner.right !== child) return "unsafe";
    const target = owner.left;
    const name = ts.isPropertyAccessExpression(target) ? target.name
      : ts.isElementAccessExpression(target) && ts.isStringLiteralLike(target.argumentExpression) ? target.argumentExpression
      : ts.isIdentifier(target) ? target : undefined;
    if (name !== undefined && ID_NAME.test(name.text)) return "exempt";
    if (localDepth >= TRACE_LIMIT) return "unsafe";
    let receiver: ts.Identifier | undefined;
    let nextPath: readonly string[] = path;
    if (ts.isPropertyAccessExpression(target) && ts.isIdentifier(target.expression)) {
      receiver = target.expression;
      nextPath = [target.name.text, ...path];
    } else if (ts.isElementAccessExpression(target) && ts.isIdentifier(target.expression)) {
      receiver = target.expression;
      nextPath = ts.isStringLiteralLike(target.argumentExpression)
        ? [target.argumentExpression.text, ...path]
        : [];
    }
    if (receiver === undefined) return "unsafe";
    const binding = checker.getSymbolAtLocation(receiver)?.valueDeclaration;
    if (binding === undefined || !ts.isVariableDeclaration(binding) || !ts.isIdentifier(binding.name)) return "unsafe";
    const key = `var:${binding.name.getSourceFile().fileName}:${binding.name.pos}:${nextPath.join(".")}`;
    if (active.has(key)) return "cycle";
    const nextActive = new Set(active);
    nextActive.add(key);
    const reads = references(checker, binding.name).filter((use) => use !== receiver);
    return combineResults(reads.map((use) =>
      traceExempt({ ...state, localDepth: localDepth + 1, path: nextPath, active: nextActive }, use)));
  }
  if (ts.isCallExpression(owner) || ts.isNewExpression(owner)) {
    const callee = owner.expression;
    const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
    const argIndex = owner.arguments?.findIndex((argument) => argument === child) ?? -1;
    if (ts.isCallExpression(owner) && argIndex >= 0) {
      if (LOG_SINK.test(name) || (ts.isPropertyAccessExpression(callee)
        && ts.isIdentifier(callee.expression) && callee.expression.text === "console")) return "exempt";
      if (ts.isPropertyAccessExpression(callee) && RPC_SINK.test(name)) return "exempt";
    }
    if (KEY_BUILDER.test(name) || (ts.isPropertyAccessExpression(callee) && argIndex === 0
      && COLLECTION_KEY_METHOD.test(name) && COLLECTION.test(checker.getTypeAtLocation(callee.expression).getSymbol()?.name ?? ""))) {
      return "exempt";
    }
    if (ts.isCallExpression(owner) && argIndex >= 0 && callDepth < CALL_TRACE_LIMIT) {
      if (argIndex === 0 && ts.isIdentifier(callee)) {
        const stateBinding = resolveStateSetterBinding(checker, callee);
        if (stateBinding !== undefined) return traceBinding(state, stateBinding, path, false);
      }
      const target = resolveCallable(checker, callee);
      if (target !== undefined) return traceParameter(state, target, argIndex, path, owner);
    }
    return "unsafe";
  }
  const fn = returningFunction(child, owner);
  if (fn !== undefined) {
    const binding = functionBinding(fn);
    if (ts.isFunctionExpression(fn) && fn.name !== undefined && KEY_BUILDER.test(fn.name.text)) return "exempt";
    if (binding !== undefined && KEY_BUILDER.test(binding.text)) return "exempt";
    const top = frames[frames.length - 1];
    if (top !== undefined && top.fn === fn) {
      if (callDepth >= CALL_TRACE_LIMIT) return "unsafe";
      return traceExempt({
        ...state,
        localDepth: 0,
        callDepth: callDepth + 1,
        path,
        frames: frames.slice(0, -1),
      }, top.call);
    }
    if (binding === undefined || callDepth >= CALL_TRACE_LIMIT) return "unsafe";
    const key = `fn:${fn.getSourceFile().fileName}:${fn.pos}:${path.join(".")}`;
    if (active.has(key)) return "cycle";
    const nextActive = new Set(active);
    nextActive.add(key);
    const symbol = resolveSymbol(checker, checker.getSymbolAtLocation(binding));
    if (symbol === undefined) return "unsafe";
    const declFile = binding.getSourceFile();
    const exported = isExportedSymbol(checker, declFile, symbol);
    const uses: readonly ts.Node[] = exported
      ? crossFileUses(program, checker, binding, symbol)
      : references(checker, binding);
    const callSites: ts.CallExpression[] = [];
    for (const use of uses) {
      if (isHookDependencyRef(use)) continue;
      if (!ts.isCallExpression(use.parent) || use.parent.expression !== use) return "unsafe";
      callSites.push(use.parent);
    }
    if (callSites.length === 0) return "unsafe";
    const localEscaped = exported ? new Set<string>() : state.escapedFiles;
    const result = combineResults(callSites.map((call) =>
      traceExempt({
        ...state,
        localDepth: 0,
        callDepth: callDepth + 1,
        path,
        active: nextActive,
        frames: [],
        escapedFiles: localEscaped,
      }, call)));
    if (exported && localEscaped !== undefined) {
      for (const fileName of localEscaped) state.escapedFiles?.add(fileName);
      if (result === "exempt") {
        let reachedOtherFile = false;
        for (const fileName of localEscaped) {
          if (fileName !== declFile.fileName) {
            reachedOtherFile = true;
            break;
          }
        }
        if (!reachedOtherFile) return "unsafe";
      }
    }
    return result;
  }
  if (ts.isVariableDeclaration(owner) && owner.initializer === child) {
    if (ts.isIdentifier(owner.name)) {
      if (ID_NAME.test(owner.name.text)) return "exempt";
      return traceBinding(state, owner.name, path, true);
    }
    if (ts.isObjectBindingPattern(owner.name)) {
      if (localDepth >= TRACE_LIMIT) return "unsafe";
      return traceObjectBindingPattern(state, owner.name, path, true);
    }
  }
  return "unsafe";
}

function isExempt(program: ts.Program, checker: ts.TypeChecker, node: ts.Node): boolean {
  return traceExempt({
    program,
    checker,
    localDepth: 0,
    callDepth: 0,
    path: [],
    active: new Set(),
    frames: [],
  }, node) === "exempt";
}

function bareLengthNumbers(program: ts.Program, file: ts.SourceFile): string[] {
  const checker = program.getTypeChecker();
  const hits: string[] = [];
  const visit = (node: ts.Node): void => {
    const value = ts.isJsxExpression(node) || ts.isTemplateSpan(node) ? node.expression : undefined;
    if (value !== undefined && BARE_LENGTH.test(value.getText(file))
      && (!ts.isJsxAttribute(node.parent) || takesNode(checker, value)) && !isExempt(program, checker, value)) {
      const line = file.getLineAndCharacterOfPosition(value.getStart(file)).line + 1;
      hits.push(`${line}: a count inserted as is`);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return hits;
}

function typedNumbers(program: ts.Program, file: ts.SourceFile): string[] {
  const checker = program.getTypeChecker();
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
      && !isExempt(program, checker, node.expression)) {
      hit(node.expression, "a number given to a prop that shows it");
    } else if (ts.isTemplateSpan(node) && convertsNumber(node.expression) && !isExempt(program, checker, node)) {
      hit(node.expression, "a number put into text");
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken && !isNumber(checker, node)
      && (canShowNumber(checker, node.left) || canShowNumber(checker, node.right)) && !isExempt(program, checker, node)) {
      hit(node, "a number joined into text");
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "String"
      && node.arguments.length === 1 && convertsNumber(node.arguments[0]!) && !isExempt(program, checker, node)) {
      hit(node, "String() of a number");
    } else if (receiver !== undefined && NUMBER_TO_TEXT.test(method) && !usesRadixEncoding(method, call!.arguments?.[0])
      && (canShowNumber(checker, receiver) || (method === "toString" && joinsNumbers(checker, receiver))) && !isExempt(program, checker, node)) {
      hit(node, `${method}() of a number`);
    } else if (receiver !== undefined && method === "join" && joinsNumbers(checker, receiver) && !isExempt(program, checker, node)) {
      hit(node, "join() of numbers");
    } else if (((receiver !== undefined && ((LOCALE_TEXT.test(method) && (canShowNumber(checker, receiver) || isDate(checker, receiver))
        && lacksDisplayLocale(call!.arguments?.[0])) || (DATE_TEXT.test(method) && isDate(checker, receiver))))
      || (intl && lacksDisplayLocale(call!.arguments?.[0]) && !isMachineIntl(checker, node))) && !isExempt(program, checker, node)) {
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
  // #1850: JsonRecord returns and property reads are followed to their actual use.
  "function uncalledRecord(): JsonRecord { return { value: String(props.done) }; }",
  "function shownRecord(): JsonRecord { return { value: String(props.done) }; } <Text>{shownRecord().value as string}</Text>;",
  'function bracketRecord(): JsonRecord { return { value: String(props.done) }; } const br = bracketRecord(); share(br["value"] as string);',
  "const dotRec: JsonRecord = {}; dotRec.note = String(props.done); <Text>{dotRec.note as string}</Text>;",
  'const idxRec: JsonRecord = {}; idxRec["note"] = String(props.done); share(idxRec["note"] as string);',
  "const dynRec: JsonRecord = {}; dynRec.note = String(props.done); <Text>{dynRec[props.label] as string}</Text>;",
  "function destructuredRecord(): JsonRecord { return { note: String(props.done) }; } const { note } = destructuredRecord(); <Text>{note as string}</Text>;",
  "share(JSON.stringify({ count: String(props.done) }));",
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
  'function eventValue() { return String(props.done); } function event(): JsonRecord | null { const value = eventValue(); if (!value) return null; const meta: JsonRecord = {}; if (value && !("at" in meta)) meta.at = value; return { value, meta }; } console.info(event());',
  'declare function logDebugFailure(label: string, message: string, namespace: string): void; logDebugFailure("x", `${props.left ?? "?"}`, "ns");',
  "console.info(`${props.done} stops`);",
  "declare function addBreadcrumb(message: string): void; addBreadcrumb(`${props.done} stops`);",
  'const hourClock = props.done > 0 ? null : new Intl.DateTimeFormat("en", { hour: "numeric" }); const hourPart = hourClock?.formatToParts(0).find((p) => p.type === "hour"); const localHour = hourPart ? Number(hourPart.value) : null;',
  // #1850: JsonRecord property writes and reads used only in machine sinks.
  "const logRec: JsonRecord = {}; logRec.note = String(props.done); console.info(logRec.note);",
  'const logIdxRec: JsonRecord = {}; logIdxRec["note"] = String(props.done); console.info(logIdxRec["note"]);',
  "const partialRec: JsonRecord = { ok: props.label }; partialRec.note = String(props.done); console.info(partialRec.note); <Text>{partialRec.ok as string}</Text>;",
  'declare const rpcClient: { rpc(name: string, args: JsonRecord): void }; declare const outbox: { enqueue(entry: JsonRecord): void }; function rpcPayload(): JsonRecord { return { os: String(props.done) }; } rpcClient.rpc("log", rpcPayload()); outbox.enqueue({ rpc: "log", args: rpcPayload() });',
  'fetch("/api", { body: JSON.stringify({ n: String(props.done) }) });',
];
const CROSS_FILE_HEADER = "type JsonRecord = Record<string, unknown>;\n";
const CROSS_FILE_SAFE = [
  "export function safeEventType(value: number): string { return String(value); }",
  'export function safeEventRecord(value: number): JsonRecord { const rec: JsonRecord = {}; rec["tag"] = String(value); return { tag: rec["tag"], label: "ok" }; }',
  "export function safeCycleA(n: number): string { return n > 0 ? safeCycleB(n - 1) : String(n); }",
  "export function safeCycleB(n: number): string { return safeCycleA(n); }",
  "export function safePayloadBuilder(input: { readonly osVersion: string }): JsonRecord { return Object.freeze({ os_version: input.osVersion }); }",
];
const CROSS_FILE_LEAKING = [
  "export function leakedDirectReturn(value: number): string { return String(value); }",
  "export function leakedNamespaceReturn(value: number): string { return String(value); }",
  "export function leakedJsonRecordDot(value: number): JsonRecord { return { detail: String(value) }; }",
  'export function leakedJsonRecordBracket(value: number): JsonRecord { const rec: JsonRecord = {}; rec["detail"] = String(value); return rec; }',
  "export function uncalledExport(value: number): string { return String(value); }",
  "export function sameFileOnlyExport(value: number): string { return String(value); }",
  "export function leakedCycleA(n: number): string { return n > 0 ? leakedCycleB(n - 1) : String(n); }",
  "export function deadCycle(n: number): string { return n > 0 ? deadCycle(n - 1) : String(n); }",
  'export function leakedPropReturn(value: number): { readonly shown: string; readonly hidden: string } { return { shown: String(value), hidden: "ok" }; }',
];
const CROSS_FILE_EXTRA = [
  "export function leakedCycleB(n: number): string { return leakedCycleA(n); }",
  "export function unusedSameFileCaller(value: number): boolean { if (sameFileOnlyExport(value)) return true; return false; }",
];
const CROSS_FILE_CONSUMERS = [
  'import * as React from "react";',
  "declare const Text: any;",
  "declare function share(text: string): void;",
  "declare const rpcClient: { rpc(name: string, args: Record<string, unknown>): void };",
  "declare const outbox: { enqueue(entry: Record<string, unknown>): void };",
  "import {",
  "  safeEventType,",
  "  safeEventRecord,",
  "  safeCycleA,",
  "  safePayloadBuilder,",
  "  leakedDirectReturn as readLeakedDirect,",
  "  leakedJsonRecordDot,",
  "  leakedJsonRecordBracket,",
  "  leakedCycleA,",
  "  leakedCycleB,",
  "  leakedPropReturn,",
  '} from "./cross-file-helpers";',
  'import * as helpers from "./cross-file-helpers";',
  "function ConsumerChild(props: { readonly event?: { readonly eventType: string } | null; readonly data?: { readonly shown: string; readonly hidden: string } | null }) {",
  "  const ev = props.event ?? null;",
  '  return <Text>{ev === null ? "" : props.data?.shown}</Text>;',
  "}",
  "export function ConsumerScreen(props: { readonly done: number }) {",
  "  const [eventState, setEventState] = React.useState<{ readonly eventType: string } | null>(null);",
  "  const [dataState, setDataState] = React.useState<{ readonly shown: string; readonly hidden: string } | null>(null);",
  "  const eventType = safeEventType(props.done);",
  "  console.info(eventType);",
  '  rpcClient.rpc("ui_log_events_v1", { eventType });',
  '  outbox.enqueue({ rpc: "ui_log_events_v1", args: { eventType } });',
  "  setEventState({ eventType });",
  "  const rec = safeEventRecord(props.done);",
  '  console.info(rec["tag"]);',
  "  const safeLabel = <Text>{rec.label as string}</Text>;",
  "  console.info(safeCycleA(props.done));",
  '  rpcClient.rpc("register_device", { p_device: safePayloadBuilder({ osVersion: String(props.done) }) });',
  "  const direct = <Text>{readLeakedDirect(props.done)}</Text>;",
  "  share(helpers.leakedNamespaceReturn(props.done));",
  "  const dot = leakedJsonRecordDot(props.done);",
  "  const dotNode = <Text>{dot.detail as string}</Text>;",
  "  const bracket = leakedJsonRecordBracket(props.done);",
  '  share(bracket["detail"] as string);',
  "  console.info(leakedCycleA(props.done));",
  "  const cycleNode = <Text>{leakedCycleB(props.done)}</Text>;",
  "  setDataState(leakedPropReturn(props.done));",
  "  return <ConsumerChild event={eventState} data={dataState} />;",
  "}",
].join("\n");
const FIXTURES: Readonly<Record<string, string>> = {
  [`${FIXTURE_DIR}/failing.tsx`]: FIXTURE_HEADER + FAILING.join("\n"),
  [`${FIXTURE_DIR}/passing.tsx`]: FIXTURE_HEADER + PASSING.join("\n"),
  [`${FIXTURE_DIR}/cross-file-helpers.ts`]: CROSS_FILE_HEADER + [...CROSS_FILE_SAFE, ...CROSS_FILE_LEAKING, ...CROSS_FILE_EXTRA].join("\n"),
  [`${FIXTURE_DIR}/cross-file-consumers.tsx`]: CROSS_FILE_CONSUMERS,
};

let program: ts.Program;
let fixtures: ts.Program | undefined;
let buildMs = 0;

function fixtureProgram(): ts.Program {
  if (fixtures !== undefined) return fixtures;
  // The fixtures reuse the program's parsed files, so `react` types come from the same install.
  const host = ts.createCompilerHost(config.options, true);
  const norm = (name: string) => name.replace(/\\/g, "/").replace(/\/+$/, "");
  const read = host.getSourceFile.bind(host);
  const exists = host.fileExists.bind(host);
  const readFile = host.readFile.bind(host);
  const dirExists = host.directoryExists?.bind(host);
  const realPath = host.realpath?.bind(host);
  host.fileExists = (name) => norm(name) in FIXTURES || exists(name);
  host.readFile = (name) => FIXTURES[norm(name)] ?? readFile(name);
  host.directoryExists = (dir) => norm(dir) === FIXTURE_DIR || (dirExists?.(dir) ?? false);
  host.realpath = (name) => norm(name) === FIXTURE_DIR || norm(name) in FIXTURES ? norm(name) : (realPath?.(name) ?? name);
  host.getSourceFile = (name, language, ...rest) => {
    const key = norm(name);
    const source = FIXTURES[key];
    return source !== undefined
      ? ts.createSourceFile(key, source, language, true, key.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.TSX)
      : program.getSourceFile(name) ?? read(name, language, ...rest);
  };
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
    expect(bareLengthNumbers(fixtureProgram(), file).map((hit) => hit.split(":")[0])).toEqual(["1", "2"]);
  });

  test("the typed scan fails each bare number and passes formatted ones", () => {
    const fixture = fixtureProgram();
    const scan = (name: string) => {
      const file = fixture.getSourceFile(`${FIXTURE_DIR}/${name}`)!;
      return [...bareLengthNumbers(fixture, file), ...typedNumbers(fixture, file)];
    };
    const first = FIXTURE_HEADER.split("\n").length;
    const expected = FAILING.flatMap((fixture, i) => {
      const line = first + i;
      return fixture === TWO_NUMBER_LABEL ? [line, line] : [line];
    });
    expect(scan("failing.tsx").map((hit) => Number(hit.split(":")[0])).sort((a, b) => a - b)).toEqual(expected);
    expect(scan("passing.tsx")).toEqual([]);
  });

  test("follows exported returns and JsonRecord property reads across files (#1850)", () => {
    const fixture = fixtureProgram();
    const consumers = fixture.getSourceFile(`${FIXTURE_DIR}/cross-file-consumers.tsx`)!;
    const helpersImport = consumers.statements.find(
      (stmt): stmt is ts.ImportDeclaration => ts.isImportDeclaration(stmt)
        && ts.isStringLiteral(stmt.moduleSpecifier) && stmt.moduleSpecifier.text === "./cross-file-helpers",
    );
    expect(fixture.getTypeChecker().getSymbolAtLocation(helpersImport!.moduleSpecifier)?.valueDeclaration).toBe(
      fixture.getSourceFile(`${FIXTURE_DIR}/cross-file-helpers.ts`),
    );
    const scan = (name: string) => {
      const file = fixture.getSourceFile(`${FIXTURE_DIR}/${name}`)!;
      return [...bareLengthNumbers(fixture, file), ...typedNumbers(fixture, file)];
    };
    const firstLeaking = CROSS_FILE_HEADER.split("\n").length + CROSS_FILE_SAFE.length;
    const expected = CROSS_FILE_LEAKING.map((_, i) => firstLeaking + i);
    expect(scan("cross-file-helpers.ts").map((hit) => Number(hit.split(":")[0])).sort((a, b) => a - b)).toEqual(expected);
    expect(scan("cross-file-consumers.tsx")).toEqual([]);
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
    const hits = [...bareLengthNumbers(program, file), ...typedNumbers(program, file)];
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
