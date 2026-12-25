import type { Rec } from "./data";

export const OPERATORS = ["is", "isNot", "more", "less", "oneOf", "filled", "empty"] as const;
export type Operator = (typeof OPERATORS)[number];
export type Rule = { field: string; operator: Operator; value: string; /** What was stored, so an unchanged value keeps its type. */ raw?: unknown };
export type Condition = { match: "all" | "any"; rules: Rule[] };

export const needsValue = (operator: Operator) => operator !== "filled" && operator !== "empty";
export const emptyRule = (): Rule => ({ field: "", operator: "is", value: "" });

const COMPARE: Record<string, Operator> = { "==": "is", "===": "is", "!=": "isNot", "!==": "isNot", ">": "more", "<": "less", in: "oneOf" };
const STORE: Partial<Record<Operator, string>> = { is: "==", isNot: "!=", more: ">", less: "<" };
const record = (value: unknown): Rec | null => (value && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : null);
const plain = (value: unknown) => ["string", "number", "boolean"].includes(typeof value);
const variable = (value: unknown) => {
  const inner = record(value);
  return inner && Object.keys(inner).length === 1 && typeof inner.var === "string" && inner.var ? inner.var : null;
};

function readRule(value: unknown): Rule | null {
  const entries = Object.entries(record(value) ?? {});
  if (entries.length !== 1) return null;
  const [key, input] = entries[0]!;
  const args = Array.isArray(input) ? input : [input];
  const field = variable(args[0]);
  if (!field) return null;
  if ((key === "!!" || key === "!") && args.length === 1) return { field, operator: key === "!!" ? "filled" : "empty", value: "" };
  const operator = COMPARE[key];
  if (!operator || args.length !== 2) return null;
  const raw = args[1];
  if (operator === "oneOf") {
    return Array.isArray(raw) && raw.length && raw.every((item) => plain(item) && !String(item).includes(",")) ? { field, operator, value: raw.join(", "), raw } : null;
  }
  return plain(raw) ? { field, operator, value: String(raw), raw } : null;
}

/** A stored condition as rules a person can read, or null when it says more than the rules can. */
export function readCondition(value: unknown): Condition | null {
  const stored = record(value);
  if (!stored || !Object.keys(stored).length) return { match: "all", rules: [] };
  const list = Array.isArray(stored.and) ? stored.and : Array.isArray(stored.or) ? stored.or : null;
  const rules = (list && Object.keys(stored).length === 1 ? list : [stored]).map(readRule);
  return rules.length && rules.every((rule): rule is Rule => rule !== null) ? { match: stored.or ? "any" : "all", rules } : null;
}

function typed(value: string): unknown {
  const word = value.trim();
  if (word === "true" || word === "false") return word === "true";
  return /^-?(0|[1-9]\d{0,14})(\.\d+)?$/.test(word) ? Number(word) : word;
}

export const ruleComplete = (rule: Rule) => Boolean(rule.field.trim() && (!needsValue(rule.operator) || rule.value.trim()));

export function writeCondition({ match, rules }: Condition): Rec | null {
  const written = rules.map((rule): Rec => {
    const field = { var: rule.field.trim() };
    if (rule.operator === "filled") return { "!!": [field] };
    if (rule.operator === "empty") return { "!": [field] };
    if (rule.operator === "oneOf") {
      const same = Array.isArray(rule.raw) && rule.raw.join(", ") === rule.value;
      return { in: [field, same ? rule.raw : rule.value.split(/[,،]/).map((item) => item.trim()).filter(Boolean).map(typed)] };
    }
    const same = rule.raw !== undefined && !Array.isArray(rule.raw) && String(rule.raw) === rule.value;
    return { [STORE[rule.operator]!]: [field, same ? rule.raw : typed(rule.value)] };
  });
  return written.length === 0 ? null : written.length === 1 ? written[0]! : { [match === "any" ? "or" : "and"]: written };
}
