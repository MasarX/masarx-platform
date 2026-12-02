// Catalog-backed `./i18n` module for unit tests that load packages/ui files in a vm sandbox.
// Same signature as createUiTranslator in packages/ui/src/i18n.ts, formatting the real English catalog.
// Jest 29's CommonJS runtime cannot load next-intl's ESM build; Node's own require can (as in #1435).
const { createTranslator } = process.getBuiltinModule('module').createRequire(__filename)('next-intl');
const enMessages = require('../../../packages/config/messages/en.json');

function createUiTranslator(namespace, options = {}) {
  const messages = options.messages && Object.keys(options.messages).length > 0 ? options.messages : enMessages;
  return createTranslator({
    locale: options.locale ?? 'en',
    messages,
    namespace,
    // A missing key or value throws instead of echoing the key.
    onError: (error) => {
      throw error;
    },
  });
}

module.exports = { createUiTranslator };
