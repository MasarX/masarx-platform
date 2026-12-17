// Auth callback, auth session helpers, workflow condition validation, and webhook envelope helpers (#302).

const messages = {
  consoleFinal: {
    auth: {
      platformScope: 'Platform',
      consoleUser: 'Console user',
      callbackNoSession: 'Sign-in link did not return a Console session',
      inviteExpired: 'This Console invitation has expired. Ask your administrator for a new invitation.',
      accountSuspended: 'Your Console account is suspended. Contact your administrator.',
      inviteAcceptFailed: 'Unable to accept the Console invitation',
    },
    authCallback: {
      unableToComplete: 'Unable to complete sign in',
      failedTitle: 'Sign-in link failed',
      loadingTitle: 'Completing sign in',
      loadingHint: 'Please wait while Console verifies your session.',
      backToSignIn: 'Back to sign in',
    },
    conditionModel: {
      nestingTooDeep: 'Nesting too deep (max {maxDepth}).',
      fieldRequired: 'Field is required.',
      valueEmpty: 'Value is empty.',
      numericRequired: 'Numeric value required.',
      invalidRegex: 'Invalid regex.',
      notSingleChild: 'NOT must have exactly one child.',
      emptyGroup: 'Empty group.',
      always: '— always —',
    },
    webhookEnvelope: {
      noRunYet: 'no run yet',
      unclassifiedFailure: 'Unclassified failure',
    },
    webhookReplay: {
      inboxEventReference: 'Inbox event {id}',
    },
  },
};

export default messages;
