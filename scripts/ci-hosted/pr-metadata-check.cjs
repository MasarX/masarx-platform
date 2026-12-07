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

const MD_CODE_MASK = '\x00';
const PR_LINK_KEYWORDS = new Set(['closes', 'refs']);
const PR_ORDERED_LIST_PREFIX_RE = /^\d+[.)](?:[ \t]+|$)/;
const PR_FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const MD_ATX_HEADING_RE = /^#{1,6}(?:[ \t]|$)/;
const MD_LIST_MARKER_RE = /^(?:[-*+]|(\d{1,9})[.)])(?=[ \t]|$)/;
const PR_FIELD_LINE_RE = /^(?:(\*{1,3}|_{1,3})(What|Why|Test|Changelog)(?:\1:|:\1?)|(What|Why|Test|Changelog):)(.*)$/;
const PR_LINK_NO_ISSUE_RE = /^(?:(\*{1,3}|_{1,3})no issue(?:\1:|:\1?)|no issue:)(.*)$/i;
const PR_ISSUE_REF_RE = /(?<![\w\x00])(close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs)[ \t]+(?:([\w.-]+\/[\w.-]+))?#([1-9]\d*)(?=$|[\s,;:\)\]]|\.(?=$|[\s\)\]]))/gi;
const PR_TITLE_STATUS_WORDS = '(?:wip|draft|do[ \\t]+not[ \\t]+merge|dnm|todo|blocked|in[ \\t]+progress)';
const PR_TITLE_LEADING_STATUS_RE = new RegExp(
  `^(?:[\\[(][ \\t]*${PR_TITLE_STATUS_WORDS}[ \\t]*[\\])]|${PR_TITLE_STATUS_WORDS}(?:[ \\t]*:|[ \\t]*[-\\u2013\\u2014][ \\t]|$))`,
  'i',
);
const PR_TITLE_TRAILING_STATUS_RE = new RegExp(
  `(?:[\\[(][ \\t]*${PR_TITLE_STATUS_WORDS}[ \\t]*[\\])]`
  + `|(?:\\s[-\\u2013\\u2014|/][ \\t]+|:[ \\t]*)${PR_TITLE_STATUS_WORDS}:?`
  + `|(?<![\\w/.-])${PR_TITLE_STATUS_WORDS}[ \\t]*:)$`,
  'i',
);
const PR_TITLE_LINE_BREAK = /[\r\n\v\f\x85\u2028\u2029]/;
const PR_TITLE_ISO_DATE = /\b\d{4}-\d{2}-\d{2}\b/;
const UNICODE_ALNUM = /[\p{L}\p{N}]/u;
const UNICODE_PUNCT_OR_SYM = /^[\p{P}\p{S}]$/u;
const HTML_ENTITY_RE = /&(?:#(\d{1,7})|#x([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{1,15}));/g;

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
  return text.replace(HTML_ENTITY_RE, (match, dec, hex, named) => {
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

function isWhitespaceChar(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v' ||
    (ch.charCodeAt(0) > 0x7f && /\s/.test(ch));
}

function rstripLineEnds(text) {
  let end = text.length;
  while (end > 0 && (text[end - 1] === '\r' || text[end - 1] === '\n')) end -= 1;
  return end === text.length ? text : text.slice(0, end);
}

function rstripSpacesTabs(text) {
  let end = text.length;
  while (end > 0 && (text[end - 1] === ' ' || text[end - 1] === '\t')) end -= 1;
  return end === text.length ? text : text.slice(0, end);
}

function rstripCr(text) {
  let end = text.length;
  while (end > 0 && text[end - 1] === '\r') end -= 1;
  return end === text.length ? text : text.slice(0, end);
}

function isMdRule(text) {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '-' || ch === '*' || ch === '_') {
      count += 1;
    } else if (!isWhitespaceChar(ch)) {
      return false;
    }
  }
  return count >= 3;
}

function isThematicBreak(text) {
  let marker = '';
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t') continue;
    if (ch !== '*' && ch !== '-' && ch !== '_') return false;
    if (!marker) marker = ch;
    else if (ch !== marker) return false;
    count += 1;
  }
  return count >= 3;
}

// O(N) Markdown link/image label extractor: replaces `!?[label](url)` and `!?[label][ref]` with `label`.
function stripMarkdownLinks(text) {
  const n = text.length;
  const out = [];
  let i = 0;
  let noCloseBracket = false;
  let noCloseParenUntil = -1;

  while (i < n) {
    const start = i;
    let bracketPos = -1;
    if (text[i] === '!' && i + 1 < n && text[i + 1] === '[') {
      bracketPos = i + 1;
    } else if (text[i] === '[') {
      bracketPos = i;
    }

    if (bracketPos !== -1 && !noCloseBracket) {
      const closeBracket = text.indexOf(']', bracketPos + 1);
      if (closeBracket === -1) {
        noCloseBracket = true;
      } else {
        const afterBracket = closeBracket + 1;
        if (afterBracket < n && text[afterBracket] === '(' && afterBracket >= noCloseParenUntil) {
          let j = afterBracket + 1;
          let depth = 0;
          let matched = false;
          let sawParen = false;
          while (j < n) {
            const ch = text[j];
            if (ch === '\n' || ch === '\r') break;
            if (ch === '(') {
              sawParen = true;
              if (depth >= 1) break;
              depth += 1;
            } else if (ch === ')') {
              sawParen = true;
              if (depth === 0) {
                matched = true;
                break;
              }
              depth -= 1;
            }
            j += 1;
          }
          if (matched) {
            out.push(text.slice(bracketPos + 1, closeBracket));
            i = j + 1;
            continue;
          }
          if (!sawParen) noCloseParenUntil = j;
        } else if (afterBracket < n && text[afterBracket] === '[') {
          const closeRef = text.indexOf(']', afterBracket + 1);
          if (closeRef !== -1) {
            out.push(text.slice(bracketPos + 1, closeBracket));
            i = closeRef + 1;
            continue;
          }
        }
      }
    }

    out.push(text[start]);
    i = start + 1;
  }
  return out.join('');
}

// O(N) HTML tag stripper without regex backtracking.
function stripHtmlTags(text) {
  const n = text.length;
  const out = [];
  let i = 0;
  while (i < n) {
    if (text[i] === '<') {
      let j = i + 1;
      if (j < n && text[j] === '/') j += 1;
      if (j < n && ((text[j] >= 'A' && text[j] <= 'Z') || (text[j] >= 'a' && text[j] <= 'z'))) {
        j += 1;
        while (j < n) {
          const c = text[j];
          if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c === '-') {
            j += 1;
          } else {
            break;
          }
        }
        if (j < n && text[j] === '>') {
          out.push(' ');
          i = j + 1;
          continue;
        }
        if (j + 1 < n && text[j] === '/' && text[j + 1] === '>') {
          out.push(' ');
          i = j + 2;
          continue;
        }
        if (j < n && isWhitespaceChar(text[j])) {
          let k = j + 1;
          while (k < n && text[k] !== '<' && text[k] !== '>') k += 1;
          if (k < n && text[k] === '>') {
            out.push(' ');
            i = k + 1;
            continue;
          }
        }
      }
    }
    out.push(text[i]);
    i += 1;
  }
  return out.join('');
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

function stripInline(text) {
  const runs = new Map();
  const n = text.length;
  let k = 0;
  while (k < n) {
    if (text[k] === '`') {
      let j = k;
      while (j < n && text[j] === '`') j += 1;
      const len = j - k;
      if (!runs.has(len)) runs.set(len, []);
      runs.get(len).push([k, j]);
      k = j;
    } else {
      k += 1;
    }
  }

  const nextRun = new Map();
  const out = [];
  const mask = [];
  const put = (chunk, masked = chunk) => {
    out.push(chunk);
    mask.push(masked);
  };

  let i = 0;
  while (i < n) {
    let plainEnd = i;
    while (plainEnd < n) {
      const c = text[plainEnd];
      if (c === '\\' || c === '`' || c === '<' || c === '!' || c === '-') break;
      plainEnd += 1;
    }
    if (plainEnd > i) {
      put(text.slice(i, plainEnd));
      i = plainEnd;
      continue;
    }

    const ch = text[i];
    if (ch === '\\') {
      if (out.length && out[out.length - 1] === '\\') {
        out[out.length - 1] = '\\\\';
        mask[mask.length - 1] = '\\\\';
      } else {
        put('\\');
      }
      i += 1;
      continue;
    }
    if (ch === '`') {
      if (out.length && out[out.length - 1] === '\\') {
        out[out.length - 1] = '\\`';
        mask[mask.length - 1] = '\\`';
        i += 1;
        continue;
      }
      let j = i;
      while (j < n && text[j] === '`') j += 1;
      const ticks = j - i;
      const bucket = runs.get(ticks);
      let pos = nextRun.get(ticks) ?? 0;
      if (bucket) {
        while (pos < bucket.length && bucket[pos][0] < j) pos += 1;
        nextRun.set(ticks, pos);
      }
      if (bucket && pos < bucket.length) {
        const closeEnd = bucket[pos][1];
        const rawSpan = text.slice(i, closeEnd);
        const maskedSpan = text.slice(i, j) + text.slice(j, closeEnd).replace(/[^\r\n]/g, MD_CODE_MASK);
        put(rawSpan, maskedSpan);
        i = closeEnd;
      } else {
        put(text.slice(i, j));
        i = j;
      }
      continue;
    }
    if (text.startsWith('<!--', i)) {
      let end = text.indexOf('-->', i + 4);
      if (end === -1) return { stripped: out.join(''), masked: mask.join(''), unclosed: true };
      i = end + 3;
      while (i < n) {
        if (out.length >= 3 && out[out.length - 3] === '<' && out[out.length - 2] === '!' &&
          out[out.length - 1] === '-' && text.startsWith('-', i)) {
          out.length -= 3;
          mask.length -= 3;
          i += 1;
        } else if (out.length >= 2 && out[out.length - 2] === '<' && out[out.length - 1] === '!' &&
          text.startsWith('--', i)) {
          out.length -= 2;
          mask.length -= 2;
          i += 2;
        } else if (out.length >= 1 && out[out.length - 1] === '<' && text.startsWith('!--', i)) {
          out.pop();
          mask.pop();
          i += 3;
        } else {
          break;
        }
        end = text.indexOf('-->', i);
        if (end === -1) return { stripped: out.join(''), masked: mask.join(''), unclosed: true };
        i = end + 3;
      }
      continue;
    }
    put(ch);
    i += 1;
  }
  return { stripped: out.join(''), masked: mask.join(''), unclosed: false };
}

function stripMdContainerPrefixes(text) {
  if (typeof text !== 'string') return '';
  let cur = text.trim();
  while (cur) {
    if (cur[0] === '>') {
      cur = cur.slice(1).trimStart();
      continue;
    }
    const heading = MD_ATX_HEADING_RE.exec(cur);
    if (heading && cur.length > heading[0].length && /[ \t]/.test(cur[heading[0].length - 1])) {
      cur = cur.slice(heading[0].length).trimStart();
      continue;
    }
    const list = /^(?:[-*+]|\d+[.)])[ \t]+/.exec(cur);
    if (list) {
      cur = cur.slice(list[0].length).trimStart();
      continue;
    }
    break;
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

function mdIndent(line, pos, col) {
  let end = pos;
  let hasTab = false;
  const n = line.length;
  while (end < n && (line[end] === ' ' || line[end] === '\t')) {
    if (line[end] === '\t') hasTab = true;
    end += 1;
  }
  if (!hasTab) return { ind: end - pos, pos: end };
  const startCol = col;
  let curCol = col;
  for (let i = pos; i < end; i += 1) {
    curCol += line[i] === ' ' ? 1 : 4 - (curCol % 4);
  }
  return { ind: curCol - startCol, pos: end };
}

function mdCursor(line) {
  const { ind, pos } = mdIndent(line, 0, 0);
  return { pos, col: 0, ind };
}

function mdFence(after) {
  const match = PR_FENCE_OPEN_RE.exec(after);
  if (!match) return null;
  const [, fence, info] = match;
  if (fence[0] === '`' && info.includes('`')) return null;
  return { char: fence[0], length: fence.length };
}

function mdContinue(width, line, cur) {
  let { pos, col, ind } = cur;
  const n = line.length;
  if (width === 0) {
    if (ind > 3 || pos >= n || line[pos] !== '>') return null;
    col = col + ind + 1;
    pos += 1;
    let extra = 0;
    const after = pos < n ? line[pos] : '';
    if (after === ' ') {
      col += 1;
      pos += 1;
    } else if (after === '\t') {
      extra = 3 - (col % 4);
      col += 1;
      pos += 1;
    }
    if (pos >= n || (line[pos] !== ' ' && line[pos] !== '\t')) {
      return { pos, col, ind: extra };
    }
    const more = mdIndent(line, pos, col + extra);
    return { pos: more.pos, col, ind: extra + more.ind };
  }
  if (pos >= n) return { pos, col: col + ind, ind: 0 };
  if (ind >= width) return { pos, col: col + width, ind: ind - width };
  return null;
}

function mdBreaksAt(line, pos, cache) {
  const ch = line[pos];
  if (ch !== '*' && ch !== '-' && ch !== '_') return false;
  if (!cache.has(ch)) {
    let last = line.length;
    let end = line.length;
    for (let step = 0; step < 3; step += 1) {
      last = line.lastIndexOf(ch, end - 1);
      if (last === -1) break;
      end = last;
    }
    let tail = line.length;
    while (tail > 0 && (line[tail - 1] === ' ' || line[tail - 1] === '\t' || line[tail - 1] === ch)) {
      tail -= 1;
    }
    cache.set(ch, [tail, last]);
  }
  const [firstTail, thirdLast] = cache.get(ch);
  return firstTail <= pos && pos <= thirdLast;
}

function mdOpenContainer(line, cur, cache) {
  const { pos, col, ind } = cur;
  if (ind > 3 || pos >= line.length) return null;
  if (line[pos] === '>') {
    return { width: 0, cur: mdContinue(0, line, cur) };
  }
  const match = MD_LIST_MARKER_RE.exec(line.slice(pos));
  if (!match || mdBreaksAt(line, pos, cache)) return null;
  const marker = match[0].length;
  const { ind: space, pos: content } = mdIndent(line, pos + marker, col + ind + marker);
  if (content >= line.length || space >= 5) {
    const width = ind + marker + 1;
    return { width, cur: { pos: content, col: col + width, ind: content < line.length ? space - 1 : 0 } };
  }
  const width = ind + marker + space;
  return { width, cur: { pos: content, col: col + width, ind: 0 } };
}

function mdStartsBlock(line, cur, inParagraph) {
  const { pos, ind } = cur;
  if (pos >= line.length) return true;
  if (ind > 3) return false;
  const after = line.slice(pos);
  if (after[0] === '>' || after.startsWith('<!--') || MD_ATX_HEADING_RE.test(after) ||
    isThematicBreak(after) || mdFence(after)) {
    return true;
  }
  const match = MD_LIST_MARKER_RE.exec(after);
  if (!match || !inParagraph) return Boolean(match);
  return Boolean(after.slice(match[0].length).trim()) && (match[1] === undefined || match[1] === '1');
}

function mdContinues(line, containers) {
  const body = rstripLineEnds(line);
  let cur = mdCursor(body);
  for (const width of containers) {
    if (cur.pos >= body.length) return false;
    const nxt = mdContinue(width, body, cur);
    if (nxt === null) return !mdStartsBlock(body, cur, false);
    cur = nxt;
  }
  return !mdStartsBlock(body, cur, true);
}

function bisectLeft(arr, target) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function mdScan(lines, keepCode) {
  const out = [];
  const rows = [];
  const containers = [];
  const quotes = [];
  let fence = null;
  let indentedCode = false;
  let carry = null;
  const n = lines.length;
  let i = 0;

  const code = line => {
    if (keepCode) {
      if (line !== null) out.push(line);
    } else if (!out.length || out[out.length - 1] !== null) {
      out.push(null);
      rows.push(null);
    }
  };

  const inline = (text, heading = false) => {
    let { stripped, masked, unclosed } = stripInline(text);
    if (unclosed) {
      const cut = stripped.lastIndexOf('\n') + 1;
      carry = stripped.slice(cut);
      stripped = stripped.slice(0, cut);
      masked = masked.slice(0, cut);
    }
    if (stripped) {
      out.push(stripped);
      const rawLines = splitLinesKeepEnds(stripped);
      const maskedLines = splitLinesKeepEnds(masked);
      for (let idx = 0; idx < rawLines.length; idx += 1) {
        rows.push([
          rstripLineEnds(rawLines[idx]),
          rstripLineEnds(maskedLines[idx] ?? ''),
          heading,
        ]);
      }
    }
  };

  const paragraph = initialText => {
    let text = initialText;
    while (i < n && lines[i] !== null && mdContinues(lines[i], containers)) {
      text += lines[i];
      i += 1;
    }
    inline(text);
  };

  while (i < n) {
    const line = lines[i];
    i += 1;
    if (carry !== null) {
      const end = line === null ? -1 : line.indexOf('-->');
      if (end !== -1) {
        const text = carry + line.slice(end + 3);
        carry = null;
        if (text.trim()) paragraph(text);
        else if (text) out.push(text);
      }
      continue;
    }

    const body = line === null ? '' : rstripLineEnds(line);
    let cur = mdCursor(body);
    let matched = 0;
    while (matched < containers.length) {
      if (cur.pos >= body.length) {
        const at = bisectLeft(quotes, matched);
        const stop = at < quotes.length ? quotes[at] : containers.length;
        if (stop > matched) {
          cur = { pos: cur.pos, col: cur.col + cur.ind, ind: 0 };
          matched = stop;
        }
        break;
      }
      const nxt = mdContinue(containers[matched], body, cur);
      if (nxt === null) break;
      cur = nxt;
      matched += 1;
    }

    const allMatched = matched === containers.length;
    if (fence !== null) {
      if (allMatched) {
        if (line !== null) {
          code(line);
          const closer = rstripSpacesTabs(body.slice(cur.pos));
          if (cur.ind <= 3 && closer.length >= fence.length && closer === fence.char.repeat(closer.length)) {
            fence = null;
          }
        }
        continue;
      }
      fence = null;
    }
    if (indentedCode) {
      if (allMatched && cur.pos < body.length && cur.ind >= 4) {
        code(line);
        continue;
      }
      indentedCode = false;
    }

    containers.length = matched;
    quotes.length = bisectLeft(quotes, matched);

    if (line !== null) {
      const breaks = new Map();
      while (true) {
        const opened = mdOpenContainer(body, cur, breaks);
        if (opened === null) break;
        if (opened.width === 0) quotes.push(containers.length);
        containers.push(opened.width);
        cur = opened.cur;
      }
    }

    const after = body.slice(cur.pos);
    const { ind } = cur;
    if (line === null) {
      code(null);
    } else if (!after) {
      if (line.trim()) inline(line);
      else out.push(line);
    } else if (ind >= 4) {
      indentedCode = true;
      code(line);
    } else {
      const openedFence = mdFence(after);
      if (openedFence !== null) {
        fence = openedFence;
        code(line);
      } else if (after.startsWith('<!--')) {
        let text = line;
        const firstComment = line.indexOf('<!--');
        if (!line.slice(firstComment + 4).includes('-->')) {
          while (i < n) {
            const nxt = lines[i] === null ? '\n' : lines[i];
            text += nxt;
            i += 1;
            if (nxt.includes('-->')) break;
          }
        }
        inline(text);
      } else if (MD_ATX_HEADING_RE.test(after)) {
        inline(line, true);
      } else if (isThematicBreak(after)) {
        inline(line);
      } else {
        paragraph(line);
      }
    }
  }

  if (carry) inline(carry);
  return { out, rows };
}

function sameStringOrNullList(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function mdFixedPoint(text, keepCode) {
  if (typeof text !== 'string' || !text) return { out: [], rows: [] };
  let items = splitLinesKeepEnds(text);
  while (true) {
    const { out, rows } = mdScan(items, keepCode);
    const nxt = [];
    const prose = [];
    for (const item of [...out, null]) {
      if (item === null) {
        if (prose.length) {
          nxt.push(...splitLinesKeepEnds(prose.join('')));
          prose.length = 0;
        }
        nxt.push(null);
      } else {
        prose.push(item);
      }
    }
    nxt.pop();
    if (sameStringOrNullList(nxt, items)) return { out, rows };
    items = nxt;
  }
}

function stripHtmlComments(text) {
  if (typeof text !== 'string' || !text) return '';
  if (!text.includes('<!--')) return text;
  return mdFixedPoint(text, true).out.join('');
}

function stripCommentsAndFences(text) {
  let res = '';
  let gap = false;
  for (const item of mdFixedPoint(text, false).out) {
    if (item === null) {
      gap = Boolean(res);
      continue;
    }
    if (gap) {
      if (!res.endsWith('\n') && !res.endsWith('\r')) res += '\n';
      const beforeLast = rstripCr(res.slice(0, -1));
      const lastNewline = beforeLast.lastIndexOf('\n');
      const lastLine = lastNewline === -1 ? beforeLast : beforeLast.slice(lastNewline + 1);
      if (lastLine.trim()) res += '\n';
      gap = false;
    }
    res += item;
  }
  if (gap && !res.endsWith('\n') && !res.endsWith('\r')) res += '\n';
  return res;
}

function mdIsPunct(ch) {
  return UNICODE_PUNCT_OR_SYM.test(ch);
}

// CommonMark emphasis delimiter-run resolver so `****Closes #42****` reads `Closes #42` while unmatched markers remain.
function plainInline(text) {
  const parts = [];
  const stack = [];
  const bottom = new Map();
  const n = text.length;
  let i = 0;
  let start = 0;

  while (i < n) {
    const ch = text[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch !== '*' && ch !== '_') {
      i += 1;
      continue;
    }
    let j = i;
    while (j < n && text[j] === ch) j += 1;
    const before = i > 0 ? text[i - 1] : ' ';
    const after = j < n ? text[j] : ' ';
    const left = !isWhitespaceChar(after) && (!mdIsPunct(after) || isWhitespaceChar(before) || mdIsPunct(before));
    const right = !isWhitespaceChar(before) && (!mdIsPunct(before) || isWhitespaceChar(after) || mdIsPunct(after));
    const canOpen = ch === '*' ? left : left && (!right || mdIsPunct(before));
    const canClose = ch === '*' ? right : right && (!left || mdIsPunct(after));

    parts.push(text.slice(start, i));
    const run = { ch, count: j - i, orig: j - i, canOpen, canClose };
    parts.push(run);
    i = j;
    start = j;

    if (canClose) {
      const key = `${ch}:${canOpen ? 1 : 0}:${run.orig % 3}`;
      let k = stack.length - 1;
      const floor = bottom.get(key) ?? 0;
      while (run.count > 0 && k >= floor) {
        const opener = stack[k];
        if (opener.ch !== ch || ((opener.canClose || canOpen) && ((opener.orig + run.orig) % 3 === 0) &&
          (opener.orig % 3 !== 0 || run.orig % 3 !== 0))) {
          k -= 1;
          continue;
        }
        const used = opener.count >= 2 && run.count >= 2 ? 2 : 1;
        opener.count -= used;
        run.count -= used;
        stack.length = k + 1;
        if (opener.count === 0) stack.splice(k, 1);
        k = stack.length - 1;
        for (const [bKey, height] of bottom.entries()) {
          if (height > stack.length) bottom.set(bKey, stack.length);
        }
      }
      if (run.count > 0) bottom.set(key, stack.length);
    }
    if (run.count > 0 && canOpen) stack.push(run);
  }
  parts.push(text.slice(start));
  return parts.map(part => (typeof part === 'string' ? part : part.ch.repeat(part.count))).join('');
}

function issueRefs(maskedLine) {
  const plain = plainInline(maskedLine);
  const refs = [];
  PR_ISSUE_REF_RE.lastIndex = 0;
  let match = PR_ISSUE_REF_RE.exec(plain);
  while (match) {
    refs.push({
      keyword: match[1].toLowerCase(),
      repo: match[2] ?? null,
      num: Number(match[3]),
      start: match.index,
    });
    match = PR_ISSUE_REF_RE.exec(plain);
  }
  return refs;
}

function isMeaningfulValue(text) {
  if (typeof text !== 'string') return false;
  const cleaned = stripCommentsAndFences(text.trim()).trim();
  if (!cleaned) return false;
  for (const line of cleaned.split(/\r\n|\r|\n/)) {
    const raw = line.trim();
    if (!raw || isMdRule(raw) || isFenceOpener(raw)) continue;
    const unprefixed = stripMdContainerPrefixes(raw);
    if (!unprefixed || isMdRule(unprefixed) || isFenceOpener(unprefixed)) continue;
    let visible = unprefixed.replace(PR_ORDERED_LIST_PREFIX_RE, '');
    visible = stripMarkdownLinks(visible);
    visible = stripHtmlTags(visible);
    visible = unescapeHtmlEntities(visible);
    if (UNICODE_ALNUM.test(visible)) return true;
  }
  return false;
}

function stripMdPrefix(line) {
  const stripped = line.trim();
  if (!stripped || isMdRule(stripped)) return '';
  const norm = stripMdContainerPrefixes(stripped);
  if (!norm || isMdRule(norm)) return '';
  return norm;
}

function isPrLink(row) {
  const [norm, masked] = row;
  const refs = issueRefs(masked);
  if (refs.length && refs[0].start === 0 && PR_LINK_KEYWORDS.has(refs[0].keyword)) {
    return true;
  }
  const match = PR_LINK_NO_ISSUE_RE.exec(norm);
  return Boolean(match && PR_LINK_NO_ISSUE_RE.test(masked) && isMeaningfulValue(match[2]));
}

function matchPrField(row) {
  const [norm, masked] = row;
  if (!PR_FIELD_LINE_RE.test(masked)) return { name: null, rest: '' };
  const match = PR_FIELD_LINE_RE.exec(norm);
  if (!match) return { name: null, rest: '' };
  return { name: match[2] || match[3], rest: match[4].trim() };
}

function withOpenSpan(entries, idx, initialText) {
  let text = initialText;
  for (let at = idx + 1; at < entries.length; at += 1) {
    const nxt = entries[at];
    if (nxt === null || !nxt[1].startsWith(MD_CODE_MASK)) break;
    text += ' ' + nxt[0];
  }
  return text;
}

function parsePrBody(body) {
  const entries = [];
  for (const row of mdFixedPoint(body, false).rows) {
    if (row === null) {
      entries.push(null);
      continue;
    }
    const norm = stripMdPrefix(row[0]);
    if (norm) entries.push([norm, stripMdPrefix(row[1]), row[2]]);
  }

  const rows = entries.filter(entry => entry !== null).map(entry => entry[0]);
  const first = entries.length > 0 ? entries[0] : null;
  const values = {};

  for (let idx = 0; idx < entries.length; idx += 1) {
    const entry = entries[idx];
    if (entry === null) continue;
    const { name, rest } = matchPrField(entry);
    if (!name) continue;
    const inlineValue = withOpenSpan(entries, idx, rest);
    if (isMeaningfulValue(inlineValue)) {
      if (!Object.hasOwn(values, name)) values[name] = inlineValue;
      continue;
    }
    for (let at = idx + 1; at < entries.length; at += 1) {
      const nxt = entries[at];
      if (nxt === null || nxt[2] || nxt[1].startsWith(MD_CODE_MASK)) break;
      if (matchPrField(nxt).name || isPrLink(nxt)) break;
      const value = withOpenSpan(entries, at, nxt[0]);
      if (isMeaningfulValue(value)) {
        if (!Object.hasOwn(values, name)) values[name] = value;
        break;
      }
    }
  }
  return { rows, values, first };
}

function prFieldValues(body) {
  const { rows, values } = parsePrBody(body);
  return { rows, values };
}

function hasTitleStatusTag(cleaned) {
  if (PR_TITLE_LEADING_STATUS_RE.test(cleaned)) return true;
  let end = cleaned.length;
  while (end > 0) {
    const ch = cleaned[end - 1];
    if (ch === '.' || ch === '!' || isWhitespaceChar(ch)) end -= 1;
    else break;
  }
  return end > 0 && PR_TITLE_TRAILING_STATUS_RE.test(cleaned.slice(0, end));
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
  if (hasTitleStatusTag(cleaned)) {
    gaps.push('title contains a status tag (e.g. [WIP], WIP:, DRAFT:)');
  }
  if (PR_TITLE_ISO_DATE.test(cleaned)) {
    gaps.push('title contains a YYYY-MM-DD date');
  }
  return gaps;
}

function prFormatGaps(body) {
  const { values, first } = parsePrBody(body);
  const gaps = first !== null && isPrLink(first) ? [] : ['link'];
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
  assert.deepEqual(prTitleGaps('Update docs DRAFT:'), [
    'title contains a status tag (e.g. [WIP], WIP:, DRAFT:)',
  ]);
  assert.deepEqual(prFormatGaps('Closes #<!-- placeholder -->\nWhat: <!-- x -->\nWhy:\nTest: ---\nChangelog: &nbsp;'), [
    'link', 'What', 'Why', 'Test', 'Changelog',
  ]);
  assert.deepEqual(prFormatGaps('Closes #12\nWhat: <!<!-- x -->-- oops\nWhy: ok\nTest: ok\nChangelog: none'), [
    'What', 'Why', 'Test', 'Changelog',
  ]);
  assert.deepEqual(prFormatGaps('Closes #12\nWhat: Strip `<!--` safely\nWhy: ok\nTest:\n- unit\nChangelog: none'), []);
  assert.deepEqual(prFormatGaps('****Closes #42****\nWhat: w\nWhy: y\nTest: t\nChangelog: none'), []);
  assert.deepEqual(prFormatGaps('****Closes #42**\nWhat: w\nWhy: y\nTest: t\nChangelog: none'), ['link']);
  assert.equal(isMeaningfulValue('[](' + "'".repeat(2000)), false);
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
  stripHtmlTags,
  stripMarkdownLinks,
};
