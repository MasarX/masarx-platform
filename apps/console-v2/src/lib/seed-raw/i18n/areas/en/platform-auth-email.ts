// Platform auth email URL policy: Console V2 copy in English and Arabic (issue #302).

const messages = {
  platformAuthEmail: {
    copyableUrl: {
      copyUrl: 'Copy address',
      copyOne: 'Copy {url}',
    },
    authEmailModule: {
      youDoNotHave: 'You do not have permission to view the auth-email URL policy.',
      readOnly: 'read-only',
      copyAll: 'Copy all',
      copyRawJson: 'Copy raw JSON',
      copySummary: 'Copy summary',
      copyPolicyReference: 'Copy file path',
      showRawFile: 'Show the raw file',
      rawFile: 'Raw file',
      state: 'State',
      environment: 'Environment',
      lastChecked: 'Last checked',
      lastReviewed: 'Last reviewed: {last_audit_at}',
      changedBy: 'Changed by',
      releaseProcess: 'Release process',
      cannotEdit: 'You cannot edit this list here. It changes with a release.',
      callbackTitle: 'After signing in',
      callbackHint: 'Where people land after they sign in.',
      redirectTitle: 'Allowed links in emails',
      redirectHint: 'Sign-in emails may only link to these.',
      emptyHint: 'No address list is set for this environment.',
    },
    status: {
      green: 'Checked',
      yellow: 'Needs a check',
      red: 'Failed the check',
      unknown: 'State not known',
    },
    environments: {
      ci: 'Automated tests',
      dev: 'Development',
      stg: 'Staging',
      prod: 'Production',
    },
    copy: {
      copied: 'Copied · {label}',
      copyFailed: 'Copy failed',
      clipboardUnavailable: 'Clipboard unavailable',
      url: 'address',
      allUrls: 'all addresses',
      rawPolicyJson: 'raw policy JSON',
      policyReference: 'file path',
      policySummary: 'policy summary',
    },
    summary: {
      sourceFile: 'Source file: {value}',
      environment: 'Environment: {value}',
      auditStatus: 'Audit status: {value}',
      callbackUrls: 'Callback URLs: {count}',
      redirectUrls: 'Redirect URLs: {count}',
    },
  },
};

export default messages;
