// Every Console V2 label that captions a form control names it (#1730).
// A label without htmlFor (or an id for aria-labelledby) leaves its control unnamed for screen readers.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');
const CONTROL = /<(input|select|textarea|button)\b/;

// End of a JSX opening tag, skipping `>` inside {expressions}.
function tagEnd(source: string, from: number): number {
  let depth = 0;
  for (let i = from; i < source.length; i += 1) {
    const c = source[i];
    if (c === '{') depth += 1;
    else if (c === '}') depth -= 1;
    else if (c === '>' && depth === 0) return i;
  }
  return source.length;
}

// Lines of labels whose field (up to the next label or closing div) holds a control the label does not name.
function unlinkedLabels(raw: string): number[] {
  // Blank JSX comments but keep their line breaks, so a comment cannot hide or fake a control.
  const source = raw.replace(/\{\/\*[\s\S]*?\*\/\}/g, (comment) => comment.replace(/[^\n]/g, ' '));
  const lines: number[] = [];
  for (const match of source.matchAll(/<label\b/g)) {
    const start = match.index ?? 0;
    const end = tagEnd(source, start + 6);
    const tag = source.slice(start, end + 1);
    if (/\b(htmlFor|id)=/.test(tag) || tag.endsWith('/>')) continue;
    const close = source.indexOf('</label>', end);
    if (close < 0) continue;
    const content = source.slice(end + 1, close);
    // A control inside the label is named by it; another <label> inside means this one was prose in a comment.
    if (CONTROL.test(content) || /<label\b/.test(content)) continue;
    const rest = source.slice(close + 8);
    const stops = [rest.indexOf('<label'), rest.indexOf('</div>'), rest.indexOf('</fieldset>')].filter((i) => i >= 0);
    if (CONTROL.test(rest.slice(0, stops.length ? Math.min(...stops) : rest.length))) {
      lines.push(source.slice(0, start).split('\n').length);
    }
  }
  return lines;
}

describe('label association', () => {
  it('finds a label whose control it does not name', () => {
    expect(unlinkedLabels('<label className="x">{t(\'a\')}</label>\n<select value={v}>')).toEqual([1]);
    expect(unlinkedLabels('<div>\n<label>A</label>\n{ok ? null : <Chip />}\n<input />\n</div>')).toEqual([2]);
    expect(unlinkedLabels('<label>A</label>\n{/* no <option> list */}\n<select>')).toEqual([1]);
    expect(unlinkedLabels('<label htmlFor={id}>A</label>\n<select id={id}>')).toEqual([]);
    expect(unlinkedLabels('<label id={id}>A</label>\n<div role="group" aria-labelledby={id}><button /></div>')).toEqual([]);
    expect(unlinkedLabels('<label>A<input /></label>')).toEqual([]);
    expect(unlinkedLabels('<label>A</label>\n<div>{value}</div>\n<label htmlFor={id}>B</label><input id={id} />')).toEqual([]);
    expect(unlinkedLabels('// an explicit `<label>` here\n<label htmlFor={id}>A</label>\n<input id={id} />')).toEqual([]);
  });

  it('every Console V2 form label names its control', () => {
    const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter(
      (file) => file.endsWith('.tsx') && !/\.(test|stories)\.tsx$/.test(file),
    );
    const unlinked = files.flatMap((file) =>
      unlinkedLabels(readFileSync(join(SRC, file), 'utf8')).map((line) => `${file.replace(/\\/g, '/')}:${line}`),
    );
    expect(unlinked).toEqual([]);
  });
});
