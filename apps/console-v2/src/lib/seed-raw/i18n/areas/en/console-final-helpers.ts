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
      linkForAnotherAccount:
        'This link is for a different account. Sign out of Console, then open the link again.',
    },
    authCallback: {
      unableToComplete: 'Unable to complete sign in',
      failedTitle: 'Sign-in link failed',
      loadingTitle: 'Completing sign in',
      loadingHint: 'Please wait while Console verifies your session.',
      backToSignIn: 'Back to sign in',
      confirmTitle: 'Confirm your account',
      confirmHint: 'This link signs you in as {email}. Continue only if this is your account.',
      confirmAction: 'Sign in',
      confirmCancel: 'Cancel',
      linkExpired:
        'This link has expired or was already used. Ask your administrator for a new one, or sign in again.',
    },
    setPassword: {
      title: 'Set a new password',
      intro: 'You were signed out everywhere. Choose a new password for {email}.',
      introNoEmail: 'You were signed out everywhere. Choose a new password for your account.',
      newPassword: 'New password',
      confirmPassword: 'Repeat the new password',
      rule: 'Use at least {min} characters.',
      tooLong: 'That password is too long. Choose a shorter one.',
      mismatch: 'The two passwords do not match.',
      save: 'Save password',
      saving: 'Saving…',
      weak: 'That password is too easy to guess. Choose another one.',
      same: 'Choose a password you have not used here before.',
      expired: 'This link has expired. Ask your administrator for a new one.',
      network: 'We could not reach the server. Check your connection and try again.',
      failed: 'Your password was not saved. Try again.',
      doneTitle: 'Your new password is saved',
      doneHint: 'Sign in with it wherever you work. Drivers: open the driver app.',
      openConsole: 'Sign in to Console',
      openPortal: 'Open Portal',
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
