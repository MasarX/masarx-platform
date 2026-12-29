#!/usr/bin/env node
/* eslint-disable no-console */
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const generator = require(path.join(ROOT, 'scripts', 'docs', 'generate-public-api-catalog'));

function main() {
  try {
    generator.main(['--check']);
  } catch (error) {
    console.error(`[public-api-drift] ${error.message}`);
    process.exitCode = 1;
  }
}

if (require.main === module) main();
module.exports = { main };
