// Insights audit, reporting, and shared controls: Console V2 copy in English and Arabic (issue #302).

const messages = {
  insightsCommon: {
    timeRange: 'Time range',
    scope: 'Scope',
    range: {
      '5m': '5m',
      '1h': '1h',
      '24h': '24h',
      '7d': '7d',
      all: 'All',
    },
    curl: {
      copied: 'Copied curl',
      clipboardBlocked: 'Clipboard blocked',
      commandLabel: 'curl command',
      copyAria: 'Copy curl',
      copy: 'Copy',
    },
  },
  insightsAudit: {
    columns: {
      when: 'When',
      schema: 'Schema',
      table: 'Table',
      op: 'Op',
      pk: 'PK',
      actor: 'Actor',
      activityReference: 'Activity reference',
    },
    pills: {
      source: 'Audit activity · governed access',
      window: 'window · {range}',
    },
    drawer: {
      title: 'Audit activity',
      heading: 'Change summary',
      recordType: 'Record type: {table}',
      change: 'Change: {op}',
      changedBy: 'Changed by: {status}',
      activityReference: 'Activity reference: {status}',
      changedAt: 'Changed at: {at}',
      recorded: 'Recorded',
      updated: 'Updated',
    },
    op: {
      INSERT: 'INSERT',
      UPDATE: 'UPDATE',
      DELETE: 'DELETE',
      TRUNCATE: 'TRUNCATE',
    },
    states: {
      deniedNoPermission: 'You do not have permission to view the audit log.',
      deniedNeedAccess: 'You need audit activity access to view this page.',
      errorHint: 'Could not load audit activity.',
      loadingHint: 'Loading audit log…',
    },
  },
  insightsReporting: {
    areaFilter: 'Area',
    target: {
      atLeast: 'Target: {value} or more',
      atMost: 'Target: {value} or less',
      onTarget: 'On target',
      watch: 'Watch',
      offTarget: 'Off target',
    },
    pills: {
      sourceLabel: 'Daily KPI rollups',
      sourceTitle: 'All cards backed by the canonical KPI definitions and daily rollups projection',
      groupSourceTitle: 'Backed by the canonical KPI definitions and daily rollups projection',
      freshness: 'fresh {fresh}/{total}',
      freshnessWithStale: 'fresh {fresh}/{total} · {stale}',
      freshnessTitle: 'KPI rollup directory: {fresh} fresh (<24h), {withRollup} with rollups, {active}',
      activeDefinitionCount: {
        zero: '{count} active definitions',
        one: '1 active definition',
        two: '2 active definitions',
        few: '{count} active definitions',
        many: '{count} active definitions',
        other: '{count} active definitions',
      },
      staleCount: {
        zero: '0 stale',
        one: '1 stale',
        two: '2 stale',
        few: '{count} stale',
        many: '{count} stale',
        other: '{count} stale',
      },
    },
    groups: {
      operations: 'Operations',
      marketplace: 'Marketplace',
      integrations: 'Integrations',
      workflows: 'Workflows',
    },
    format: {
      percent: '{value}%',
      duration_minutes: '{value}m',
      duration_seconds: '{value}s',
    },
    states: {
      deniedHint: 'You do not have permission to view reporting projections.',
      errorHint: 'Could not load dashboard projections.',
      loadingHint: 'Loading projections…',
    },
  },
};

export default messages;
