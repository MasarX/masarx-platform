// Notices about work that went out of date and needs a person.
const messages = {
  upgradeNotice: {
    why: 'Why?',
    labelDrafts: {
      count: {
        zero: '{count} drafts are older than the design in use',
        one: '1 draft is older than the design in use',
        two: '2 drafts are older than the design in use',
        few: '{count} drafts are older than the design in use',
        many: '{count} drafts are older than the design in use',
        other: '{count} drafts are older than the design in use',
      },
      open: 'This draft is older than the design in use',
      why: 'A newer label design went live after the draft was started. Publishing the draft would replace all of it, so it is held. Compare it with the design in use, then continue in a new draft or archive it.',
      review: 'Review draft',
      continue: 'Continue in a new draft',
      continued: 'You are now working in a new draft. The old one is archived.',
      refused: 'A newer label design is in use. Review this draft, then continue in a new draft.',
    },
    settingsRequest:
      'A newer change to this setting is already in use. Refuse this request, then ask again if it is still needed.',
  },
};

export default messages;
