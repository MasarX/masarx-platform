import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { renderWithProviders } from '@/test/render';
import { Chip } from './Chip';
import { DataTable } from './DataTable';

const here = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(resolve(here, '../styles/components.css'), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/\s+/g, ' ');
const phone = css.slice(css.lastIndexOf('@media (max-width: 720px)'));
const header = '.dt__table .dt-th-actions';
const rowActions = '.dt__table .dt-row-actions';
const actions = '.dt__table :is(.dt-th-actions, .dt-row-actions)';

function rule(source: string, selector: string) {
  const blocks = source.split(/[{}]/).map((part) => part.trim());
  const index = blocks.indexOf(selector);
  expect(index, selector).toBeGreaterThanOrEqual(0);
  return blocks[index + 1];
}

describe('DataTable phone layout', () => {
  it('keeps the group heading a table cell, so its colspan covers the row', () => {
    // display: flex on the cell dropped the colspan, which stretched the checkbox column and hid the data on phones.
    expect(rule(css, '.dt__table tbody tr.dt-group-row td')).not.toContain('display:');
    expect(rule(css, '.dt-group-cell')).toContain('display: flex');
  });

  it.each(['en', 'ar'] as const)('renders IDs in the keyboard scroll area in %s', (locale) => {
    const { container, getByText } = renderWithProviders(
      <DataTable
        columns={[
          { key: 'tracking_number', label: 'Tracking', mono: true },
          { key: 'id', label: 'Task', mono: true, render: (_, row) => String(row.reference) },
          { key: 'subject', label: 'Subject' },
          { key: 'due', label: 'Due', format: 'datetime' },
          { key: 'status', label: 'Status', render: (value) => <Chip label={String(value)} /> },
        ]}
        rows={[
          {
            id: 'row-1',
            tracking_number: 'SHP-9381200',
            reference: 'TSK-2901',
            subject: 'Delivery requested',
            due: '2026-04-25T16:10:00Z',
            status: 'Standard',
          },
        ]}
      />,
      { locale },
    );

    const host = container.querySelector('.dt')!;
    expect(host).toHaveAttribute('tabindex', '0');
    const selector = locale === 'ar' ? 'td.mono > bdi:not([dir])' : 'td.mono';
    for (const code of ['SHP-9381200', 'TSK-2901']) {
      expect(host).toContainElement(getByText(code, { selector }));
    }
    expect(host.querySelector('td.cell-date')).toBeInTheDocument();
    const subject = host.querySelector('td.cell-date')?.previousElementSibling;
    expect(subject).toHaveTextContent('Delivery requested');
    expect(subject).not.toHaveClass('mono');
    expect(host.querySelector('th.dt-th-actions')).toBeInTheDocument();
    const menu = host.querySelector('td.dt-row-actions');
    expect(menu?.querySelector('button')).toBeInTheDocument();
    expect(menu?.previousElementSibling?.querySelector('.chip')).toBeInTheDocument();
  });

  it('keeps codes and dates intact and scrolls inside the table host', () => {
    const values = '.dt__table .mono, .dt__table .cell-date, .dt__table .cell-id';
    expect(rule(css, values)).toContain('white-space: nowrap;');
    expect(rule(css, '.dt')).toContain('overflow: auto;');
    expect(rule(css, '.dt')).toContain('max-width: 100%;');
  });

  it('pins opaque actions above scrolling cells with a mirrored phone edge', () => {
    const pinned = rule(css, header + ', ' + rowActions);
    expect(pinned).toContain('position: sticky;');
    expect(pinned).toContain('inset-inline-end: 0;');
    expect(pinned).toContain('background: var(--paper);');
    const layer = (selector: string) => Number(rule(css, selector).match(/z-index: (\d+)/)?.[1]);
    expect(layer(rowActions)).toBeGreaterThan(0);
    expect(layer('.dt__table thead th')).toBeGreaterThan(layer(rowActions));
    expect(layer(header)).toBeGreaterThan(layer('.dt__table thead th'));
    expect(rule(css, actions + '::before')).toContain('border-inline-start: 1px solid var(--line);');
    const fade = rule(phone, actions + '::after');
    expect(fade).toContain('inset-inline-end: 100%;');
    expect(fade).toContain('linear-gradient(to right, transparent, var(--paper) 50%)');
    expect(fade).toContain('pointer-events: none;');
    expect(rule(phone, '[dir="rtl"] ' + actions + '::after')).toContain('transform: scaleX(-1);');
    const last = rule(phone, '.dt__table :is(th, td):has(+ :is(.dt-th-actions, .dt-row-actions))');
    expect(last).toContain('padding-inline-end: calc(var(--cell-px) + var(--dt-edge));');
  });
});
