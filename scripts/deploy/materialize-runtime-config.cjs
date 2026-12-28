#!/usr/bin/env node

const fs = require('node:fs');
const path = require('node:path');

const [surface, rootArg] = process.argv.slice(2);
const root = path.resolve(rootArg || process.cwd());
const replacements = new Map([
  ['https://aaaaaaaaaaaaaaaaaaaa.supabase.co', String(process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim()],
  ['https://abcdefghijklmnopqrst.supabase.co', String(process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim()],
  ['wss://aaaaaaaaaaaaaaaaaaaa.supabase.co', String(process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim().replace(/^https:/, 'wss:')],
  ['sb_publishable_runtime_placeholder', String(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '').trim()],
]);
if (surface === 'console-v2') {
  const origin = String(process.env.CONSOLE_V2_TARGET_ORIGIN || '').trim();
  if (!/^https:\/\/[^\s/]+(?:\/[^\s]*)?$/.test(origin)) {
    throw new Error('Missing or invalid Console V2 target origin');
  }
  replacements.set('https://console-v2-build.runtime.invalid', origin);
  replacements.set('https://console-v2.runtime.invalid/auth/callback', origin + '/auth/callback');
  const originList = name => String(process.env[name] || '').split(',').map(item => item.trim()).filter(Boolean).join(' ');
  const mapTileOrigins = originList('NEXT_PUBLIC_UI_MAP_TILE_ORIGINS');
  const trustedExternalDataOrigins = originList('NEXT_PUBLIC_UI_TRUSTED_EXTERNAL_DATA_ORIGINS');
  if (!mapTileOrigins || !trustedExternalDataOrigins) throw new Error('Missing Console V2 runtime origin allowlists');
  replacements.set('https://map-tile-runtime.invalid', mapTileOrigins);
  replacements.set('https://trusted-data-runtime.invalid', trustedExternalDataOrigins);
}
if (surface === 'landing') {
  replacements.set('https://landing.runtime.invalid', String(process.env.LANDING_SITE_URL || '').trim());
  replacements.set('0x4AAAAAAAruntime', String(process.env.LANDING_TURNSTILE_SITE_KEY || '').trim());
}

const optionalMarkers = new Set(['0x4AAAAAAAruntime']);
for (const [marker, value] of replacements) {
  if (!value && !optionalMarkers.has(marker)) throw new Error(`Missing runtime configuration for ${surface}: ${marker}`);
  if (/^https:\/\//.test(marker) && value) {
    const urls = value.split(/\s+/).filter(Boolean);
    if (!urls.length || !urls.every(url => /^https:\/\/[^\s/]+(?:\/[^\s]*)?$/.test(url))) {
      throw new Error(`Invalid runtime URL for ${surface}`);
    }
  }
}

const ignored = new Set(['.git']);
const files = [];
function walk(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (ignored.has(entry.name)) continue;
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) walk(file);
    else if (entry.isFile()) files.push(file);
  }
}
walk(root);

let replacementsMade = 0;
for (const file of files) {
  const before = fs.readFileSync(file);
  let after = before;
  for (const [marker, value] of replacements) {
    const markerBytes = Buffer.from(marker);
    const valueBytes = Buffer.from(value);
    let offset = 0;
    while ((offset = after.indexOf(markerBytes, offset)) !== -1) {
      after = Buffer.concat([after.subarray(0, offset), valueBytes, after.subarray(offset + markerBytes.length)]);
      offset += valueBytes.length;
      replacementsMade += 1;
    }
  }
  if (!after.equals(before)) fs.writeFileSync(file, after);
}

if (surface === 'console-v2' && process.env.DEPLOY_ENV === 'stg') {
  fs.rmSync(path.join(root, 'fieldops'), { recursive: true, force: true });
  const headersFile = path.join(root, '_headers');
  if (fs.existsSync(headersFile)) {
    const headers = fs.readFileSync(headersFile, 'utf8');
    fs.writeFileSync(headersFile, headers.replace(/\n\n\/fieldops\/\*\n[\s\S]*$/, '\n'));
  }
}

if (!replacementsMade) throw new Error(`No runtime markers found in ${surface} archive at ${root}`);
process.stdout.write(`Materialized ${replacementsMade} runtime markers for ${surface}.\n`);
