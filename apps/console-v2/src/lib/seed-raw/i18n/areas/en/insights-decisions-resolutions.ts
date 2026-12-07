// Insights decision log and settings resolution log: Console V2 copy in English and Arabic (issue #302).

const messages = {
  insightsDecisions: {
    columns: {
      when: 'When',
      category: 'Category',
      resource: 'Resource',
      id: 'ID',
      scope: 'Scope',
      resolution: 'Resolution',
    },
    actions: {
      openTrail: 'Open trail',
      openActivityHistory: 'Open activity history',
      openScopeLadder: 'Open scope ladder',
    },
    drawer: {
      title: 'Decision · {id}',
      decisionSummary: 'Decision summary',
      decision: 'Decision: {value}',
      outcome: 'Outcome: {value}',
      reason: 'Reason: {value}',
      relatedActivity: 'Related activity',
      policyDecision: 'Policy decision: {value}',
      resolvedFrom: 'Resolved from: {value}',
      activityReference: 'Activity reference: {value}',
      scopeCategory: 'Scope category: {value}',
      policySource: 'Policy source: {value}',
      policyVersion: 'Policy version: {value}',
      age: 'Age: {value}',
      recorded: 'Recorded',
    },
    pills: {
      source: 'Decision log',
      directorySummary: '{linked}/{total} linked · {resolved} resolved',
      directorySummaryTitle: 'Counts of decisions linked to activity references and setting resolutions.',
      liveStream: 'Live event stream',
      liveStreamTitle: 'Decision activity updates are connected to the live event stream.',
      previewStream: 'Preview event stream',
      previewStreamTitle:
        'Decision activity updates are shown in preview mode until live events are enabled.',
      liveNew: {
        zero: 'live · {count} new',
        one: 'live · {count} new',
        two: 'live · {count} new',
        few: 'live · {count} new',
        many: 'live · {count} new',
        other: 'live · {count} new',
      },
      liveOff: 'live · off',
    },
    filters: {
      category: 'Category',
      allCategories: '— all categories —',
      timeRange: 'Time range',
      scope: 'Scope',
    },
    liveToggle: {
      title: 'Subscribe to decision activity updates',
      pause: 'Pause live updates',
      start: 'Start live updates',
    },
    states: {
      deniedHint: 'You do not have permission to view the decision log ({capability}).',
      errorHint: 'Could not load decision activity.',
      loadingHint: 'Loading decision log…',
    },
  },
  insightsResolutions: {
    columns: {
      when: 'When',
      category: 'Category',
      winner: 'Winner',
      levels: 'Levels',
      overrides: 'Overrides',
      resolution: 'Resolution',
    },
    drawer: {
      hint: 'Walk along the scope ladder. Winning scope marked with the green stripe.',
    },
    pills: {
      source: 'Policy decision log',
      scope: 'scope · {scope}',
      scopeAll: 'all',
      directorySummary: {
        zero: '{count} overrides · {breakdown}',
        one: '{count} override · {breakdown}',
        two: '{count} overrides · {breakdown}',
        few: '{count} overrides · {breakdown}',
        many: '{count} overrides · {breakdown}',
        other: '{count} overrides · {breakdown}',
      },
      directorySummaryTitle: 'Total overrides and winner counts across the settings scope ladder.',
    },
    filters: {
      timeRange: 'Time range',
      scope: 'Scope',
    },
    states: {
      deniedHint: 'You do not have permission to view the settings resolution log ({capability}).',
      errorHint: 'Could not load resolution log.',
      loadingHint: 'Loading resolution log…',
    },
  },
};

export default messages;
