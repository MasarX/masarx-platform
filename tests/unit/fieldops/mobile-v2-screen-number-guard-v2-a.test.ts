import type * as ts from "typescript";
import {
  assertFieldOpsFileHasNoRawNumber,
  buildFieldOpsProgram,
  v2FilesPartA,
} from "./mobile-v2-screen-number-guard";

let program: ts.Program;

describe("FieldOps shows numbers through the numeral policy (#1761)", () => {
  beforeAll(() => {
    program = buildFieldOpsProgram().program;
  });

  test.each(v2FilesPartA)("%s shows no raw number", (name) => {
    assertFieldOpsFileHasNoRawNumber(program, name);
  });
});
