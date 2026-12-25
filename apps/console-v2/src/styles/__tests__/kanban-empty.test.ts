import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const css = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../modules.css'), 'utf8');

describe('empty kanban column text', () => {
  it.each([
    ['.kanban__col-body:empty::after', /content: 'No items';/],
    ['.kanban__col-body:lang(ar):empty::after', /content: '[\u0600-\u06FF ]+';/],
  ])('%s has its language', (selector, content) => {
    expect(css.split(`\n${selector} {`)[1]?.split('}')[0]).toMatch(content);
  });
});
