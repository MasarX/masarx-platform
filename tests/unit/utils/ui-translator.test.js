const en = require('../../../packages/config/messages/en.json');
const { createUiTranslator } = require('./ui-translator');

test('a known key formats to the English catalog text', () => {
  const t = createUiTranslator('ui.tenantSignup.page');
  expect(t('description')).toBe(en.ui.tenantSignup.page.description);
  expect(t('messages.reused', { status: 'pending' })).toBe('Existing organization request reused (pending).');
});

test('an unknown key throws', () => {
  const t = createUiTranslator('ui.tenantSignup.page');
  expect(() => t('notACatalogKey')).toThrow();
});
