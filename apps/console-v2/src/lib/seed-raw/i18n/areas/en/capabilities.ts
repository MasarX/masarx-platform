// The permission phrases built from capability names (lib/capabilities).
// The names are the shared label map in @masarx/config, also read by the Next.js apps (#2319).
import capabilityLabelsEn from '@masarx/config/capability-labels/en';

const messages = {
  capabilities: {
    required: '{label} permission required',
    requires: 'Requires {label} permission',
    fallback: 'permission',
    fallbackTitle: 'Permission',
    or: ' or ',
    scopeAnd: '{scope} and {requirement}',
    scopeRequired: '{scope} required',
    scope: {
      platform: 'Platform scope',
      tenant: 'Tenant scope',
      client: 'Client scope',
      sender: 'Sender scope',
      other: 'Required scope',
    },
    labels: capabilityLabelsEn,
  },
};

export default messages;
