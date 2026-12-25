import { readCondition, ruleComplete, writeCondition, type Condition } from "./conditions";
import { text, type Rec } from "./data";

export type StepForm = {
  on: boolean;
  /** Settings of the action itself. `settingsCode` is set while they are edited as code. */
  settings: Rec;
  settingsCode: string | null;
  when: string;
  condition: Condition;
  /** Set when the condition says more than the rules can, or while it is edited as code. */
  conditionCode: string | null;
  next: string;
  wait: string;
  priority: string;
  person: boolean;
  operation: string;
  handler: string;
};

export type StepProblem = "wait" | "priority" | "condition" | "conditionCode" | "settingsCode" | "operation";

const whole = (value: unknown) => (value === null || value === undefined ? "" : String(value));
const object = (value: unknown): Rec => (value && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : {});
export const asCode = (value: unknown) => JSON.stringify(value ?? {}, null, 2);

/** Same content whatever the order of the keys. */
const stable = (value: unknown): string =>
  JSON.stringify(value, (_, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1))) : item
  );

export function parseObject(code: string): Rec | null {
  try {
    const value = JSON.parse(code.trim() || "{}") as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : null;
  } catch {
    return null;
  }
}

export function readStep(step: Rec): StepForm {
  const condition = readCondition(step.condition_jsonlogic);
  return {
    on: step.enabled === true,
    settings: object(step.metadata),
    settingsCode: null,
    when: text(step.transition_condition),
    condition: condition ?? { match: "all", rules: [] },
    conditionCode: condition ? null : asCode(step.condition_jsonlogic),
    next: text(step.next_operation_name),
    wait: whole(step.next_operation_delay_seconds),
    priority: whole(step.next_operation_priority),
    person: step.manual_action_required === true,
    operation: text(step.operation_name),
    handler: text(step.handler_key),
  };
}

const conditionOf = (form: StepForm): Rec | null => {
  if (form.conditionCode === null) return writeCondition(form.condition);
  const parsed = parseObject(form.conditionCode);
  return parsed && Object.keys(parsed).length ? parsed : null;
};
/** A field that was emptied is a setting that is not wanted any more. */
export const settingsOf = (form: StepForm, before: Rec): Rec =>
  form.settingsCode === null
    ? Object.fromEntries(Object.entries(form.settings).filter(([key, value]) => value !== "" || before[key] === ""))
    : parseObject(form.settingsCode) ?? {};

export function stepProblems(form: StepForm): StepProblem[] {
  const list: StepProblem[] = [];
  if (form.wait.trim() && !/^\d{1,9}$/.test(form.wait.trim())) list.push("wait");
  if (form.priority.trim() && !/^-?\d{1,9}$/.test(form.priority.trim())) list.push("priority");
  if (form.conditionCode === null ? !form.condition.rules.every(ruleComplete) : !parseObject(form.conditionCode)) list.push(form.conditionCode === null ? "condition" : "conditionCode");
  if (form.settingsCode !== null && !parseObject(form.settingsCode)) list.push("settingsCode");
  if (!form.operation.trim() || !form.handler.trim()) list.push("operation");
  return list;
}

/** Only what changed is sent, so a change made elsewhere at the same time is not undone. Null while something has to be fixed. */
export function stepPatch(step: Rec, form: StepForm): Rec | null {
  if (stepProblems(form).length) return null;
  const before = readStep(step);
  const patch: Rec = {};
  if (form.on !== before.on) patch.enabled = form.on;
  if (form.when !== before.when) patch.transition_condition = form.when;
  if (form.next !== before.next) patch.next_operation_name = form.next || null;
  if (form.wait.trim() !== before.wait) patch.next_operation_delay_seconds = form.wait.trim() ? Number(form.wait) : null;
  if (form.priority.trim() !== before.priority) patch.next_operation_priority = form.priority.trim() ? Number(form.priority) : null;
  if (form.person !== before.person) patch.manual_action_required = form.person;
  if (form.operation.trim() !== before.operation) patch.operation_name = form.operation.trim();
  if (form.handler.trim() !== before.handler) patch.handler_key = form.handler.trim();
  const condition = conditionOf(form);
  if (stable(condition) !== stable(conditionOf(before))) patch.condition_jsonlogic = condition;
  const settings = settingsOf(form, before.settings);
  if (stable(settings) !== stable(before.settings)) patch.metadata = settings;
  return patch;
}

/** Rules other than "one after the other". */
export const hasRules = (step: Rec) => {
  const form = readStep(step);
  return form.person || Boolean(form.next || form.wait || form.priority) || form.conditionCode !== null || form.condition.rules.length > 0 || form.when === "failure" || form.when === "custom";
};

