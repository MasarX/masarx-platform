// _recent-activity.ts: the newest activity references the existing logs return,
// so the activity history page has something to open.
import { useMemo } from 'react';
import { useDecisionLog, useResourceList } from '@/lib/queries';
import { isFailedEvent } from './_event-status';

export interface RecentActivity {
  reference: string;
  /** The recorded code that names the activity: the failed step, or else the newest one. */
  code: string;
  at: string;
  failed: boolean;
  steps: number;
}

export interface ActivityStep {
  reference: unknown;
  code: unknown;
  at: unknown;
  failed: boolean;
}

interface DomainEventRow extends Record<string, unknown> {
  event_type?: string;
  correlation_id?: string | null;
  created_at?: string;
}

/** One entry for each reference, newest first. */
export function groupByReference(steps: ActivityStep[]): RecentActivity[] {
  const groups = new Map<string, RecentActivity>();
  const time = (value: string) => new Date(value).getTime();
  const newestFirst = steps
    .filter((step) => step.reference && step.at && !Number.isNaN(time(String(step.at))))
    .sort((a, b) => time(String(b.at)) - time(String(a.at)));
  for (const step of newestFirst) {
    const reference = String(step.reference);
    const group = groups.get(reference);
    if (!group) {
      groups.set(reference, {
        reference,
        code: String(step.code ?? ''),
        at: String(step.at),
        failed: step.failed,
        steps: 1,
      });
      continue;
    }
    group.steps += 1;
    if (step.failed && !group.failed) {
      group.failed = true;
      group.code = String(step.code ?? '');
    }
  }
  return [...groups.values()];
}

/**
 * Reads the domain events and the decision log. The server checks each one on
 * its own, so one refused read still leaves the other's rows.
 */
export function useRecentActivity(enabled: boolean) {
  const events = useResourceList<DomainEventRow>('domain_events', undefined, { enabled });
  const decisions = useDecisionLog(undefined, { enabled });

  const items = useMemo(() => {
    const fromEvents = (events.data?.rows ?? []).map((row) => ({
      reference: row.correlation_id,
      code: row.event_type,
      at: row.created_at,
      failed: isFailedEvent(row),
    }));
    const fromDecisions = (decisions.data ?? []).map((row) => ({
      reference: row.correlation_id,
      code: row.decision_category,
      at: row.timestamp,
      failed: isFailedEvent({ status: row.outcome }),
    }));
    return groupByReference([...fromEvents, ...fromDecisions]);
  }, [events.data, decisions.data]);

  return {
    items,
    isLoading: items.length === 0 && (events.isLoading || decisions.isLoading),
    isError: events.isError && decisions.isError,
    isPartial: events.isError !== decisions.isError,
    refetch: () => {
      void events.refetch();
      void decisions.refetch();
    },
  };
}
