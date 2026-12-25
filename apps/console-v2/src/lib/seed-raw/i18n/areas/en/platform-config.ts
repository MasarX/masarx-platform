// Platform configuration and scope ladder: Console V2 copy in English and Arabic (issue #302).

const messages = {
  platformConfig: {
    scopeBox: {
      inherit: 'from the level above',
      resolvedFrom: 'Comes from: {resolved_from}',
    },
    resolvedValuePanel: {
      largeSavedPolicyValue: 'What it holds',
    },
    compareScopesBody: {
      resolvesTheSameSetting: 'The value each level gets. A lower level replaces the one above it.',
    },
    configModule: {
      compareScopes: 'Compare levels · {category}',
      close: 'Close',
      compareScopesFailed: 'Compare levels failed',
      requestSettingsChange: 'Request a change',
      changePreviewReady: 'Change preview ready',
      changeRequestSubmitted: 'Change request submitted',
      changePreviewCouldNot: 'Change preview could not be prepared. Review the setting details and try again.',
      settingApplied: 'Setting applied',
      settingCouldNotBe: 'Setting could not be applied. Review the setting details and try again.',
      platform: 'Platform',
      youDoNotHave: 'You do not have permission to view settings.',
      compareScopes2: 'Compare levels',
      requestChange: 'Request change',
      approvalRequired: 'Needs approval',
      noSettingsCategoriesRegistered: 'There are no settings yet.',
      setting: 'Setting',
      schemaIdServerSide: 'Schema',
      autoApply: 'Applies right away',
      scopes: 'Can be set at: {value}',
      theSavedPolicySource: 'The level this value comes from is missing.',
      openPolicyHistory: 'History',
      overrideReplaces: '{resolved_from} replaces {override_of}',
      resolvedValue: 'Value in use',
      scopeLadder: 'Who decides',
      titleAccent: 'Configuration',
      settingsList: 'Settings',
      searchSettings: 'Search settings',
      noSettingsMatch: 'No setting matches this search.',
      settingCouldNotLoad: 'This setting could not be loaded.',
      valueHidden: 'This value is hidden for your role.',
    },
  },
};

export default messages;
