'use strict';
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const PR_TITLE_MAX = 70;
const PR_FIELDS = ['What', 'Why', 'Test', 'Changelog'];
// Only dependency-update bots are exempt; publishing apps must obey the PR metadata contract.
const PR_EXEMPT_AUTHORS = new Set([
  'app/dependabot',
  'app/renovate',
  'dependabot[bot]',
  'renovate[bot]',
]);

const PR_HTML_TAG_RE = /<\/?[A-Za-z][A-Za-z0-9-]*(?:\s+[^<>]*)?\s*\/?>/g;
const PR_MD_LINK_RE = /!?\[([^\]]*)\](?:\((?:[^()\n]*|\([^()\n]*\))*\)|\[[^\]]*\])/g;
const PR_ORDERED_LIST_PREFIX_RE = /^\d+[.)](?:\s+|$)/;
const PR_LIST_MARKER_RE = /^(?:[-*+]|\d+[.)])[ \t]+/;
const PR_BLOCKQUOTE_PREFIX_RE = /^(?: {0,3}>[ \t]?)+/;
const PR_NON_HEADING_CONTAINER_RE = /^(?:(?:>\s*)+|(?:(?:[-*+]|\d+[.)])\s+))+/;
const PR_FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const PR_HEADING_RE = /^#{1,6}(?:\s|$)/;
const PR_MD_RULE_RE = /^(?:[-*_]\s*){3,}$/;
const PR_MD_PREFIX_RE = /^(?:(?:>\s*)+|(?:(?:#{1,6}|[-*+]|\d+[.)])\s+))+/;
const PR_FIELD_LINE_RE = /^(?:(\*{1,3}|_{1,3})(What|Why|Test|Changelog)(?:\1:|:\1?)|(What|Why|Test|Changelog):)(.*)$/;
const PR_LINK_NO_ISSUE_RE = /^(?:(\*{1,3}|_{1,3})no issue(?:\1:|:\1?)|no issue:)(.*)$/i;
const PR_LINK_ISSUE_NUM = '[1-9]\\d*';
const PR_LINK_ISSUE_BOUNDARY = '(?=$|[\\s,;:)\\]]|\\.(?=$|[\\s)\\]]))';
const PR_LINK_ISSUE_RE = new RegExp(
  '^(?:(\\*\\*\\*|\\*\\*|\\*|___|__|_)(\\*\\*\\*|\\*\\*|\\*|___|__|_)?)?(?:closes|refs)\\s+'
  + `(?:[\\w.-]+\\/[\\w.-]+)?#${PR_LINK_ISSUE_NUM}`
  + `(?:\\.?(\\*\\*\\*|\\*\\*|\\*|___|__|_)(\\*\\*\\*|\\*\\*|\\*|___|__|_)?)?${PR_LINK_ISSUE_BOUNDARY}`,
  'i',
);
const PR_TITLE_STATUS_WORDS = '(?:wip|draft|do\\s+not\\s+merge|dnm|todo|blocked|in\\s+progress)';
const PR_TITLE_STATUS_TAG = new RegExp(
  `^(?:[\\[(]${PR_TITLE_STATUS_WORDS}[\\])](?:\\s*[:\\-\u2013\u2014])?\\s*`
  + `|${PR_TITLE_STATUS_WORDS}\\s*(?::|[\\-\u2013\u2014]\\s+)`
  + `|${PR_TITLE_STATUS_WORDS}$)`
  + `|(?:[\\[(]${PR_TITLE_STATUS_WORDS}[\\])]|(?:\\s+[\\-\u2013\u2014|/]\\s+|\\s*:\\s*)${PR_TITLE_STATUS_WORDS})$`,
  'i',
);
const PR_TITLE_LINE_BREAK = /[\r\n\v\f\x85\u2028\u2029]/;
const PR_TITLE_ISO_DATE = /\b\d{4}-\d{2}-\d{2}\b/;
const UNICODE_ALNUM = /[\p{L}\p{N}]/u;

const NAMED_HTML_ENTITIES = new Map([
  ['nbsp', '\u00A0'],
  ['ensp', '\u2002'],
  ['emsp', '\u2003'],
  ['thinsp', '\u2009'],
  ['zwnj', '\u200C'],
  ['zwj', '\u200D'],
  ['shy', '\u00AD'],
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
  ['mdash', '\u2014'],
  ['ndash', '\u2013'],
  ['hellip', '\u2026'],
  ['bull', '\u2022'],
  ['middot', '\u00B7'],
  ['laquo', '\u00AB'],
  ['raquo', '\u00BB'],
  ['lsquo', '\u2018'],
  ['rsquo', '\u2019'],
  ['ldquo', '\u201C'],
  ['rdquo', '\u201D'],
  ['copy', '\u00A9'],
  ['reg', '\u00AE'],
  ['trade', '\u2122'],
  ['times', '\u00D7'],
  ['divide', '\u00F7'],
  ['plusmn', '\u00B1'],
  ['minus', '\u2212'],
]);

function unescapeHtmlEntities(text) {
  return text.replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|([A-Za-z][A-Za-z0-9]+));/g, (match, dec, hex, named) => {
    if (dec !== undefined || hex !== undefined) {
      const codePoint = parseInt(dec ?? hex, dec !== undefined ? 10 : 16);
      if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff ||
        (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
        return '\uFFFD';
      }
      return String.fromCodePoint(codePoint);
    }
    return NAMED_HTML_ENTITIES.get(named.toLowerCase()) ?? match;
  });
}

function isExemptAuthor(author) {
  return typeof author === 'string' && PR_EXEMPT_AUTHORS.has(author.trim().toLowerCase());
}

function indexLineBackticks(text, start) {
  const runs = new Map();
  let i = start;
  const n = text.length;
  while (i < n && text[i] !== '\r' && text[i] !== '\n') {
    if (text[i] === '`') {
      let j = i;
      while (j < n && text[j] === '`') j += 1;
      const len = j - i;
      if (!runs.has(len)) runs.set(len, []);
      runs.get(len).push([i, j]);
      i = j;
    } else {
      i += 1;
    }
  }
  return { runs, lineEnd: i };
}

function stripCommentsLinear(text) {
  const out = [];
  let i = 0;
  const n = text.length;
  let lineRuns = null;
  let linePos = null;
  let lineEnd = -1;

  while (i < n) {
    const ch = text[i];
    if (ch === '\\') {
      if (out.length && out[out.length - 1] === '\\') {
        out[out.length - 1] = '\\\\';
      } else {
        out.push('\\');
      }
      i += 1;
      continue;
    }
    if (ch === '`') {
      if (out.length && out[out.length - 1] === '\\') {
        out[out.length - 1] = '\\`';
        i += 1;
        continue;
      }
      let j = i;
      while (j < n && text[j] === '`') j += 1;
      const ticks = j - i;
      if (i >= lineEnd) {
        const indexed = indexLineBackticks(text, i);
        lineRuns = indexed.runs;
        lineEnd = indexed.lineEnd;
        linePos = new Map();
      }
      const bucket = lineRuns.get(ticks);
      let closeEnd = -1;
      if (bucket) {
        let pos = linePos.get(ticks) ?? 0;
        while (pos < bucket.length && bucket[pos][0] < j) pos += 1;
        linePos.set(ticks, pos);
        if (pos < bucket.length) closeEnd = bucket[pos][1];
      }
      if (closeEnd !== -1) {
        out.push(text.slice(i, closeEnd));
        i = closeEnd;
        continue;
      }
      out.push(text.slice(i, j));
      i = j;
      continue;
    }
    if (text.startsWith('<!--', i)) {
      let end = text.indexOf('-->', i + 4);
      if (end === -1) return { text: out.join(''), openedUnclosed: true };
      i = end + 3;
      while (i < n) {
        if (out.length >= 3 && out[out.length - 3] === '<' && out[out.length - 2] === '!' &&
          out[out.length - 1] === '-' && text.startsWith('-', i)) {
          out.length -= 3;
          i += 1;
        } else if (out.length >= 2 && out[out.length - 2] === '<' && out[out.length - 1] === '!' &&
          text.startsWith('--', i)) {
          out.length -= 2;
          i += 2;
        } else if (out.length >= 1 && out[out.length - 1] === '<' && text.startsWith('!--', i)) {
          out.pop();
          i += 3;
        } else {
          break;
        }
        end = text.indexOf('-->', i);
        if (end === -1) return { text: out.join(''), openedUnclosed: true };
        i = end + 3;
      }
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return { text: out.join(''), openedUnclosed: false };
}

function stripHtmlComments(text) {
  if (typeof text !== 'string' || !text) return '';
  let cur = text;
  while (cur.includes('<!--')) {
    const { text: nxt } = stripCommentsLinear(cur);
    if (nxt === cur) break;
    cur = nxt;
  }
  return cur;
}

function stripMdContainerPrefixes(text) {
  if (typeof text !== 'string') return '';
  let cur = text.trim();
  while (cur) {
    const nxt = cur.replace(PR_MD_PREFIX_RE, '').trim();
    if (nxt === cur) break;
    cur = nxt;
  }
  return cur;
}

function isFenceOpener(text) {
  if (typeof text !== 'string') return false;
  const match = PR_FENCE_OPEN_RE.exec(text);
  if (!match) return false;
  const [, fence, info] = match;
  return fence[0] === '~' || !info.includes('`');
}

function advanceColumns(cols, text) {
  let c = cols;
  for (const ch of text) {
    c += ch === '\t' ? 4 - (c % 4) : 1;
  }
  return c;
}

function splitLeadingIndent(line, startCol = 0) {
  let cols = startCol;
  for (let idx = 0; idx < line.length; idx += 1) {
    const ch = line[idx];
    if (ch === ' ') {
      cols += 1;
    } else if (ch === '\t') {
      cols += 4 - (cols % 4);
    } else {
      return { wsCols: cols - startCol, rest: line.slice(idx) };
    }
  }
  return { wsCols: cols - startCol, rest: '' };
}

function matchFenceOpen(line) {
  let quoteDepth = 0;
  let cols = 0;
  let rest = line;
  while (true) {
    const bq = PR_BLOCKQUOTE_PREFIX_RE.exec(rest);
    if (bq) {
      for (const ch of bq[0]) {
        if (ch === '>') quoteDepth += 1;
      }
      rest = rest.slice(bq[0].length);
      cols = 0;
      continue;
    }
    const { wsCols, rest: afterWs } = splitLeadingIndent(rest, cols);
    const mList = PR_LIST_MARKER_RE.exec(afterWs);
    if (mList) {
      cols = advanceColumns(cols + wsCols, mList[0]);
      rest = afterWs.slice(mList[0].length);
      continue;
    }
    break;
  }
  const { wsCols, rest: afterWs } = splitLeadingIndent(rest, cols);
  const m = PR_FENCE_OPEN_RE.exec(afterWs);
  if (!m) return null;
  const [, fence, info] = m;
  if (fence[0] === '`' && info.includes('`')) return null;
  const baseIndent = cols + wsCols;
  const maxCloseIndent = cols === 0 && wsCols <= 3 ? 3 : baseIndent + 3;
  return { quoteDepth, maxCloseIndent, fenceChar: fence[0], fenceLen: fence.length };
}

function stripQuoteDepth(line, quoteDepth) {
  let pos = 0;
  for (let i = 0; i < quoteDepth; i += 1) {
    const m = /^[ \t]*>[ \t]?/.exec(line.slice(pos));
    if (!m) return null;
    pos += m[0].length;
  }
  return line.slice(pos);
}

function isFenceClose(line, maxCloseIndent, fenceChar, fenceLen) {
  const { wsCols, rest } = splitLeadingIndent(line);
  if (wsCols > maxCloseIndent) return false;
  let i = 0;
  while (i < rest.length && rest[i] === fenceChar) i += 1;
  if (i < fenceLen) return false;
  return /^[ \t]*$/.test(rest.slice(i));
}

function splitLinesKeepEnds(text) {
  const lines = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\r') {
      if (text[i + 1] === '\n') i += 1;
      lines.push(text.slice(start, i + 1));
      start = i + 1;
    } else if (text[i] === '\n') {
      lines.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

function scanMarkdownProse(text) {
  if (typeof text !== 'string' || !text) return [];
  const items = [];
  let fence = null;
  let inComment = false;
  let pendingLine = '';

  for (let rawLine of splitLinesKeepEnds(text)) {
    const bodyPart = rawLine.replace(/[\r\n]+$/, '');
    if (fence !== null) {
      const { quoteDepth, maxCloseIndent, fenceChar, fenceLen } = fence;
      if (quoteDepth === 0) {
        if (isFenceClose(bodyPart, maxCloseIndent, fenceChar, fenceLen)) fence = null;
        continue;
      }
      const rem = stripQuoteDepth(bodyPart, quoteDepth);
      if (rem !== null) {
        if (isFenceClose(rem, maxCloseIndent, fenceChar, fenceLen)) fence = null;
        continue;
      }
      fence = null;
    }

    if (inComment) {
      const end = rawLine.indexOf('-->');
      if (end === -1) continue;
      inComment = false;
      rawLine = rawLine.slice(end + 3);
      if (pendingLine) {
        const last = pendingLine[pendingLine.length - 1];
        if (last === '<' || last === '!' || last === '-' || last === '\\' || pendingLine.includes('`')) {
          rawLine = pendingLine + rawLine;
        } else {
          items.push(['text', pendingLine]);
        }
        pendingLine = '';
      }
    } else {
      const opened = matchFenceOpen(bodyPart);
      if (opened !== null) {
        fence = opened;
        items.push(['fence', '']);
        continue;
      }
    }

    if (rawLine.includes('<!--')) {
      const { text: stripped, openedUnclosed } = stripCommentsLinear(rawLine);
      if (openedUnclosed) {
        inComment = true;
        pendingLine = stripped;
        continue;
      }
      rawLine = stripped;
    }
    if (rawLine) items.push(['text', rawLine]);
  }

  if (pendingLine) items.push(['text', pendingLine]);
  return items;
}

function proseSegmentsOnce(text) {
  const segments = [];
  const buf = [];
  for (const [kind, chunk] of scanMarkdownProse(text)) {
    if (kind === 'fence') {
      if (buf.length) {
        const cleaned = stripHtmlComments(buf.join(''));
        if (cleaned) segments.push(cleaned);
        buf.length = 0;
      }
      segments.push(null);
    } else {
      buf.push(chunk);
    }
  }
  if (buf.length) {
    const cleaned = stripHtmlComments(buf.join(''));
    if (cleaned) segments.push(cleaned);
  }
  return segments;
}

function proseSegmentsFixedPoint(text) {
  if (typeof text !== 'string' || !text) return [];
  let segments = [text];
  while (true) {
    const nextSegments = [];
    let changed = false;
    for (const seg of segments) {
      if (seg === null) {
        nextSegments.push(null);
        continue;
      }
      const sub = proseSegmentsOnce(seg);
      if (sub.length !== 1 || sub[0] !== seg) changed = true;
      nextSegments.push(...sub);
    }
    if (!changed) return nextSegments;
    segments = nextSegments;
  }
}

function stripCommentsAndFences(text) {
  const out = [];
  for (const seg of proseSegmentsFixedPoint(text)) {
    if (seg === null) {
      if (out.length) {
        const prev = out[out.length - 1];
        if (!prev.endsWith('\n') && !prev.endsWith('\r')) out.push('\n');
      }
    } else {
      out.push(seg);
    }
  }
  return out.join('');
}

function isMeaningfulValue(text) {
  if (typeof text !== 'string') return false;
  const cleaned = stripHtmlComments(stripCommentsAndFences(text)).trim();
  if (!cleaned) return false;
  for (const line of cleaned.split(/\r\n|\r|\n/)) {
    const raw = line.trim();
    if (!raw || PR_MD_RULE_RE.test(raw) || isFenceOpener(raw)) continue;
    const unprefixed = stripMdContainerPrefixes(raw);
    if (!unprefixed || PR_MD_RULE_RE.test(unprefixed) || isFenceOpener(unprefixed)) continue;
    let visible = unprefixed.replace(PR_ORDERED_LIST_PREFIX_RE, '');
    visible = visible.replace(PR_MD_LINK_RE, '$1');
    visible = visible.replace(PR_HTML_TAG_RE, ' ');
    visible = unescapeHtmlEntities(visible);
    if (UNICODE_ALNUM.test(visible)) return true;
  }
  return false;
}

function stripMdPrefix(line) {
  const stripped = line.trim();
  if (!stripped || PR_MD_RULE_RE.test(stripped)) return '';
  const norm = stripMdContainerPrefixes(stripped);
  if (!norm || PR_MD_RULE_RE.test(norm)) return '';
  return norm;
}

function isPrLink(line) {
  const issueMatch = PR_LINK_ISSUE_RE.exec(line);
  if (issueMatch) {
    const [, em1, em2, close1, close2] = issueMatch;
    if (em2) {
      if (close1 === undefined && close2 === undefined) return true;
      if (close1 === em2 && close2 === em1) return true;
      return false;
    }
    if (em1) {
      if (close1 === undefined && close2 === undefined) return true;
      if (close1 === em1 && close2 === undefined) return true;
      return false;
    }
    if (close1 === undefined && close2 === undefined) return true;
    return false;
  }
  const noIssue = PR_LINK_NO_ISSUE_RE.exec(line);
  return Boolean(noIssue && isMeaningfulValue(noIssue[2]));
}

function matchPrField(line) {
  const match = PR_FIELD_LINE_RE.exec(line);
  if (!match) return { name: null, rest: '' };
  const name = match[2] || match[3];
  const rest = match[4].trim();
  return { name, rest: isMeaningfulValue(rest) ? rest : '' };
}

function parsePrBody(body) {
  const entries = [];
  for (const seg of proseSegmentsFixedPoint(body)) {
    if (seg === null) {
      entries.push([null, true]);
      continue;
    }
    for (const raw of seg.split(/\r\n|\r|\n/)) {
      const stripped = raw.trim();
      if (!stripped) continue;
      const unquoted = stripped.replace(PR_NON_HEADING_CONTAINER_RE, '').trim();
      const isHeading = PR_HEADING_RE.test(unquoted);
      const norm = stripMdPrefix(raw);
      if (norm) entries.push([norm, isHeading]);
    }
  }

  const rows = entries.filter(([norm]) => norm !== null).map(([norm]) => norm);
  const firstIsFence = entries.length > 0 && entries[0][0] === null;
  const values = {};

  for (let idx = 0; idx < entries.length; idx += 1) {
    const [row] = entries[idx];
    if (row === null) continue;
    const { name, rest } = matchPrField(row);
    if (!name) continue;
    if (rest) {
      if (!Object.hasOwn(values, name)) values[name] = rest;
    } else {
      for (let nextIdx = idx + 1; nextIdx < entries.length; nextIdx += 1) {
        const [nxt, nxtBoundary] = entries[nextIdx];
        if (nxt === null || nxtBoundary) break;
        const { name: nxtField } = matchPrField(nxt);
        if (nxtField || isPrLink(nxt)) break;
        if (isMeaningfulValue(nxt)) {
          if (!Object.hasOwn(values, name)) values[name] = nxt;
          break;
        }
      }
    }
  }
  return { rows, values, firstIsFence };
}

function prFieldValues(body) {
  const { rows, values } = parsePrBody(body);
  return { rows, values };
}

function prTitleGaps(title) {
  if (typeof title !== 'string' || !title.trim()) return ['title is empty'];
  const cleaned = title.trim();
  const gaps = [];
  if (PR_TITLE_LINE_BREAK.test(title)) {
    gaps.push('title must be a single line');
  }
  const charLength = [...cleaned].length;
  if (charLength > PR_TITLE_MAX) {
    gaps.push(`title exceeds ${PR_TITLE_MAX} characters (${charLength})`);
  }
  if (PR_TITLE_STATUS_TAG.test(cleaned)) {
    gaps.push('title contains a status tag (e.g. [WIP], WIP:, DRAFT:)');
  }
  if (PR_TITLE_ISO_DATE.test(cleaned)) {
    gaps.push('title contains a YYYY-MM-DD date');
  }
  return gaps;
}

function prFormatGaps(body) {
  const { rows, values, firstIsFence } = parsePrBody(body);
  const gaps = !firstIsFence && rows.length > 0 && isPrLink(rows[0]) ? [] : ['link'];
  for (const field of PR_FIELDS) {
    if (!Object.hasOwn(values, field)) gaps.push(field);
  }
  return gaps;
}

function checkPr(title, body, author = '') {
  if (isExemptAuthor(author)) return { exempt: true, errors: [] };
  const errors = prTitleGaps(title).map(gap => `PR title: ${gap}`);
  for (const gap of prFormatGaps(body)) {
    if (gap === 'link') {
      errors.push(
        "PR body missing link: first non-empty line must start with 'Closes #n', 'Refs #n', or 'No issue: <reason>'.",
      );
    } else {
      errors.push(
        `PR body missing field: '${gap}:' must be present with a non-empty value (HTML template comments are ignored).`,
      );
    }
  }
  return { exempt: false, errors };
}

function loadPrFromEvent(eventPath) {
  let payload;
  try {
    payload = JSON.parse(readFileSync(eventPath, 'utf8'));
  } catch (error) {
    throw new Error(`cannot read event JSON ${eventPath}: ${error.message}`);
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
    !payload.pull_request || typeof payload.pull_request !== 'object' || Array.isArray(payload.pull_request)) {
    throw new Error(`event JSON ${eventPath} does not contain a pull_request object`);
  }
  const pr = payload.pull_request;
  if (pr.title !== undefined && pr.title !== null && typeof pr.title !== 'string') {
    throw new Error(`event JSON ${eventPath}: pull_request.title must be a string or null`);
  }
  if (pr.body !== undefined && pr.body !== null && typeof pr.body !== 'string') {
    throw new Error(`event JSON ${eventPath}: pull_request.body must be a string or null`);
  }
  if (pr.user !== undefined && pr.user !== null && (typeof pr.user !== 'object' || Array.isArray(pr.user))) {
    throw new Error(`event JSON ${eventPath}: pull_request.user must be an object or null`);
  }
  const login = pr.user?.login ?? '';
  if (login !== null && typeof login !== 'string') {
    throw new Error(`event JSON ${eventPath}: pull_request.user.login must be a string or null`);
  }
  return { title: pr.title ?? null, body: pr.body ?? null, author: login || '' };
}

function parseArgs(argv) {
  const parsed = { selfCheck: false, event: null, title: null, bodyFile: null, author: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--self-check') {
      parsed.selfCheck = true;
    } else if (arg === '--event' || arg === '--title' || arg === '--body-file' || arg === '--author') {
      if (i + 1 >= argv.length) throw new Error(`missing value for ${arg}`);
      const value = argv[++i];
      if (arg === '--event') parsed.event = value;
      else if (arg === '--title') parsed.title = value;
      else if (arg === '--body-file') parsed.bodyFile = value;
      else parsed.author = value;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return parsed;
}

function selfCheck() {
  const goodTitle = 'Enforce PR metadata format in Tier 1 CI';
  const goodBody = 'Closes #1844\n\nWhat: Enforce PR metadata.\nWhy: Catch invalid metadata pre-merge.\nTest: Unit tests.\nChangelog: none\n';
  assert.deepEqual(checkPr(goodTitle, goodBody, 'tree-publisher[bot]'), { exempt: false, errors: [] });
  assert.deepEqual(checkPr('Bump deps', 'No template', 'dependabot[bot]'), { exempt: true, errors: [] });
  assert.deepEqual(checkPr('a'.repeat(71), goodBody, 'tree-publisher[bot]').errors, [
    'PR title: title exceeds 70 characters (71)',
  ]);
  assert.deepEqual(prTitleGaps('[WIP] Update 2026-12-07'), [
    'title contains a status tag (e.g. [WIP], WIP:, DRAFT:)',
    'title contains a YYYY-MM-DD date',
  ]);
  assert.deepEqual(prFormatGaps('Closes #<!-- placeholder -->\nWhat: <!-- x -->\nWhy:\nTest: ---\nChangelog: &nbsp;'), [
    'link', 'What', 'Why', 'Test', 'Changelog',
  ]);
  assert.deepEqual(prFormatGaps('Closes #12\nWhat: <!<!-- x -->-- oops\nWhy: ok\nTest: ok\nChangelog: none'), [
    'What', 'Why', 'Test', 'Changelog',
  ]);
  assert.deepEqual(prFormatGaps('Closes #12\nWhat: Strip `<!--` safely\nWhy: ok\nTest:\n- unit\nChangelog: none'), []);
  const templatePath = path.resolve(__dirname, '../../.github/pull_request_template.md');
  const templateText = readFileSync(templatePath, 'utf8');
  assert.deepEqual(prFormatGaps(templateText), ['link', 'What', 'Why', 'Test', 'Changelog']);
}

function runCli(argv = process.argv.slice(2), env = process.env, io = { out: console.log, err: console.error }) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    io.err(`PR metadata check error: ${error.message}`);
    return 2;
  }

  if (args.selfCheck) {
    selfCheck();
    io.out('PR metadata self-checks passed');
    return 0;
  }

  const hasExplicitInput = args.event !== null || args.title !== null || args.bodyFile !== null;
  if (!hasExplicitInput) {
    const eventName = env.GITHUB_EVENT_NAME || '';
    if (eventName && eventName !== 'pull_request') {
      io.out(`PR metadata check skipped for non-pull_request event: ${eventName}`);
      return 0;
    }
    if (eventName === 'pull_request') {
      if (!env.GITHUB_EVENT_PATH) {
        io.err('PR metadata check error: missing GITHUB_EVENT_PATH for pull_request event.');
        return 2;
      }
      args.event = env.GITHUB_EVENT_PATH;
    } else {
      io.err('PR metadata check error: provide --event <path> or --title and --body-file.');
      return 2;
    }
  }

  let title = null;
  let body = null;
  let author = '';
  if (args.event !== null) {
    try {
      ({ title, body, author } = loadPrFromEvent(args.event));
    } catch (error) {
      io.err(`PR metadata check error: ${error.message}`);
      return 2;
    }
  }
  if (args.title !== null) title = args.title;
  if (args.bodyFile !== null) {
    try {
      body = readFileSync(args.bodyFile, 'utf8');
    } catch (error) {
      io.err(`PR metadata check error: cannot read body file ${args.bodyFile}: ${error.message}`);
      return 2;
    }
  }
  if (args.author !== null) author = args.author;

  const { exempt, errors } = checkPr(title, body, author);
  if (exempt) {
    io.out(`PR metadata check skipped for exempt author: ${author.trim()}`);
    return 0;
  }
  if (!errors.length) {
    io.out('PR metadata check passed.');
    return 0;
  }
  io.err('PR metadata check failed:');
  for (const message of errors) io.err(`  - ${message}`);
  io.err('See .github/pull_request_template.md and DELIVERY.md#branching-and-merging.');
  return 1;
}

if (require.main === module) {
  try {
    process.exitCode = runCli();
  } catch (error) {
    console.error(`PR metadata check error: ${error.message}`);
    process.exitCode = 2;
  }
}

module.exports = {
  PR_EXEMPT_AUTHORS,
  PR_FIELDS,
  PR_TITLE_MAX,
  checkPr,
  isExemptAuthor,
  isMeaningfulValue,
  loadPrFromEvent,
  prFieldValues,
  prFormatGaps,
  prTitleGaps,
  runCli,
  selfCheck,
  stripCommentsAndFences,
  stripHtmlComments,
};
