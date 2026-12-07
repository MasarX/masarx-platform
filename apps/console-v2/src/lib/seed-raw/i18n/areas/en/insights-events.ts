// Insights domain events and UI events: Console V2 copy in English and Arabic (issue #302).

const messages = {
  insightsEvents: {
    common: {
      activityDetails: 'Activity details',
      activityReference: 'Activity reference',
      recorded: 'Recorded',
      timeRange: 'Time range',
      windowChip: 'window · {range}',
      rangeValues: {
        '5m': '5m',
        '1h': '1h',
        '24h': '24h',
        '7d': '7d',
        all: 'all',
      },
      columns: {
        when: 'When',
        event: 'Event',
      },
    },
    domain: {
      streamPill: 'Domain event stream',
      deniedHint: 'You do not have permission to view domain events ({capability}).',
      loadError: 'Could not load domain events.',
      loading: 'Loading domain events…',
      columns: {
        resourceType: 'Resource type',
        resource: 'Resource',
        workflowRun: 'Workflow run',
      },
      actions: {
        openActivityHistory: 'Open activity history',
        viewWorkflowRun: 'View workflow run',
      },
      drawer: {
        event: 'Event: {value}',
        resource: 'Resource: {value}',
        workflow: 'Workflow: {value}',
        activityReference: 'Activity reference: {value}',
        createdAt: 'Created at: {value}',
      },
    },
    ui: {
      streamPill: 'UI event stream',
      drawerTitle: 'UI event · {id}',
      deniedHint: 'You do not have permission to view UI events ({capability}).',
      loadError: 'Could not load UI events.',
      loading: 'Loading UI events…',
      actionsCount: {
        zero: '{count} actions',
        one: '1 action',
        two: '2 actions',
        few: '{count} actions',
        many: '{count} actions',
        other: '{count} actions',
      },
      resolvedCount: {
        zero: '{count} resolved',
        one: '1 resolved',
        two: '2 resolved',
        few: '{count} resolved',
        many: '{count} resolved',
        other: '{count} resolved',
      },
      actionEventsCount: {
        zero: '{count} action events',
        one: '1 action event',
        two: '2 action events',
        few: '{count} action events',
        many: '{count} action events',
        other: '{count} action events',
      },
      directoryPillTitle:
        '{actions}, {resolved} with setting resolution, {scoped} with explicit scope.',
      columns: {
        app: 'App',
        path: 'Path',
        command: 'Command',
        user: 'User',
      },
      drawer: {
        activityReference: 'Activity reference: {value}',
        activity: 'Activity: {value}',
        area: 'Area: {value}',
        recorded: 'Recorded: {value}',
      },
    },
  },
};

export default messages;
