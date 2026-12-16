'use strict';
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const verdictSources = new Map([['comments', collectCommentVerdicts]]);

const sha = /^[a-f0-9]{40}$/;
const numericId = value => Number.isSafeInteger(value) && value > 0;
const filePath = value => typeof value === 'string' && value.split('/').every(
  part => part && part !== '.' && part !== '..' && !/[\0\r\n]/.test(part),
);

function readPolicy({ paths, packageScriptFiles, testRules, verdictAccountIds, verdictSource }) {
  if (!paths || typeof paths !== 'object' || Array.isArray(paths) || !Object.values(paths).every(Array.isArray)) {
    throw new Error('Invalid critical-path categories');
  }
  const patterns = Object.values(paths).flat();
  const collectVerdicts = verdictSources.get(verdictSource);
  const { discovery, testPaths, guardLists } = testRules ?? {};
  if (!patterns.length || !patterns.every(pattern => typeof pattern === 'string' &&
    filePath(pattern.replace(/\/\*\*$/, '')) && !pattern.replace(/\/\*\*$/, '').includes('*')) ||
    !Array.isArray(packageScriptFiles) || !packageScriptFiles.every(filePath) ||
    typeof discovery !== 'string' || !discovery ||
    !Array.isArray(testPaths) || !testPaths.length || !testPaths.every(source => typeof source === 'string' && source) ||
    !Array.isArray(guardLists) || !guardLists.length || !guardLists.every(filePath) ||
    !Array.isArray(verdictAccountIds) || !verdictAccountIds.length || !verdictAccountIds.every(numericId) ||
    !collectVerdicts) {
    throw new Error('Invalid critical-path policy');
  }
  return {
    patterns, packageScriptFiles, discovery: new RegExp(discovery, 'i'),
    testPaths: testPaths.map(source => new RegExp(source)), guardLists,
    verdictAccountIds: new Set(verdictAccountIds), collectVerdicts,
  };
}

function readEvent(eventName, event) {
  if (eventName === 'pull_request') {
    const pr = event.pull_request;
    if (!numericId(pr?.number) || !sha.test(pr?.base?.sha) || !sha.test(pr?.head?.sha)) {
      throw new Error('Cannot identify PR from event');
    }
    return { number: pr.number, base: pr.base.sha, eventHead: pr.head.sha };
  }

  const group = event.merge_group;
  const match = /^refs\/heads\/gh-readonly-queue\/.+\/pr-([1-9]\d*)-[a-f0-9]{40}$/.exec(group?.head_ref);
  const number = Number(match?.[1]);
  if (eventName !== 'merge_group' || !numericId(number) || !sha.test(group?.base_sha)) {
    throw new Error('Cannot identify PR from merge group');
  }
  return { number, base: group.base_sha };
}

function githubClient(repository, token, send = fetch) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !token) throw new Error('Missing GitHub API identity');

  async function request(endpoint) {
    const response = await send('https://api.github.com/repos/' + repository + endpoint, {
      headers: {
        accept: 'application/vnd.github+json',
        authorization: 'Bearer ' + token,
        'x-github-api-version': '2022-11-28',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error('GitHub API returned HTTP ' + response.status);
    return { data: await response.json(), next: /rel="next"/.test(response.headers.get('link') || '') };
  }

  return {
    async get(endpoint) {
      return (await request(endpoint)).data;
    },
    async list(endpoint) {
      const rows = [];
      for (let page = 1; ; page++) {
        const { data, next } = await request(endpoint + '?per_page=100&page=' + page);
        if (!Array.isArray(data) || (next && data.length !== 100)) throw new Error('Incomplete GitHub API page');
        rows.push(...data);
        if (!next) return rows;
      }
    },
  };
}

function gitAt(root, args, encoding, input) {
  return execFileSync('git', args, {
    cwd: root, encoding, input, timeout: 60000, maxBuffer: 512 * 1024 * 1024,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
}

function gitObjects(root) {
  const git = (args, encoding, input) => gitAt(root, args, encoding, input);
  const entry = (commit, filename) => git(['--literal-pathspecs', 'ls-tree', '-z', commit, '--', filename]);
  const fetch = (...commits) => git(['fetch', '--no-tags', '--depth=1', 'origin', ...new Set(commits)]);
  const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  return {
    absent: (commit, filename) => entry(commit, filename).length === 0,
    checkout: () => git(['rev-parse', 'HEAD'], 'utf8').trim(),
    // Read regular-file contents at a commit. Missing and non-regular entries are left out.
    contents(commit, filenames) {
      const wanted = new Set(filenames);
      const blobs = [];
      for (const item of git(['ls-tree', '-r', '-z', '--format=%(objectmode) %(objectname)%x09%(path)', commit], 'utf8')
        .split('\0')) {
        const match = /^100(?:644|755) ([a-f0-9]{40})\t(.+)$/s.exec(item);
        if (match && wanted.has(match[2])) blobs.push(match.slice(1));
      }
      const found = new Map();
      if (!blobs.length) return found;
      const output = git(['cat-file', '--batch'], undefined, blobs.map(([id]) => id).join('\n') + '\n');
      let offset = 0;
      for (const [id, filename] of blobs) {
        const end = output.indexOf(10, offset);
        const header = /^([a-f0-9]{40}) blob (\d+)$/.exec(output.subarray(offset, end).toString('utf8'));
        const tail = end + 1 + Number(header?.[2]);
        if (end < 0 || header?.[1] !== id || output[tail] !== 10) {
          throw new Error('Incomplete Git blob for ' + filename);
        }
        try {
          found.set(filename, utf8.decode(output.subarray(end + 1, tail)));
        } catch {
          throw new Error('Invalid UTF-8 in Git blob for ' + filename);
        }
        offset = tail + 1;
      }
      if (offset !== output.length) throw new Error('Unexpected trailing data from Git blob read');
      return found;
    },
    files: () => git(['ls-tree', '-r', '-z', '--format=%(objectmode)%x09%(path)', 'HEAD'], 'utf8').split('\0')
      .filter(item => /^100(?:644|755)\t/.test(item))
      .map(item => item.slice(item.indexOf('\t') + 1)),
    fetch,
    mergeFiles(base, head, merge) {
      fetch(merge);
      // Read the raw headers because the fetched merge commit can be shallow.
      const [headers] = git(['cat-file', 'commit', merge], 'utf8').split('\n\n', 1);
      const parents = headers.split('\n').filter(header => header.startsWith('parent '));
      if (parents.length !== 2 || parents[0] !== 'parent ' + base || parents[1] !== 'parent ' + head) {
        throw new Error('Verdict merge parents do not match the pinned target and PR head');
      }
      return treeInventory(args => utf8.decode(git(args)), base, merge);
    },
    same(left, right, filename) {
      const reviewed = entry(left, filename);
      return reviewed.length > 0 && reviewed.equals(entry(right, filename));
    },
    scripts(commit, filename) {
      const item = entry(commit, filename);
      if (!item.length) return {};
      if (!/^100(?:644|755) blob [a-f0-9]{40}\t/.test(item.toString('utf8'))) {
        throw new Error('Package manifest is not a regular file');
      }
      const manifest = JSON.parse(git(['show', commit + ':' + filename], 'utf8'));
      const scripts = manifest.scripts ?? {};
      if (typeof scripts !== 'object' || Array.isArray(scripts) ||
        !Object.values(scripts).every(command => typeof command === 'string')) {
        throw new Error('Invalid package scripts');
      }
      return scripts;
    },
  };
}

function matchesPattern(pattern, filename) {
  return pattern.endsWith('/**') ? filename.startsWith(pattern.slice(0, -2)) : filename === pattern;
}

function matchesCriticalPath(policy, filename) {
  return policy.patterns.some(pattern => matchesPattern(pattern, filename));
}

function isTestPath(policy, filename) {
  return policy.discovery.test(filename) || policy.testPaths.some(pattern => pattern.test(filename));
}

// Test-runner configuration (testIgnore, testPathIgnorePatterns) lives in script and JSON files.
const scriptFile = /\.(?:[cm]?[jt]sx?|json)$/;
const sqlFile = /\.sql$/i;
const jsCase = /(?<![\w$.])(?:test|it)(?:\s*\.\s*(?:concurrent|each))*\s*\(/g;
const jsTitle = /(?<![\w$.])(?:test|it)\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;
const jsSkip = /(?<![\w$.])(?:test|it|describe)(?:\s*\.\s*(?:concurrent|describe|parallel|serial))*\s*\.\s*(skip|only|fixme|todo)\b|(?<![\w$.])(x(?:it|test|describe)|fit|fdescribe)\s*\(/g;
const jsAssertion = /(?<![\w$.])(?:expect(?:\s*\.\s*(?:soft|poll))?|assert(?:\s*\.\s*\w+)*)\s*\(/g;
const sqlPlan = /\bplan\s*\(\s*(\d+)\s*\)/gi;
const sqlSkip = /\bskip\s*\(/gi;
const sqlAssertion = new RegExp('\\b(?:' + [
  'ok', 'is', 'isnt', 'matches', 'imatches', 'doesnt_match', 'doesnt_imatch', 'alike', 'ialike', 'unalike',
  'unialike', 'cmp_ok', 'pass', 'fail', 'isa_ok', 'throws_ok', 'throws_like', 'throws_ilike', 'throws_matching',
  'throws_imatching', 'lives_ok', 'performs_ok', 'performs_within', 'results_eq', 'results_ne', 'set_eq', 'set_ne',
  'set_has', 'set_hasnt', 'bag_eq', 'bag_ne', 'bag_has', 'bag_hasnt', 'is_empty', 'isnt_empty', 'row_eq',
  '(?:has|hasnt)_(?:table|view|column|function|index|trigger|extension|schema|type|sequence|role|pk|fk|rule)',
  'col_(?:type_is|not_null|is_null|has_default|hasnt_default|default_is|is_pk|isnt_pk|is_fk|isnt_fk|is_unique)',
  'fk_ok', '(?:tables|views|columns|functions|schemas|indexes|triggers|policies|roles)_are', 'function_returns',
  'function_lang_is', 'is_definer', 'isnt_definer', 'volatility_is', 'trigger_is', 'index_is_(?:unique|primary)',
  'is_indexed', '(?:function|table|schema|column|sequence)_privs_are',
].join('|') + ')\\s*\\(', 'gi');
const ignoreKey = /(?<![\w$])["']?(?:testIgnore|testPathIgnorePatterns)["']?\s*[:=]\s*/g;
const listToken = /\s+|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|[[\]{}(),]|[^\s'"`[\]{}(),]+/y;
const jsRegexStart = /(?:^|[=(:,[!&|;?{}]|\b(?:return|throw|case|yield))$/;
const jsRegexLiteral = /\/(?:\\[^\r\n]|\[(?:\\[^\r\n]|[^\]\\\r\n])*\]|[^/\\[\r\n])+\/[a-z]*/y;

function sourceForCounts(text, sql) {
  const regexes = new Map();
  let code = '';
  let unquoted = '';
  for (let i = 0; i < text.length;) {
    const pair = text.slice(i, i + 2);
    if (text[i] === "'" || text[i] === '"' || (!sql && text[i] === '`')) {
      let end = i + 1;
      while (end < text.length && text[end] !== text[i]) end += !sql && text[end] === '\\' ? 2 : 1;
      code += text.slice(i, end + 1);
      // Keep offsets aligned so a match in masked code can read the original table rows.
      unquoted += '_'.repeat(Math.min(end + 1, text.length) - i);
      i = end + 1;
    } else if (pair === (sql ? '--' : '//')) {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (pair === '/*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 2;
      code += ' ';
      unquoted += ' ';
    } else {
      // A quote inside a JavaScript regex literal does not begin a string.
      if (!sql && text[i] === '/' && jsRegexStart.test(unquoted.trimEnd().slice(-7))) {
        jsRegexLiteral.lastIndex = i;
        const literal = jsRegexLiteral.exec(text);
        if (literal) {
          regexes.set(code.length + 1, literal[0]);
          code += ' _ ';
          unquoted += ' _ ';
          i += literal[0].length;
          continue;
        }
      }
      code += text[i];
      unquoted += text[i++];
    }
  }
  return { code, unquoted, regexes };
}

// Read top-level entries without splitting commas in strings, regexes or nested rows.
function listEntries({ code, regexes }, start) {
  listToken.lastIndex = start;
  const entries = [];
  let depth = 0;
  let entry = [];
  for (let token; (token = listToken.exec(code));) {
    const text = regexes.get(token.index) ?? token[0];
    if (/^\s/.test(text)) continue;
    if (!depth && text !== '[') return { entries: [text] };
    if ('[{('.includes(text)) {
      if (depth++) entry.push(text);
    } else if (')}]'.includes(text)) {
      if (!--depth) {
        if (entry.length) entries.push(entry.join(''));
        return { entries, end: listToken.lastIndex };
      }
      entry.push(text);
    } else if (text === ',' && depth === 1) {
      if (entry.length) entries.push(entry.join(''));
      entry = [];
    } else {
      entry.push(text);
    }
  }
  return { entries };
}

const eachTable = /(?<![\w$.])(?:test|it|describe)(?:\s*\.\s*concurrent)?\s*\.\s*each\s*\(\s*(?=\[)/g;
const eachTitle = /^(?:\s+as\s+const)?\s*\)\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/;

function countTables(source, counts) {
  for (const match of source.unquoted.matchAll(eachTable)) {
    const { entries, end } = listEntries(source, match.index + match[0].length);
    if (!end) continue;
    // jsCase already counted test.each and it.each as one call.
    counts.cases += entries.length - (match[0].startsWith('describe') ? 0 : 1);
    const title = eachTitle.exec(source.code.slice(end))?.[2];
    for (const row of entries) counts.titles.push(JSON.stringify([title, row]));
  }
}

function measure(filename, text, test) {
  const counts = { cases: 0, plan: 0, assertions: 0, pgAssertions: 0, skips: [], ignores: [], titles: [] };
  if (text === undefined) return counts;
  const sql = sqlFile.test(filename);
  const source = sourceForCounts(text, sql);
  const { code, unquoted } = source;
  const count = pattern => (unquoted.match(pattern) || []).length;
  if (!sql) {
    for (const match of code.matchAll(ignoreKey)) {
      counts.ignores.push(...listEntries(source, match.index + match[0].length).entries);
    }
  }
  if (!test) return counts;
  if (sql) {
    for (const [, planned] of unquoted.matchAll(sqlPlan)) counts.plan += Number(planned);
    counts.pgAssertions = count(sqlAssertion);
    counts.skips = [...unquoted.matchAll(sqlSkip)].map(() => 'skip');
  } else {
    counts.cases = count(jsCase);
    counts.titles = [...code.matchAll(jsTitle)].map(([, , title]) => title);
    countTables(source, counts);
    counts.assertions = count(jsAssertion);
    counts.skips = [...unquoted.matchAll(jsSkip)].map(([, modifier, alias]) => modifier ?? alias);
  }
  return counts;
}

const lowered = [['cases', 'test cases'], ['assertions', 'test assertions'], ['plan', 'pgTAP plan'],
  ['pgAssertions', 'pgTAP assertions']];

function weakenings(before, after) {
  const changes = lowered.filter(([key]) => after[key] < before[key])
    .map(([key, label]) => label + ' ' + before[key] + ' -> ' + after[key]);
  if (!keepsEntries(after.skips, before.skips)) {
    changes.push('skip or focus markers ' + before.skips.length + ' -> ' + after.skips.length);
  }
  if (!keepsEntries(after.ignores, before.ignores)) {
    changes.push('test ignore entries ' + before.ignores.length + ' -> ' + after.ignores.length);
  }
  return changes;
}

function describeCounts(counts) {
  const parts = lowered.filter(([key]) => counts[key]).map(([key, label]) => label + ' ' + counts[key]);
  return parts.length ? ' (' + parts.join(', ') + ')' : '';
}

function keepsEntries(before, after) {
  const remaining = [...after];
  return before.every(title => {
    const index = remaining.indexOf(title);
    return index >= 0 && remaining.splice(index, 1);
  });
}

// Name the file contents each test rule compares. A file that is critical by path needs no content.
function contentPaths(file, policy) {
  const previous = file.status === 'renamed' ? file.previous_filename : file.filename;
  if ([previous, file.filename].some(name => policy.guardLists.includes(name)) ||
    (matchesCriticalPath(policy, previous) && matchesCriticalPath(policy, file.filename))) return {};
  const readable = name => scriptFile.test(name) || (sqlFile.test(name) && isTestPath(policy, name));
  return {
    before: !['added', 'copied'].includes(file.status) && readable(previous) ? previous : undefined,
    after: file.status !== 'removed' && readable(file.filename) ? file.filename : undefined,
  };
}

// Apply the test-removal rules (DELIVERY.md#branching-and-merging) to one file inventory.
function testFindings(files, policy, before, after) {
  const findings = [];
  for (const file of files) {
    const { filename, status } = file;
    const previous = status === 'renamed' ? file.previous_filename : filename;
    const names = status === 'renamed' ? [previous, filename] : [filename];
    const label = names.join(' -> ') + ': ';
    if (names.some(name => policy.guardLists.includes(name))) {
      findings.push({ files: names, detail: label + 'test guard or quarantine list changed' });
      continue;
    }
    const wasTest = !['added', 'copied'].includes(status) && isTestPath(policy, previous);
    const isTest = status !== 'removed' && isTestPath(policy, filename);
    const paths = contentPaths(file, policy);
    const old = measure(previous, paths.before && before.get(paths.before), wasTest);
    const now = measure(filename, paths.after && after.get(paths.after), isTest);
    if (status === 'removed') {
      if (wasTest) findings.push({ files: names, detail: label + 'deleted test file' + describeCounts(old) });
      continue;
    }
    const weakened = weakenings(old, now);
    if (status === 'renamed' && isTest && !wasTest) {
      findings.push({ files: names, detail: label + 'renamed into test paths' + describeCounts(now) });
      continue;
    }
    if (status === 'renamed' && wasTest) {
      // A pure move keeps every case, title and marker at a path the test rules still cover.
      const discovered = policy.discovery.test(filename);
      if (discovered && !weakened.length && keepsEntries(old.titles, now.titles)) continue;
      const kind = discovered ? 'moved test file without all its cases' : 'renamed away from test paths';
      findings.push({ files: names, detail: label + kind + describeCounts(old) +
        (isTest && weakened.length ? ', ' + weakened.join(', ') : '') });
      continue;
    }
    if (weakened.length) findings.push({ files: names, detail: label + weakened.join(', ') });
  }
  return findings;
}

async function collectCommentVerdicts(api, number, identities) {
  const comments = await api.list('/issues/' + number + '/comments');
  const verdicts = [];
  // A larger comment ID breaks ties when GitHub records the same creation timestamp.
  for (const comment of comments.sort((left, right) => right?.id - left?.id)) {
    if (!comment || !numericId(comment.id) || typeof comment.body !== 'string' ||
      !Number.isFinite(Date.parse(comment.created_at))) throw new Error('Invalid PR comment');
    const actorId = comment.user?.id;
    if (!identities.has(actorId)) continue;
    const [line] = comment.body.split(/\r?\n/, 1);
    if (!/^\s*VERDICT\s*:/i.test(line)) continue;

    const match = /^VERDICT: (GO|NO_GO) ([a-f0-9]{40})$/.exec(line);
    const verdict = comment.updated_at !== comment.created_at ? 'EDITED' : match?.[1] ?? 'MALFORMED';
    verdicts.push({ verdict, sha: match?.[2], createdAt: comment.created_at, actorId });
  }
  return verdicts;
}

function reviewedSha(verdicts) {
  const newest = verdicts.sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))[0];
  if (!newest) throw new Error('Missing review verdict');
  if (newest.verdict === 'EDITED') throw new Error('Edited review verdict. Post a new verdict comment.');
  if (newest.verdict === 'NO_GO') throw new Error('Review verdict is NO_GO');
  if (newest.verdict !== 'GO' || !sha.test(newest.sha)) throw new Error('Malformed review verdict');
  return newest.sha;
}

const inventoryStatuses = new Set(['added', 'removed', 'modified', 'renamed', 'copied', 'changed', 'unchanged']);

function inventoryChanges(files, policy) {
  const filenames = new Set();
  const reads = { before: new Set(), after: new Set() };
  for (const file of files) {
    if (!filePath(file?.filename) || !inventoryStatuses.has(file.status) ||
      (file.status === 'renamed' && !filePath(file.previous_filename))) {
      throw new Error('Invalid PR file inventory');
    }
    filenames.add(file.filename);
    if (file.status === 'renamed') filenames.add(file.previous_filename);
    const paths = contentPaths(file, policy);
    if (paths.before) reads.before.add(paths.before);
    if (paths.after) reads.after.add(paths.after);
  }
  const manifests = policy.packageScriptFiles.filter(filename => filenames.has(filename));
  return { files, filenames, reads, manifests, needsTrees: Boolean(manifests.length || reads.before.size || reads.after.size) };
}

function classifyChanges(inventory, policy, objects, beforeCommit, afterCommit) {
  // Path-only callers cannot prove a rename preserved its cases or compare package scripts.
  if (Array.isArray(inventory)) {
    const files = inventory.map(file => typeof file === 'string' ? { filename: file, status: 'modified' } : file);
    const { filenames, manifests } = inventoryChanges(files, policy);
    const critical = new Set([...filenames].filter(name =>
      matchesCriticalPath(policy, name) || policy.guardLists.includes(name)));
    for (const file of files) {
      const names = file.status === 'renamed' ? [file.previous_filename, file.filename] : [file.filename];
      if (['removed', 'renamed'].includes(file.status) && names.some(name => isTestPath(policy, name))) {
        for (const name of names) critical.add(name);
      }
    }
    return { critical: [...critical], manifests };
  }
  const read = (commit, names) => {
    if (!names.size) return new Map();
    const contents = objects.contents(commit, [...names]);
    for (const name of names) {
      const text = contents.get(name);
      if (typeof text !== 'string' || text.includes('\0')) {
        throw new Error('Cannot read text for review verdict: ' + name);
      }
    }
    return contents;
  };
  const findings = testFindings(inventory.files, policy, read(beforeCommit, inventory.reads.before),
    read(afterCommit, inventory.reads.after));
  const flagged = new Set(findings.flatMap(finding => finding.files));
  const critical = [...inventory.filenames].filter(filename => flagged.has(filename) ||
    matchesCriticalPath(policy, filename));
  const changes = { critical, manifests: inventory.manifests, findings };
  addScriptChanges(changes, objects, beforeCommit, afterCommit);
  return changes;
}

function addScriptChanges(changes, objects, beforeCommit, afterCommit) {
  for (const filename of changes.manifests) {
    const before = objects.scripts(beforeCommit, filename);
    const after = objects.scripts(afterCommit, filename);
    if (Object.keys({ ...before, ...after }).some(script => before[script] !== after[script])) {
      changes.critical.push(filename);
    }
  }
}

async function mergeBase(api, base, commit, purpose) {
  const comparison = await api.get('/compare/' + base + '...' + commit + '?per_page=1');
  const found = comparison?.merge_base_commit?.sha;
  if (!sha.test(found)) throw new Error('Cannot verify ' + purpose);
  return found;
}

async function enforce(event, policy, api, objects) {
  if (objects.checkout() !== event.base) throw new Error('Verdict policy checkout does not match event base');
  const endpoint = '/pulls/' + event.number;
  const pr = await api.get(endpoint);
  const head = pr.head?.sha;
  if (pr.number !== event.number || pr.state !== 'open' || !sha.test(head) ||
    (event.eventHead && event.eventHead !== head) || !Number.isInteger(pr.changed_files) ||
    pr.changed_files < 0 || pr.changed_files > 3000) throw new Error('Cannot verify PR head or changed-file count');

  const files = await api.list(endpoint + '/files');
  if (files.length !== pr.changed_files || new Set(files.map(file => file?.filename)).size !== files.length) {
    throw new Error('Incomplete PR file inventory');
  }
  const inventory = inventoryChanges(files, policy);
  let forkPoint;
  if (inventory.needsTrees) {
    // Keep checking the proposed package and test edits against the PR's fork point.
    forkPoint = await mergeBase(api, event.base, head, 'PR merge base for package scripts and tests');
    objects.fetch(forkPoint, head);
  }
  const proposed = classifyChanges(inventory, policy, objects, forkPoint, head);

  // The REST inventory also protects changes that are absent from the tested merge diff.
  const critical = new Set(proposed.critical);
  const findings = new Set(proposed.findings.map(finding => finding.detail));
  let addedScope = false;
  if (event.merge) {
    const merged = inventoryChanges(objects.mergeFiles(event.base, head, event.merge), policy);
    const tested = classifyChanges(merged, policy, objects, event.base, event.merge);
    // A carried verdict can only establish coverage for files in the PR inventory.
    addedScope = tested.critical.some(filename => !critical.has(filename));
    for (const filename of tested.critical) critical.add(filename);
    for (const finding of tested.findings) findings.add(finding.detail);
  }
  // Name each test removal, skip or ignore entry so the reviewer sees what the verdict covers.
  const report = findings.size ? '\nTest changes that need the critical-change review:\n- ' +
    [...findings].join('\n- ') : '';

  if (critical.size) {
    try {
      await requireVerdict(event, policy, api, objects, head, critical, addedScope);
    } catch (error) {
      error.message += report;
      throw error;
    }
  }

  const current = await api.get(endpoint);
  if (current.head?.sha !== head || current.state !== 'open' || current.changed_files !== pr.changed_files) {
    throw new Error('PR changed while reading verdict evidence');
  }
  return (critical.size ? 'Critical-file review verdict accepted' : 'No critical files changed') + report;
}

async function requireVerdict(event, policy, api, objects, head, critical, addedScope) {
  const verdicts = await policy.collectVerdicts(api, event.number, policy.verdictAccountIds);
  const reviewed = reviewedSha(verdicts);
  if (reviewed !== head) {
    if (addedScope) throw new Error('Review verdict is stale for the critical files');
    objects.fetch(reviewed, head);
    let reviewBase;
    // Compare literal tree entries, including adds, deletions and mode changes.
    for (const filename of critical) {
      if (objects.same(reviewed, head, filename)) continue;
      if (!objects.absent(reviewed, filename) || !objects.absent(head, filename)) {
        throw new Error('Review verdict is stale for the critical files');
      }
      // A reviewed deletion stays reviewed only while the target holds the entry the reviewed commit deleted.
      if (!reviewBase) {
        reviewBase = await mergeBase(api, event.base, reviewed, 'review merge base for deleted critical files');
        objects.fetch(reviewBase);
      }
      if (!objects.same(reviewBase, event.base, filename)) {
        throw new Error('Review verdict is stale for the critical files');
      }
    }
  }
}

function checkDocumentedPaths(docs, policy) {
  const critical = docs.split(/^## /m).find(section => section.startsWith('Critical changes ('));
  assert.ok(critical, 'Missing AGENTS.md critical changes section');
  const [rules, exclusions] = critical.split(/^\*\*Not critical on their own\.\*\*/m);
  assert.ok(exclusions !== undefined, 'Missing AGENTS.md critical changes exclusions');
  const documented = [...rules.matchAll(/`(\/?[\w.-]+(?:\/[\w.-]+)*\/?)`/g)]
    .map(([, filename]) => filename.replace(/^\//, ''));
  assert.ok(documented.length > 0, 'Missing AGENTS.md critical path references');
  const unmapped = documented.filter(filename =>
    !matchesCriticalPath(policy, filename) && !policy.packageScriptFiles.includes(filename));
  assert.deepEqual(unmapped, [], 'Unmapped critical path references in AGENTS.md: ' + unmapped.join(', '));
}

function checkPolicyPaths(policy, files) {
  const unmatched = [...policy.patterns, ...policy.packageScriptFiles, ...policy.guardLists].filter(pattern =>
    !files.some(filename => matchesPattern(pattern, filename)));
  assert.deepEqual(unmatched, [], 'Critical policy paths absent from the candidate tree: ' + unmatched.join(', '));
}

function treeInventory(git, base, head) {
  const fields = git(['diff', '--no-ext-diff', '--no-textconv', '--name-status', '-z', '-M', base, head, '--']).split('\0');
  if (fields.pop() !== '') throw new Error('Incomplete tree diff');
  const files = [];
  const statuses = { A: 'added', D: 'removed', M: 'modified', T: 'modified' };
  for (let i = 0; i < fields.length;) {
    const status = fields[i++];
    const filename = fields[i++];
    if (!filePath(filename)) throw new Error('Incomplete tree diff');
    if (/^R(?:[0-9]{1,2}|100)$/.test(status)) {
      const renamed = fields[i++];
      if (!filePath(renamed)) throw new Error('Incomplete rename in tree diff');
      files.push({ filename: renamed, previous_filename: filename, status: 'renamed' });
    } else {
      assert.ok(Object.hasOwn(statuses, status), 'Unexpected Git diff status: ' + status);
      files.push({ filename, status: statuses[status] });
    }
  }
  return files;
}

async function checkVerdicts(temp) {
  const source = path.join(temp, 'source');
  const checkout = path.join(temp, 'checkout');
  mkdirSync(source);
  const git = args => gitAt(source, args, 'utf8');
  git(['init', '--template=', '--object-format=sha1', '--initial-branch=base']);
  git(['config', 'user.name', 'Synthetic fixture']);
  git(['config', 'user.email', 'fixture@example.invalid']);
  git(['config', 'commit.gpgsign', 'false']);
  const criticalFile = 'scripts/deploy/run.sh';
  const renameFile = 'scripts/deploy/rename.sh';
  const scopeFile = 'scripts/deploy/scope.sh';
  const testFile = 'tests/fixture.test.js';
  const mockFile = 'apps/example/src/__mocks__/fixture.js';
  const casesFile = 'tests/cases.test.js';
  const guardFile = 'config/ci/quarantine.json';
  const write = (filename, content) => writeFileSync(path.join(source, filename), content);
  const stage = (filename, content) => {
    write(filename, content);
    git(['add', '--', filename]);
  };
  const commit = message => {
    git(['commit', '-m', message]);
    return git(['rev-parse', 'HEAD']).trim();
  };
  mkdirSync(path.join(source, 'scripts/deploy'), { recursive: true });
  mkdirSync(path.join(source, 'tests'));
  stage(criticalFile, 'base\n');
  stage(renameFile, 'synthetic rename source\n');
  stage(scopeFile, 'scope\n');
  stage(testFile, 'synthetic test\n');
  stage('note.txt', 'synthetic rename source outside the tests\n');
  mkdirSync(path.dirname(path.join(source, mockFile)), { recursive: true });
  stage(mockFile, 'synthetic test double\n');
  stage('package.json', '{}\n');
  stage(casesFile, "test('first case', () => {});\ntest('second case', () => {});\n");
  mkdirSync(path.join(source, 'config/ci'), { recursive: true });
  stage(guardFile, '[]\n');
  const base = commit('Fixture base');
  git(['switch', '--detach', base]);
  stage(criticalFile, 'reviewed\n');
  const old = commit('Reviewed critical edit');
  git(['branch', 'reviewed', old]);

  function buildCase(name, edit, parent = old) {
    git(['switch', '--detach', parent]);
    edit();
    const head = commit(name);
    git(['branch', name, head]);
    return { head, files: treeInventory(git, base, head) };
  }
  const unchanged = buildCase('unchanged', () => stage('note.md', 'synthetic note\n'));
  const added = buildCase('added', () => stage('scripts/deploy/added.sh', 'synthetic addition\n'));
  const removed = buildCase('removed', () => git(['rm', '--', criticalFile]));
  const missingInBoth = buildCase('after-removal', () => stage('note.md', 'synthetic note\n'), removed.head);
  const modeChanged = buildCase('mode-change', () => {
    chmodSync(path.join(source, criticalFile), 0o755);
    git(['update-index', '--chmod=+x', '--', criticalFile]);
  });
  const renamed = buildCase('renamed', () => git(['mv', '--', renameFile, 'moved.sh']));
  const testRemoved = buildCase('test-removed', () => git(['rm', '--', testFile]), base);
  const testRenamed = buildCase('test-renamed', () => git(['mv', '--', testFile, 'moved-test.js']), base);
  const testRenamedIn = buildCase('test-renamed-in', () => git(['mv', '--', 'note.txt', 'tests/moved.txt']), base);
  const testEdited = buildCase('test-edited', () => stage(testFile, 'updated synthetic test\n'), base);
  const mockRemoved = buildCase('mock-removed', () => git(['rm', '--', mockFile]), base);
  const mockEdited = buildCase('mock-edited', () => stage(mockFile, 'updated test double\n'), base);
  const scopeChanged = buildCase('scope-change', () => stage(scopeFile, 'scope expanded\n'));
  const nonCritical = buildCase('non-critical', () => stage('note.md', 'synthetic note\n'), base);
  const manifestOnly = buildCase('manifest-metadata', () => stage('package.json', '{"private":true}\n'), base);
  const manifestScripts = buildCase('manifest-scripts', () => stage('package.json', '{"scripts":{"lint":"check"}}\n'), base);
  const casesLowered = buildCase('cases-lowered', () => stage(casesFile, "test('first case', () => {});\n"), base);
  const casesMoved = buildCase('cases-moved', () => {
    mkdirSync(path.join(source, 'tests/moved'), { recursive: true });
    git(['mv', '--', casesFile, 'tests/moved/cases.test.js']);
  }, base);
  const guardEdited = buildCase('guard-edited', () => stage(guardFile, '[{"file":"tests/cases.test.js"}]\n'), base);
  assert.ok(renamed.files.some(file => file.status === 'renamed' && file.previous_filename === renameFile),
    'Git fixture must report a rename out of the critical paths');
  assert.throws(() => treeInventory(() => 'M\0tests/cases.test.js', base, old), /Incomplete tree diff/);
  assert.throws(() => treeInventory(() => 'R100\0tests/cases.test.js\0', base, old), /Incomplete rename/);
  assert.throws(() => treeInventory(() => 'U\0tests/cases.test.js\0', base, old), /Unexpected Git diff status/);
  assert.ok(!unchanged.files.some(file => file.filename === scopeFile) &&
    scopeChanged.files.some(file => file.filename === scopeFile), 'Git fixture must expand the reviewed scope');
  assert.equal(git(['rev-parse', old + ':' + criticalFile]), git(['rev-parse', modeChanged.head + ':' + criticalFile]),
    'Mode-only change must preserve the blob ID');

  gitAt(temp, ['clone', '--no-local', '--depth=1', '--single-branch', '--branch', 'base', source, checkout]);
  const objects = gitObjects(checkout);
  const head = unchanged.head;
  const event = readEvent('pull_request', { pull_request: { number: 17, base: { sha: base }, head: { sha: head } } });
  const groupEvent = readEvent('merge_group', { merge_group: {
    base_sha: base, head_ref: 'refs/heads/gh-readonly-queue/main/pr-17-' + old,
  } });
  assert.deepEqual(groupEvent, { number: event.number, base });
  assert.throws(() => readEvent('merge_group', { merge_group: { base_sha: base, head_ref: 'refs/heads/main' } }),
    /Cannot identify PR/);

  const config = {
    paths: { production: ['scripts/deploy/**'] },
    packageScriptFiles: ['package.json'],
    testRules: { discovery: '\\.test\\.js$', testPaths: ['(?:^|/)(?:tests|__mocks__)/', '\\.(?:test|spec)\\.[^/.]+$'], guardLists: [guardFile] },
    verdictAccountIds: [11],
    verdictSource: 'comments',
  };
  const policy = readPolicy(config);
  assert.throws(() => readPolicy({ ...config, verdictSource: 'unknown' }), /Invalid critical-path policy/);
  assert.throws(() => readPolicy({ ...config, testRules: { ...config.testRules, guardLists: [] } }),
    /Invalid critical-path policy/);
  const docs = '## Critical changes (fixture)\nRecognize `scripts/deploy/`.\n**Not critical on their own.**';
  checkDocumentedPaths(docs, policy);
  assert.throws(() => checkDocumentedPaths(docs, { ...policy, patterns: ['.github/workflows/**'] }),
    /Unmapped critical path references in AGENTS\.md: scripts\/deploy\//);
  checkPolicyPaths({ ...policy, patterns: ['scripts/deploy/**', criticalFile] }, objects.files());
  assert.throws(() => checkPolicyPaths({ ...policy, patterns: ['scripts/deploy/typo.sh'] }, objects.files()),
    /Critical policy paths absent from the candidate tree: scripts\/deploy\/typo\.sh/);
  assert.throws(() => checkPolicyPaths({ ...policy, patterns: ['scripts/empty/**'] }, objects.files()),
    /Critical policy paths absent from the candidate tree: scripts\/empty\/\*\*/);
  assert.throws(() => checkPolicyPaths({ ...policy, guardLists: ['config/ci/missing.json'] }, objects.files()),
    /Critical policy paths absent from the candidate tree: config\/ci\/missing\.json/);
  let nextId = 0;
  const earlier = '2026-01-01T00:00:00Z';
  const later = '2026-01-02T00:00:00Z';
  const comment = (body, author = 11, created = earlier, updated = created) => ({
    id: ++nextId, body, user: { id: author }, created_at: created, updated_at: updated,
  });
  async function check({ comments = [], candidate = unchanged, changedFiles = candidate.files.length,
    secondHead = candidate.head, state = 'open', request = { ...event, eventHead: candidate.head },
    comparison, routes = [] } = {}) {
    const { number } = event;
    const endpoint = '/pulls/' + number;
    // The helper compares the target with the PR head or with a commit named by a verdict.
    const comparable = [candidate.head, ...comments.map(item => /^VERDICT: GO ([a-f0-9]{40})/.exec(item.body)?.[1])];
    let reads = 0;
    const api = {
      get: async route => {
        if (route.startsWith('/compare/')) {
          routes.push(route);
          const right = comparable.find(commit =>
            commit && route === '/compare/' + request.base + '...' + commit + '?per_page=1');
          assert.ok(right, 'Unexpected compare route: ' + route);
          return comparison ?? { merge_base_commit: { sha: git(['merge-base', request.base, right]).trim() } };
        }
        assert.equal(route, endpoint);
        const currentHead = reads++ ? secondHead : candidate.head;
        return { number, state, head: { sha: currentHead }, changed_files: changedFiles };
      },
      list: async route => {
        if (route === endpoint + '/files') return candidate.files;
        assert.equal(route, '/issues/' + number + '/comments');
        return comments;
      },
    };
    return enforce(request, policy, api, objects);
  }

  await assert.rejects(check(), /Missing review verdict/);
  await assert.rejects(check({ comments: [comment('VERDICT: GO ' + head), comment('VERDICT: NO_GO ' + head)] }), /NO_GO/);
  const laterNoGo = comment('VERDICT: NO_GO ' + head, 11, later);
  const earlierGo = comment('VERDICT: GO ' + head);
  await assert.rejects(check({ comments: [earlierGo, laterNoGo] }), /NO_GO/);
  const editedGo = comment('VERDICT: GO ' + head, 11, earlier, later);
  await assert.rejects(check({ comments: [earlierGo, editedGo] }), /Post a new verdict comment/);
  assert.match(await check({ comments: [editedGo, comment('VERDICT: GO ' + head, 11, later)] }), /accepted/);
  const reviewed = [comment('VERDICT: GO ' + old)];
  assert.match(await check({ comments: reviewed }), /accepted/, 'unchanged critical entry');
  for (const [name, candidate] of Object.entries({ added, removed, modeChanged, renamed, scopeChanged })) {
    await assert.rejects(check({ candidate, comments: reviewed }), /stale/, name);
  }
  const reviewedRemoval = [comment('VERDICT: GO ' + removed.head)];
  assert.match(await check({ candidate: removed, comments: reviewedRemoval }), /accepted/);
  assert.match(await check({ candidate: missingInBoth, comments: reviewedRemoval }), /accepted/,
    'A reviewed deletion carries forward while the target keeps the deleted entry');
  const unchangedRoutes = [];
  await check({ comments: reviewed, routes: unchangedRoutes });
  assert.deepEqual(unchangedRoutes, [], 'Only a deleted critical file reads the review merge base');
  await assert.rejects(check({ candidate: testRemoved }), /Missing review verdict/);
  await assert.rejects(check({ candidate: testRenamed }), /Missing review verdict/);
  await assert.rejects(check({ candidate: testRenamedIn }), /Missing review verdict/);
  await assert.rejects(check({ candidate: testRenamed, comments: [comment('VERDICT: GO ' + testRemoved.head)] }), /stale/);
  assert.match(await check({ candidate: testEdited }), /No critical/);
  await assert.rejects(check({ candidate: mockRemoved }), /Missing review verdict/);
  assert.match(await check({ candidate: mockEdited }), /No critical/);
  await assert.rejects(check({ candidate: casesLowered }),
    /Missing review verdict\n.*\n- tests\/cases\.test\.js: test cases 2 -> 1$/);
  assert.match(await check({ candidate: casesLowered, comments: [comment('VERDICT: GO ' + casesLowered.head)] }),
    /^Critical-file review verdict accepted\n.*\n- tests\/cases\.test\.js: test cases 2 -> 1$/);
  assert.ok(casesMoved.files.some(file => file.status === 'renamed' && file.previous_filename === casesFile),
    'Git fixture must report the test file move as a rename');
  assert.equal(await check({ candidate: casesMoved }), 'No critical files changed', 'A pure test move stays non-critical');
  await assert.rejects(check({ candidate: guardEdited }),
    /Missing review verdict\n.*\n- config\/ci\/quarantine\.json: test guard or quarantine list changed$/);
  await assert.rejects(check({ comments: [comment('VERDICT: GO ' + head), comment('VERDICT: GO abc')] }), /Malformed/);
  assert.match(await check({ comments: [comment('VERDICT: GO ' + head + '\r\nVERDICT: NO_GO ' + head)] }), /accepted/);
  const laterLine = comment('Review notes\nVERDICT: NO_GO ' + head, 11, later);
  await assert.rejects(check({ comments: [laterLine] }), /Missing review verdict/);
  assert.match(await check({ comments: [earlierGo, laterLine] }), /accepted/);
  await assert.rejects(check({ comments: [comment('VERDICT: GO ' + head, 12)] }), /Missing/);
  const brokenApi = githubClient('example/repo', String(11), async () => ({ ok: false, status: 503 }));
  await assert.rejects(enforce(event, policy, brokenApi, objects), /HTTP 503/);
  const commentsEndpoint = '/issues/17/comments';
  const commentsUrl = 'https://api.github.com/repos/example/repo' + commentsEndpoint + '?per_page=100&page=';
  const pages = firstPage => githubClient('example/repo', String(11), async url => {
    if (url === commentsUrl + '1') {
      return new Response(JSON.stringify(firstPage), { headers: { link: '<' + commentsUrl + '2>; rel="next"' } });
    }
    assert.equal(url, commentsUrl + '2');
    return new Response(JSON.stringify([laterNoGo]));
  });
  const firstPage = [earlierGo, ...Array.from({ length: 99 }, () => comment('Note', 12))];
  await assert.rejects(check({ comments: await pages(firstPage).list(commentsEndpoint) }), /NO_GO/);
  await assert.rejects(pages([earlierGo]).list(commentsEndpoint), /Incomplete GitHub API page/);
  assert.match(await check({ comments: [comment('VERDICT: GO ' + head)] }), /accepted/);
  await assert.rejects(check({ request: groupEvent }), /Missing review verdict/);
  assert.match(await check({ request: groupEvent, comments: [comment('VERDICT: GO ' + head)] }), /accepted/);
  assert.match(await check({ candidate: nonCritical }), /No critical/);
  await assert.rejects(check({ request: { ...event, eventHead: old } }), /Cannot verify PR head/);
  await assert.rejects(check({ state: 'closed' }), /Cannot verify PR head/);
  await assert.rejects(check({ changedFiles: unchanged.files.length + 1 }), /Incomplete/);
  await assert.rejects(check({ changedFiles: 3001 }), /Cannot verify PR head or changed-file count/);
  await assert.rejects(check({ comments: [comment('VERDICT: GO ' + head)], secondHead: old }), /PR changed/);
  assert.match(await check({ candidate: manifestOnly }), /No critical/);
  await assert.rejects(check({ candidate: manifestScripts }), /Missing/);
  const manifestRoutes = [];
  await assert.rejects(check({ candidate: manifestScripts, routes: manifestRoutes }), /Missing/);
  assert.deepEqual(manifestRoutes, ['/compare/' + base + '...' + manifestScripts.head + '?per_page=1'],
    'Package scripts compare the event base with the PR head');

  const advanced = buildCase('advanced-target', () => {
    stage(criticalFile, 'reviewed\n');
    stage('package.json', '{"scripts":{"lint":"target-check"}}\n');
  }, base);
  git(['switch', '--detach', advanced.head]);
  git(['merge', '--no-ff', '-m', 'Tested PR merge', nonCritical.head]);
  const tested = git(['rev-parse', 'HEAD']).trim();
  git(['branch', 'tested', tested]);

  function pinnedMerge(name, tree, prHead) {
    const merge = git(['commit-tree', tree + '^{tree}', '-p', advanced.head, '-p', prHead, '-m', name]).trim();
    git(['branch', name, merge]);
    return merge;
  }

  const testedEdit = buildCase('tested-edit', () => stage(criticalFile, 'effective critical edit\n'), tested);
  const testedScripts = buildCase('tested-scripts',
    () => stage('package.json', '{"scripts":{"lint":"merge-check"}}\n'), tested);
  const testedTestRemoval = buildCase('tested-test-removal', () => git(['rm', '--', testFile]), tested);
  const testedCasesLowered = buildCase('tested-cases-lowered',
    () => stage(casesFile, "test('second case', () => {});\n"), tested);
  const pinned = merge => ({ ...event, base: advanced.head, eventHead: nonCritical.head, merge });

  objects.fetch(advanced.head);
  gitAt(checkout, ['checkout', '--detach', advanced.head], 'utf8');
  assert.match(await check({ candidate: nonCritical, request: pinned(tested) }), /No critical/,
    'A critical edit already on the pinned target is outside the tested diff');
  await assert.rejects(check({ candidate: nonCritical, request: { ...pinned(tested), base } }),
    /checkout does not match event base/);
  await assert.rejects(check({ candidate: nonCritical, request: pinned(advanced.head) }),
    /Verdict merge parents do not match/);
  await assert.rejects(check({ candidate: nonCritical, request: pinned(pinnedMerge('wrong-head', tested, old)) }),
    /Verdict merge parents do not match/);

  for (const [name, tree] of Object.entries({ testedEdit, testedScripts, testedTestRemoval, testedCasesLowered })) {
    const request = pinned(pinnedMerge(name, tree.head, nonCritical.head));
    await assert.rejects(check({ candidate: nonCritical, request }), /Missing review verdict/, name);
    await assert.rejects(check({ candidate: nonCritical, request, comments: reviewed }), /stale/, name);
    assert.match(await check({ candidate: nonCritical, request, comments: [comment('VERDICT: GO ' + nonCritical.head)] }),
      /accepted/, name);
  }

  const proposedOnly = { head: old, files: treeInventory(git, base, old) };
  const request = { ...pinned(pinnedMerge('already-on-target', advanced.head, old)), eventHead: old };
  await assert.rejects(check({ candidate: proposedOnly, request }), /Missing review verdict/,
    'The REST inventory still protects a proposed critical edit that is absent from the tested diff');

  // A reviewed deletion followed by a merge from the target (#2119).
  const targetAddedFile = 'scripts/deploy/target-added.sh';
  const deletion = buildCase('pr-deletion', () => git(['rm', '--', criticalFile]), base);
  const otherReview = buildCase('pr-other-critical', () => stage(scopeFile, 'other reviewed edit\n'), base);
  const targetNote = buildCase('target-note', () => stage('target.md', 'synthetic target note\n'), base).head;
  const targetAdd = buildCase('target-add', () => stage(targetAddedFile, 'synthetic target addition\n'), base).head;
  const targetEdit = buildCase('target-edit', () => stage(criticalFile, 'target edit\n'), base).head;
  function fromTarget(name, target, prHead, resolve = () => {}) {
    git(['switch', '--detach', prHead]);
    try {
      git(['merge', '--no-ff', '--no-commit', target]);
    } catch {
      // The modify/delete fixture conflicts. Its resolver keeps the PR's deletion.
    }
    resolve();
    git(['commit', '--no-edit', '-m', name]);
    const head = git(['rev-parse', 'HEAD']).trim();
    git(['branch', name, head]);
    return { head, files: treeInventory(git, target, head) };
  }
  function onTarget(target, candidate) {
    const merge = git(['commit-tree', candidate.head + '^{tree}', '-p', target, '-p', candidate.head,
      '-m', 'Tested target merge']).trim();
    git(['branch', 'tested-' + candidate.head, merge]);
    objects.fetch(target);
    gitAt(checkout, ['checkout', '--detach', target], 'utf8');
    return {
      pr: { ...event, base: target, eventHead: candidate.head, merge },
      group: readEvent('merge_group', { merge_group: {
        base_sha: target, head_ref: 'refs/heads/gh-readonly-queue/main/pr-17-' + candidate.head,
      } }),
    };
  }
  const reviewedDeletion = [comment('VERDICT: GO ' + deletion.head)];

  const kept = fromTarget('kept-deletion', targetNote, deletion.head);
  const keptRequests = onTarget(targetNote, kept);
  assert.ok(kept.files.some(file => file.filename === criticalFile && file.status === 'removed'),
    'Git fixture must keep the reviewed deletion after merging the target');
  for (const [kind, request] of Object.entries(keptRequests)) {
    await assert.rejects(check({ candidate: kept, request }), /Missing review verdict/, kind);
    const routes = [];
    assert.match(await check({ candidate: kept, request, comments: reviewedDeletion, routes }), /accepted/, kind);
    assert.deepEqual(routes, ['/compare/' + targetNote + '...' + deletion.head + '?per_page=1'], kind);
    for (const comparison of [{}, { merge_base_commit: null }, { merge_base_commit: { sha: 'abc' } }]) {
      await assert.rejects(check({ candidate: kept, request, comments: reviewedDeletion, comparison }),
        /Cannot verify review merge base for deleted critical files/, kind);
    }
  }

  const readded = buildCase('readded', () => stage(criticalFile, 'readded\n'), kept.head);
  const readdedFiles = { head: readded.head, files: treeInventory(git, targetNote, readded.head) };
  await assert.rejects(check({ candidate: readdedFiles, request: onTarget(targetNote, readdedFiles).pr,
    comments: reviewedDeletion }), /stale/, 'A re-added critical file needs a new verdict');

  // Attack 1: the target adds a critical file after the reviewed commit and a later PR commit deletes it.
  const mergedAdd = fromTarget('merged-target-add', targetAdd, otherReview.head);
  const deletedAdd = buildCase('deleted-target-add', () => git(['rm', '--', targetAddedFile]), mergedAdd.head);
  const deletedAddFiles = { head: deletedAdd.head, files: treeInventory(git, targetAdd, deletedAdd.head) };
  assert.ok(deletedAddFiles.files.some(file => file.filename === targetAddedFile && file.status === 'removed'),
    'Git fixture must delete the critical file the target added');
  for (const [kind, request] of Object.entries(onTarget(targetAdd, deletedAddFiles))) {
    await assert.rejects(check({ candidate: deletedAddFiles, request,
      comments: [comment('VERDICT: GO ' + otherReview.head)] }), /stale/, 'target-added file ' + kind);
    assert.match(await check({ candidate: deletedAddFiles, request,
      comments: [comment('VERDICT: GO ' + deletedAdd.head)] }), /accepted/, kind);
  }

  // Attack 2: the target edits the file after the reviewed deletion and the PR merge keeps the deletion.
  const keptOverEdit = fromTarget('kept-over-target-edit', targetEdit, deletion.head,
    () => git(['rm', '--quiet', '--', criticalFile]));
  assert.ok(keptOverEdit.files.some(file => file.filename === criticalFile && file.status === 'removed') &&
    git(['rev-parse', base + ':' + criticalFile]) !== git(['rev-parse', targetEdit + ':' + criticalFile]),
  'Git fixture must delete the target edit, not the reviewed entry');
  for (const [kind, request] of Object.entries(onTarget(targetEdit, keptOverEdit))) {
    await assert.rejects(check({ candidate: keptOverEdit, request, comments: reviewedDeletion }), /stale/,
      'target-edited file ' + kind);
    assert.match(await check({ candidate: keptOverEdit, request,
      comments: [comment('VERDICT: GO ' + keptOverEdit.head)] }), /accepted/, kind);
  }
}

async function selfCheck(root, policy) {
  checkDocumentedPaths(readFileSync(path.join(root, 'AGENTS.md'), 'utf8'), policy);
  checkPolicyPaths(policy, gitObjects(root).files());
  const temp = mkdtempSync(path.join(tmpdir(), 'review-verdict-'));
  try {
    await checkVerdicts(temp);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  console.log('Review verdict self-checks passed');
}

async function main(env) {
  const root = path.resolve(__dirname, '../..');
  const policy = readPolicy(JSON.parse(readFileSync(path.join(root, 'config/ci/critical-paths.json'), 'utf8')));
  if (process.argv[2] === '--self-check') return selfCheck(root, policy);
  const event = readEvent(env.GITHUB_EVENT_NAME, JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')));
  if (env.GITHUB_EVENT_NAME === 'pull_request') {
    if (!sha.test(env.GITHUB_SHA)) throw new Error('Cannot identify tested PR merge SHA');
    event.merge = env.GITHUB_SHA;
  }
  console.log(await enforce(event, policy, githubClient(env.GITHUB_REPOSITORY, env.GITHUB_TOKEN), gitObjects(root)));
}

if (require.main === module) {
  main(process.env).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { classifyChanges, inventoryChanges, enforce, matchesCriticalPath, readPolicy };
