import { findNonIncreasingScopeEdges } from "../../e2e/utils/scope-discovery";

const edge = {
  parentScopeType: "test_parent",
  parentRank: 10,
  childScopeType: "test_child",
  childRank: 20,
};

test("accepts equal-ranked siblings above a shared parent", () => {
  const sibling = { ...edge, childScopeType: "test_sibling" };
  expect(findNonIncreasingScopeEdges([edge, sibling])).toEqual([]);
});

test.each([10, 9, null])("flags an enabled edge with child rank %s", (childRank) => {
  const invalidEdge = { ...edge, childRank };
  expect(findNonIncreasingScopeEdges([invalidEdge])).toEqual([invalidEdge]);
});

test("flags an enabled edge without a ranked parent", () => {
  const invalidEdge = { ...edge, parentRank: null };
  expect(findNonIncreasingScopeEdges([invalidEdge])).toEqual([invalidEdge]);
});
