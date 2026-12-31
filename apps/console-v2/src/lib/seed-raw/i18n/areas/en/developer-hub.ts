import shared from '../../../../../../../shared/i18n/developer-en.json';
export default {
  developerHub: {
    ...shared,
    titleAccent: 'Developer',
    titlePlain: 'Hub',
    integrationsDenied: 'You do not have integrations.read access for this organization.',
    failures: 'Failures',
    enabled: 'Enabled',
    disabled: 'Disabled',
    empty: 'No records found',
    cards: { ...shared.cards, logs: 'Request logs', integrations: 'Integration health' },
  },
};
