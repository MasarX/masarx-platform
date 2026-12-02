const origin = 'https://' + ['stg', 'fixture', 'pages', 'dev'].join('.');
const project = 'https://' + ['a'.repeat(20), 'supabase', 'co'].join('.');
const fixture = { reference: 'F'.repeat(32), phoneLast3: String(123) };
const endpoint = project + '/functions/v1/public-shipment-tracking/';

function mockPublication({ wrongResult = false, wrongTarget = false } = {}) {
  let action;
  const calls = [];
  const page = {
    route: jest.fn(),
    goto: jest.fn(async () => ({ ok: () => true })),
    url: () => origin + '/track/',
    locator: jest.fn(form => ({
      locator: selector => ({
        fill: async value => calls.push([form, selector, value]),
        click: async () => {},
      }),
    })),
    waitForFunction: jest.fn(async (predicate, value) => {
      const previous = global.document;
      global.document = {
        querySelector(selector) {
          if (selector.includes('turnstile')) return { value: 'fixture-token' };
          return { querySelector: () => ({ textContent: wrongResult ? 'different shipment' : fixture.reference }) };
        },
      };
      try {
        if (!predicate(value)) throw new Error('incorrect rendered tracking result');
      } finally {
        global.document = previous;
      }
    }),
    waitForResponse: jest.fn(async predicate => {
      action = action === undefined ? 'lookup' : 'verify';
      const response = {
        url: () => (wrongTarget ? 'https://other.example.invalid' + new URL(endpoint).pathname : endpoint) + action,
        request: () => ({ method: () => 'POST' }),
        ok: () => true,
        json: async () => ({ ok: true }),
      };
      if (!predicate(response)) throw new Error('unexpected tracking publication');
      return response;
    }),
  };
  const close = jest.fn();
  const launch = jest.fn(async () => ({ newPage: async () => page, close }));
  return { launch, page, close, calls };
}

test('requires both real publication requests and the exact rendered synthetic tracking number', async () => {
  const { checkTracking } = await import('../../../scripts/ci-hosted/stg-journeys.mjs');
  const { launch, page, close, calls } = mockPublication();
  await checkTracking(origin, project, fixture, {}, launch);
  expect(page.goto).toHaveBeenCalledWith(origin + '/track/', { waitUntil: 'domcontentloaded' });
  expect(calls).toEqual([
    ['[data-track-lookup-form]', '[name="reference"]', fixture.reference],
    ['[data-track-verify-form]', '[name="phone_last3"]', fixture.phoneLast3],
  ]);
  expect(page.waitForResponse).toHaveBeenCalledTimes(2);
  expect(close).toHaveBeenCalledTimes(1);
});

test.each([
  [{ wrongResult: true }, 'incorrect rendered tracking result'],
  [{ wrongTarget: true }, 'unexpected tracking publication'],
])('fails a broken candidate tracking publication (%j)', async (options, expected) => {
  const { checkTracking } = await import('../../../scripts/ci-hosted/stg-journeys.mjs');
  const { launch, close } = mockPublication(options);
  await expect(checkTracking(origin, project, fixture, {}, launch)).rejects.toThrow(expected);
  expect(close).toHaveBeenCalledTimes(1);
});
