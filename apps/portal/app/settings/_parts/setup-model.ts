import type { UiOnboardingReadiness } from "@masarx/api";

type Part = Record<string, unknown> | null | undefined;
export type SetupItem = {
  key: "connections" | "settings" | "workflows" | "labels";
  done: number;
  total: number;
  /** What is still open, as message keys with a count. Never names what only operators may see. */
  notes: { key: string; count: number }[];
};
export type Setup = {
  items: SetupItem[];
  ready: boolean;
  percent: number;
  open: number;
  blockers: number;
  checkedAt: string | null;
};

const count = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;

function item(
  key: SetupItem["key"],
  done: number,
  total: number,
  notes: SetupItem["notes"],
): SetupItem {
  return {
    key,
    done: Math.min(done, total),
    total,
    notes: notes.filter((note) => note.count > 0),
  };
}

/** The readiness read as a checklist: what is ready, and what is left. */
export function readSetup(readiness: UiOnboardingReadiness): Setup {
  const settings = readiness.settings_defaults as Part;
  const workflows = readiness.workflow_bindings as Part;
  const plugins = readiness.integration_plugins as Part;
  const labels = readiness.label_design as Part;
  const items = [
    item(
      "connections",
      count(plugins?.healthy_count),
      count(plugins?.required_count),
      [
        {
          key: "waitingForKey",
          count: count(plugins?.pending_credentials_count),
        },
        { key: "connectionsBlocked", count: count(plugins?.blocking_count) },
      ],
    ),
    item(
      "settings",
      count(settings?.present_count),
      count(settings?.required_count),
      [
        {
          key: "settingsMissing",
          count: Math.max(
            0,
            count(settings?.required_count) - count(settings?.present_count),
          ),
        },
      ],
    ),
    item(
      "workflows",
      count(workflows?.present_count),
      count(workflows?.required_count),
      [
        {
          key: "workflowsMissing",
          count: Math.max(
            0,
            count(workflows?.required_count) - count(workflows?.present_count),
          ),
        },
      ],
    ),
    ...(labels
      ? [
          item(
            "labels",
            count(labels.present_count ?? labels.healthy_count),
            count(labels.required_count ?? labels.present_count),
            [
              {
                key: "labelsMissing",
                count: Math.max(
                  0,
                  count(labels.required_count) -
                    count(labels.present_count ?? labels.healthy_count),
                ),
              },
              {
                key: "rendererMissing",
                count: labels.renderer_provider_status === "missing" ? 1 : 0,
              },
              {
                key: "printerMissing",
                count:
                  labels.printer_certification_status === "missing" ? 1 : 0,
              },
            ],
          ),
        ]
      : []),
  ];
  const notes = items.reduce((sum, entry) => sum + entry.notes.length, 0);
  const total = items.reduce((sum, entry) => sum + entry.total, 0) + notes;
  const done = items.reduce((sum, entry) => sum + entry.done, 0);
  const ready = readiness.healthy === true;
  const blockers = Array.isArray(readiness.blocking_findings)
    ? readiness.blocking_findings.length
    : 0;
  return {
    items,
    ready,
    // Never 100 % while something is open, and never less than 100 % when the server says all is ready.
    percent: ready
      ? 100
      : Math.min(99, total > 0 ? Math.round((done / total) * 100) : 0),
    open: items.filter((entry) => entry.notes.length > 0).length,
    blockers,
    checkedAt:
      typeof readiness.generated_at === "string"
        ? readiness.generated_at
        : null,
  };
}
