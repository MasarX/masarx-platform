#!/usr/bin/env node
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const FUNCTIONS_ROOT = path.join(ROOT, 'supabase', 'functions');
const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'TRACE']);

function readSource(functionName, functionsRoot = FUNCTIONS_ROOT) {
  const filePath = path.join(functionsRoot, functionName, 'index.ts');
  if (!fs.existsSync(filePath)) throw new Error(`Missing Edge Function source for ${functionName}: ${path.relative(ROOT, filePath)}`);
  return fs.readFileSync(filePath, 'utf8');
}

function extractSourceMethods(source) {
  const methods = new Set();
  const add = (value) => {
    const method = String(value).toUpperCase();
    if (HTTP_METHODS.has(method)) methods.add(method);
  };
  for (const match of source.matchAll(/(?:req|request)\.method\s*(?:===|!==)\s*["']([A-Za-z]+)["']/g)) add(match[1]);
  for (const match of source.matchAll(/!\s*\[([^\]]+)\]\s*\.includes\(\s*(?:req|request)\.method(?:\.toUpperCase\(\))?\s*\)/g)) {
    for (const method of match[1].matchAll(/["']([A-Za-z]+)["']/g)) add(method[1]);
  }
  return [...methods].sort();
}

function extractSourceSubroutes(source) {
  const suffixes = new Set();
  for (const match of source.matchAll(/(?:pathname|url\.pathname)\.endsWith\(\s*["'](\/[^"']+)["']\s*\)/g)) suffixes.add(match[1]);
  if (/\/\\?proof\(\?:\\\/file\)\?/.test(source) || /\/proof/.test(source)) {
    suffixes.add('/proof');
    if (/proof\(\?:\\\/file/.test(source) || /proof\/file/.test(source)) suffixes.add('/proof/file');
  }
  return [...suffixes].sort();
}

function sourceInventory(functionName, functionsRoot = FUNCTIONS_ROOT) {
  const source = readSource(functionName, functionsRoot);
  return { function: functionName, methods: extractSourceMethods(source), subroutes: extractSourceSubroutes(source) };
}

function pathCoversSuffix(routePath, suffix) {
  if (routePath.endsWith(suffix)) return true;
  const segments = routePath.split('/');
  const suffixSegments = suffix.split('/').filter(Boolean);
  if (suffixSegments.length === 0 || segments.length < suffixSegments.length) return false;
  const tail = segments.slice(-suffixSegments.length);
  return tail.every((segment, index) => segment === suffixSegments[index] || /^\{[^}]+\}$/.test(segment));
}

function flattenRoutes(entry) {
  const base = entry.route ? [entry.route] : [];
  return base.concat(Array.isArray(entry.routes) ? entry.routes : [], Array.isArray(entry.route?.subroutes) ? entry.route.subroutes : []);
}

function checkSourceAgainstRegistry(registry, { functionsRoot = FUNCTIONS_ROOT } = {}) {
  const failures = [];
  const entries = Array.isArray(registry?.public_api_catalog) ? registry.public_api_catalog : [];
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  for (const functionEntry of registry.functions || []) {
    const entry = byName.get(functionEntry.name);
    if (!entry) {
      failures.push(`${functionEntry.name}: missing public_api_catalog classification`);
      continue;
    }
    let inventory;
    try { inventory = sourceInventory(functionEntry.name, functionsRoot); } catch (error) { failures.push(error.message); continue; }
    const routes = flattenRoutes(entry);
    const registeredMethods = new Set(routes.flatMap((route) => (route.methods || []).map((method) => String(method).toUpperCase())));
    const sourceMethods = new Set(inventory.methods);
    for (const method of inventory.methods) {
      if (!registeredMethods.has(method)) failures.push(`${functionEntry.name}: source accepts ${method}, but registry does not list it`);
    }
    if (sourceMethods.size > 0) {
      for (const method of registeredMethods) {
        if (method !== 'OPTIONS' && !sourceMethods.has(method)) failures.push(`${functionEntry.name}: registry lists ${method}, but source does not accept it`);
      }
    }
    for (const suffix of inventory.subroutes) {
      if (!routes.some((route) => pathCoversSuffix(route.path, suffix))) {
        failures.push(`${functionEntry.name}: source subroute ${suffix} is missing from the registry`);
      }
    }
  }
  return failures;
}

module.exports = { readSource, extractSourceMethods, extractSourceSubroutes, sourceInventory, checkSourceAgainstRegistry, flattenRoutes, pathCoversSuffix };
