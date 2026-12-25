import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Stepper } from './Stepper';

const css = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../styles/modules.css'), 'utf8');
const rule = (selector: string) => css.split(`\n${selector} {`)[1]?.split('}')[0] ?? '';

describe('Stepper', () => {
  it.each([
    ['en', ['Draft', 'Solved', 'Published']],
    ['ar', ['مسودة', 'محلولة', 'منشورة']],
  ])('marks only the current step in %s', (lang, labels) => {
    const stages = labels.map((label, index) => ({ id: `s${index}`, label }));
    const { container } = render(
      <div lang={lang}>
        <Stepper stages={stages} current="s1" />
      </div>,
    );
    const current = container.querySelectorAll('[aria-current]');
    expect(current).toHaveLength(1);
    expect(current[0]).toHaveAttribute('aria-current', 'step');
    expect(current[0]).toContainElement(screen.getByText(labels[1]!));
  });

  it('marks no step when the current stage is unknown', () => {
    const { container } = render(<Stepper stages={[{ id: 'a', label: 'A' }]} current="zzz" />);
    expect(container.querySelector('[aria-current]')).toBeNull();
  });

  it('wraps inside itself on a narrow screen', () => {
    expect(rule('.lifecycle')).toContain('flex-wrap: wrap;');
    expect(rule('.lifecycle')).toContain('min-width: 0;');
    expect(rule('.lifecycle__step')).toContain('max-width: 100%;');
  });
});
