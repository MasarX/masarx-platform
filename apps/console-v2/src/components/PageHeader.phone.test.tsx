// PageHeader.phone.test.tsx — guards phone-width wrapping for PageHeader actions
// and capability lock notes in English (LTR) and Arabic (RTL) (#728).
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { CAP } from '@/lib/capabilities';
import { findUntranslated } from '@/test/helpers/untranslated';
import { renderWithProviders } from '@/test/render';
import { Button } from './Button';
import { PageHeader } from './PageHeader';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const COMPONENTS_CSS = readFileSync(resolve(TEST_DIR, '../styles/components.css'), 'utf8');

function getPhoneHeaderActionBlock(css: string): string {
  const marker = '/* Phone page-header actions and capability locks wrap inside the viewport (#728). */';
  const markerIndex = css.indexOf(marker);
  expect(markerIndex).toBeGreaterThan(-1);
  // Must follow base .btn and .cap-lock rules so @media rules win the cascade.
  expect(markerIndex).toBeGreaterThan(css.indexOf('.btn {'));
  expect(markerIndex).toBeGreaterThan(css.indexOf('.cap-lock {'));
  const mediaStart = css.indexOf('@media (max-width: 720px)', markerIndex);
  expect(mediaStart).toBeGreaterThan(markerIndex);
  const openBrace = css.indexOf('{', mediaStart);
  let depth = 0;
  for (let i = openBrace; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(mediaStart, i + 1);
    }
  }
  throw new Error('Unclosed @media (max-width: 720px) block in components.css');
}

describe('PageHeader phone-width actions and capability locks (#728)', () => {
  it('constrains page-header actions, buttons and lock badges in CSS after base rules', () => {
    expect(COMPONENTS_CSS).toMatch(/\.page-header__actions\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/);

    const phone = getPhoneHeaderActionBlock(COMPONENTS_CSS);
    expect(phone).toMatch(/\.page-header\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/);
    expect(phone).toMatch(/\.page-header__actions\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/);
    expect(phone).toMatch(
      /\.page-header__actions\s*>\s*span\s*\{[^}]*display:\s*flex;[^}]*max-width:\s*100%;[^}]*min-width:\s*0;/,
    );
    expect(phone).toMatch(
      /\.page-header__actions\s+\.btn\s*\{[^}]*flex-wrap:\s*wrap;[^}]*max-width:\s*100%;[^}]*min-width:\s*0;[^}]*white-space:\s*normal;[^}]*overflow-wrap:\s*anywhere;[^}]*text-align:\s*start;/,
    );
    expect(phone).toMatch(
      /\.page-header__actions\s+\.btn\s*>\s*span\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;[^}]*overflow-wrap:\s*anywhere;/,
    );
    expect(phone).toMatch(
      /\.page-header__actions\s+\.write-off\s*\{[^}]*max-width:\s*100%;[^}]*min-width:\s*0;[^}]*white-space:\s*normal;[^}]*overflow-wrap:\s*anywhere;[^}]*text-align:\s*start;/,
    );
    expect(phone).toMatch(
      /\.cap-lock\s*\{[^}]*max-width:\s*100%;[^}]*min-width:\s*0;[^}]*white-space:\s*normal;[^}]*overflow-wrap:\s*anywhere;[^}]*text-align:\s*start;/,
    );
    expect(phone).toMatch(/\.cap-lock\s*>\s*span\s*\{[^}]*min-width:\s*0;[^}]*overflow-wrap:\s*anywhere;/);
  });

  it('renders English shipments page-header locked actions inside .page-header__actions', () => {
    renderWithProviders(
      <PageHeader
        moduleKey="shipments"
        actions={[
          <Button
            key="import"
            label="Import shipments"
            iconName="upload"
            kind="ghost"
            capability={CAP.IMPORTS_WRITE}
          />,
          <Button
            key="bulk"
            label="Bulk amend / cancel"
            iconName="edit"
            kind="ghost"
            capability={CAP.SHIPMENTS_WRITE}
          />,
          <Button
            key="create"
            label="Create shipment"
            iconName="plus"
            kind="primary"
            capability={CAP.SHIPMENTS_WRITE}
          />,
        ]}
      />,
      { locale: 'en', capabilities: [CAP.SHIPMENTS_READ] },
    );

    expect(document.documentElement).toHaveAttribute('lang', 'en');
    expect(document.documentElement).toHaveAttribute('dir', 'ltr');

    const actions = document.querySelector('.page-header__actions');
    expect(actions).not.toBeNull();
    const buttons = actions!.querySelectorAll<HTMLButtonElement>(':scope > span > button.btn');
    expect(buttons).toHaveLength(3);
    buttons.forEach((btn) => {
      expect(btn).toBeDisabled();
      expect(btn.querySelector('.cap-lock > span')).not.toBeNull();
    });
    expect(screen.getByText('Import Update permission required')).toBeInTheDocument();
    expect(screen.getAllByText('Shipment Update permission required')).toHaveLength(2);
  });

  it('renders Arabic RTL locked header actions without untranslated lock notes', () => {
    renderWithProviders(
      <PageHeader
        moduleKey="shipments"
        actions={[
          <Button
            key="import"
            label="استيراد الشحنات"
            iconName="upload"
            kind="ghost"
            capability={CAP.IMPORTS_WRITE}
          />,
          <Button
            key="bulk"
            label="تعديل / إلغاء جماعي"
            iconName="edit"
            kind="ghost"
            capability={CAP.SHIPMENTS_WRITE}
          />,
          <Button
            key="create"
            label="إنشاء شحنة"
            iconName="plus"
            kind="primary"
            capability={CAP.SHIPMENTS_WRITE}
          />,
        ]}
      />,
      { locale: 'ar', capabilities: [CAP.SHIPMENTS_READ] },
    );

    expect(document.documentElement).toHaveAttribute('lang', 'ar');
    expect(document.documentElement).toHaveAttribute('dir', 'rtl');

    const actions = document.querySelector('.page-header__actions');
    expect(actions).not.toBeNull();
    const buttons = actions!.querySelectorAll<HTMLButtonElement>(':scope > span > button.btn');
    expect(buttons).toHaveLength(3);
    buttons.forEach((btn) => {
      expect(btn).toBeDisabled();
      expect(btn.querySelector('.cap-lock > span')).not.toBeNull();
    });
    expect(screen.getByText('يلزم إذن تحديث الاستيراد')).toBeInTheDocument();
    expect(screen.getAllByText('يلزم إذن تحديث الشحنات')).toHaveLength(2);
    expect(findUntranslated(document.querySelector('.page-header')!)).toEqual([]);
  });

  it('renders multi-capability locked actions with every lock badge inside the button', () => {
    renderWithProviders(
      <PageHeader
        moduleKey="shipments"
        actions={[
          <Button
            key="setup"
            label="Product setup"
            iconName="settings"
            kind="ghost"
            capabilities={[CAP.SERVICE_OFFERINGS_WRITE, CAP.AGREEMENTS_WRITE, CAP.BRANCHES_WRITE]}
          />,
        ]}
      />,
      { locale: 'en', capabilities: [CAP.SHIPMENTS_READ] },
    );

    const locks = document.querySelectorAll('.page-header__actions .btn .cap-lock > span');
    expect(locks).toHaveLength(3);
  });
});
