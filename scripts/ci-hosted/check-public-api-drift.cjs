#!/usr/bin/env node
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const generator = require(path.join(ROOT, 'scripts', 'docs', 'generate-public-api-catalog'));
const sdk = require(path.join(ROOT, 'scripts', 'api', 'generate-sdk.cjs'));

function main() {
  try {
    generator.main(['--check']);
    sdk.main(['--check']);
    console.log('[public-api-drift] registry, source, generated catalog, and SDK are in sync');
  } catch (error) {
    console.error(`[public-api-drift] ${error.message}`);
    process.exitCode = 1;
  }
}

if (require.main === module) main();
module.exports = { main };
