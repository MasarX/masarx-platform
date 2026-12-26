// Going back to the default of a setting.
const messages = {
  settingsOverrides: {
    useDefault: 'Use the default',
    reason: 'Reason',
    send: 'Send for approval',
    approvalHint: 'A colleague has to approve this first. Nothing changes until then.',
    clientUpdates: "This client's own setting is removed and the default is used from now on.",
    allWorkflows: 'Remove all own choices here',
    workflows:
      'Every choice made here, including steps turned on or off, is removed. The workflows of the level above run again.',
    done: {
      removed: 'The default is used again',
      requested: 'Sent for approval. Nothing changes until it is approved.',
      not_set: 'The default was already in use',
    },
    failed: {
      reasonMissing: 'Enter a reason.',
      inUse:
        'Received requests still refer to this setting, so it cannot be removed. Change its values instead.',
      notRemovable: 'This setting has no default to go back to.',
      changed:
        'This setting has changed since. Refuse the old request, then ask again if it is still needed.',
      denied: 'You do not have permission to make this change.',
      other: 'The setting could not be removed. Nothing changed. Try again.',
    },
  },
};

export default messages;
