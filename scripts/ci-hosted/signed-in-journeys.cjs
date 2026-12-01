'use strict';

const specs = [
  'console-signed-in-coverage.spec.ts', 'console-pickup-batch2.spec.ts', 'portal-signed-in-coverage.spec.ts',
];
const viewports = { desktop: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } };
const projects = Object.entries(viewports).flatMap(([size, viewport]) =>
  ['light', 'dark'].map(colorScheme => ({
    name: size + '-' + colorScheme, use: { viewport, colorScheme, hasTouch: size === 'phone' },
  })));

module.exports = { specs, projects, testMatch: specs.map(spec => '**/' + spec) };
