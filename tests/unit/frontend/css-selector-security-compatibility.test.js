const { spawnSync } = require('child_process');
const path = require('path');
const postcss = require('postcss');
const tailwindcss = require('tailwindcss');
const postcssNested = require('postcss-nested');
const fixture = require('../../fixtures/css-selector-security-compatibility.json');

describe('patched selector parser parent compatibility', () => {
  test('preserves Tailwind variants, apply expansion, and nested selectors', async () => {
    const result = await postcss([
      tailwindcss({
        content: [{ raw: fixture.content, extension: 'html' }],
        corePlugins: { preflight: false },
        darkMode: 'class',
      }),
      postcssNested(),
    ]).process(fixture.tailwind_css, { from: undefined });

    expect(result.warnings()).toEqual([]);
    for (const expected of fixture.tailwind_expected) expect(result.css).toContain(expected);
    expect(result.css).not.toContain('@apply');
    expect(result.css).not.toContain('@tailwind');
  });

  test('preserves comma lists and repeated nesting inside functional pseudos', async () => {
    const result = await postcss([postcssNested()]).process(fixture.nested_css, { from: undefined });

    expect(result.warnings()).toEqual([]);
    for (const expected of fixture.nested_expected) expect(result.css).toContain(expected);
    expect(result.css).not.toContain('&');
  });

  // css-select 7 and htmlparser2 12 ship ES modules only, which Node loads through require but Jest does not.
  const runInNode = (script, cwd) => spawnSync(process.execPath, ['-e', script], { cwd, encoding: 'utf8', timeout: 20000 });

  test('Storybook build errors still render through the patched HTML and selector packages', () => {
    const result = runInNode(`
      const PrettyError = require('pretty-error');
      const error = Object.assign(new Error('boom'), { stack: 'Error: boom\\n    at build (/app/page.js:1:2)' });
      const pretty = new PrettyError();
      pretty.withoutColors();
      process.stdout.write(pretty.render(error));
    `, __dirname);

    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('Error: boom');
    expect(result.stdout).toContain('page.js:1 build');
  });

  test('driver app SVG styles still select elements through the adapter react-native-svg passes', () => {
    const svgPackage = require.resolve('react-native-svg/package.json', {
      paths: [path.resolve(__dirname, '../../../apps/fieldops')],
    });
    const result = runInNode(`
      const cssSelect = require('css-select').default;
      const node = (tag, props, children = []) => {
        const item = { tag, props, children, parent: null };
        for (const child of children) child.parent = item;
        return item;
      };
      const tree = node('svg', {}, [node('g', { id: 'b' }, [node('path', { class: 'a' }), node('path', {})])]);
      const findAll = (test, items) => items.flatMap((item) => [...(test(item) ? [item] : []), ...findAll(test, item.children)]);
      const adapter = {
        isTag: (item) => typeof item === 'object', getName: (item) => item.tag, getText: () => '',
        getParent: (item) => item.parent, getChildren: (item) => item.children,
        getSiblings: (item) => (item.parent ? item.parent.children : []),
        getAttributeValue: (item, name) => item.props[name] || null, hasAttrib: (item, name) => name in item.props,
        removeSubsets: (items) => items, findAll, findOne: (test, items) => findAll(test, items)[0] || null,
        existsOne: (test, items) => findAll(test, items).length > 0,
      };
      const count = (query) => cssSelect(query, tree, { xmlMode: true, adapter }).length;
      process.stdout.write(JSON.stringify(['.a', '#b > path', 'path:first-child', 'path:not(.a)'].map(count)));
    `, path.dirname(svgPackage));

    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toEqual([1, 2, 1, 1]);
  });
});
