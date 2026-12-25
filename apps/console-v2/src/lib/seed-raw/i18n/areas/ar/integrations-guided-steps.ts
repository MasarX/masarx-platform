// The numbered step bar shared by Customer migration and Plugin studio.
import type { CatalogShape } from '@/lib/i18n-catalog';
import type English from '../en/integrations-guided-steps';

const messages: CatalogShape<typeof English> = {
  integrationsGuidedSteps: {
    doneStep: '{step}، اكتملت',
  },
};

export default messages;
