/** @jest-environment jsdom */

const fs = require('node:fs');
const path = require('node:path');

const landing = path.resolve(__dirname, '../../docs/marketing/landing-v2');

function readFormEmail(form) {
  const html = fs.readFileSync(path.join(landing, 'index.html'), 'utf8');
  return new DOMParser()
    .parseFromString(html, 'text/html')
    .querySelector(`[data-${form}-form] input[type="email"]`);
}

test.each(['contact', 'driver'])('landing %s form has a readable email example in the initial HTML', (form) => {
  expect(readFormEmail(form).placeholder).toBe('account@example.com');
});

test.each([
  ['/', 'en', 'Work email'],
  ['/ar/', 'ar', 'بريد العمل'],
])('landing contact form keeps a readable email example on %s', (url, locale, label) => {
  jest.resetModules();
  window.history.replaceState({}, '', url);
  window.localStorage.clear();
  document.documentElement.lang = 'en';
  const contactEmail = readFormEmail('contact');
  const driverEmail = readFormEmail('driver');
  const field = contactEmail.closest('label');
  document.body.replaceChildren(field, driverEmail.closest('label'));

  require(path.join(landing, 'content.js'));
  require(path.join(landing, 'app.js'));

  expect(document.documentElement.lang).toBe(locale);
  expect(contactEmail.placeholder).toBe('account@example.com');
  expect(driverEmail.placeholder).toBe('account@example.com');
  expect(field.textContent.trim()).toBe(label);
});
