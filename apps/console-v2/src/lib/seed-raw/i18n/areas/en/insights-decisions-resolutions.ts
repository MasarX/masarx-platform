// Insights decision log and settings resolution log: Console V2 copy in English and Arabic (issue #302).

const messages = {
  insightsDecisions: {
    columns: {
      when: 'When',
      category: 'Category',
      resource: 'Resource',
      id: 'ID',
      outcome: 'Chosen',
      scope: 'Decided by',
      resolution: 'Resolution',
    },
    actions: {
      openTrail: 'See why',
      openActivityHistory: 'Open activity history',
      openScopeLadder: 'Open the setting',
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
      levelsHeading: 'Settings behind it',
      dataHeading: 'What it looked at',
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
      emptyHint: 'No decisions match. Choose a longer time range, another category or another level.',
    },
  },
  insightsResolutions: {
    columns: {
      when: 'When',
      category: 'Setting',
      value: 'Value used',
      winner: 'Came from',
      replaced: 'Replaced',
      levels: 'Levels',
      overrides: 'Overrides',
      resolution: 'Resolution',
    },
    drawer: {
      hint: 'The green stripe marks the level in use.',
      value: 'Value used: {value}',
      cameFrom: 'Came from: {value}',
      replaced: 'Replaced: {value}',
      version: 'Version: {value}',
      decidedAt: 'Time: {value}',
      levels: 'Levels checked: {levels} · Overrides: {overrides}',
      levelsHeading: 'Levels',
      noLevels: 'The levels were not recorded for this entry.',
    },
    value: {
      versionOnly: 'Version {version}',
    },
    actions: {
      openSetting: 'Open the setting',
    },
    categoryFilter: {
      label: 'Setting: {name}',
      clear: 'Show all settings',
    },
    pills: {
      source: 'Policy decision log',
      scope: 'scope · {scope}',
      scopeAll: 'all',
      directorySummary: {
        zero: '{count} overrides · {breakdown}',
        one: '1 override · {breakdown}',
        two: '2 overrides · {breakdown}',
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
      emptyHint:
        'No settings were looked up here in this time range. Choose a longer range or another level.',
    },
  },
};

export default messages;
