import { ok } from "node:assert/strict";
import { resolve } from "node:path";
import * as ts from "typescript";
import {
  APP,
  BUILD_BUDGET_MS,
  BUILD_LIMIT_MS,
  CROSS_FILE_HEADER,
  CROSS_FILE_LEAKING,
  CROSS_FILE_SAFE,
  FAILING,
  FIXTURE_DIR,
  FIXTURE_HEADER,
  MUST_RESOLVE,
  TWO_NUMBER_LABEL,
  assertFieldOpsFileHasNoRawNumber,
  bareLengthNumbers,
  buildFieldOpsProgram,
  config,
  createFixtureProgram,
  files,
  nonV2Files,
  readsDisplayLocale,
  typedNumbers,
} from "./mobile-v2-screen-number-guard";

let program: ts.Program;
let fixtures: ts.Program | undefined;
let buildMs = 0;

function fixtureProgram(): ts.Program {
  if (fixtures !== undefined) return fixtures;
  fixtures = createFixtureProgram(program);
  return fixtures;
}

const BUILD_TEST = "builds the FieldOps program";
test(BUILD_TEST, () => {
  const built = buildFieldOpsProgram();
  buildMs = built.buildMs;
  console.log(`FieldOps program built in ${buildMs} ms`);
  program = built.program;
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

  test.each(nonV2Files)("%s shows no raw number", (name) => {
    assertFieldOpsFileHasNoRawNumber(program, name);
  });
});
