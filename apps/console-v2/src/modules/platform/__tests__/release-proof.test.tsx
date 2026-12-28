import { describe, it, expect } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { ReleaseProofModule } from '@/modules/platform/release-proof';

describe('ReleaseProofModule', () => {
  it('renders configured same-SHA proof rows including Console V2 deploy evidence', async () => {
    renderWithProviders(<ReleaseProofModule />, { capabilities: ['settings.read'] });

    expect(await screen.findByRole('heading', { name: /Release proof/i })).toBeInTheDocument();
    expect(screen.getByText(/read-only/i)).toBeInTheDocument();
    expect(await screen.findAllByRole('row')).toHaveLength(16);
    // The table shows plain columns; file names are in the side panel.
    expect(screen.queryByText('deploy-stg-promote.yml')).not.toBeInTheDocument();
    expect(screen.queryByText('No proof rule')).not.toBeInTheDocument();
  });

  it('opens the files of one part in a side panel', async () => {
    renderWithProviders(<ReleaseProofModule />, { capabilities: ['settings.read'] });

    const consoleParts = await screen.findAllByText(/^Console/, { selector: 'td bdi' });
    const staging = consoleParts.map((cell) => cell.closest('tr')!).find((row) => within(row).queryByText('Staging'))!;
    fireEvent.click(staging);

    const panel = await screen.findByTestId('release-proof-panel');
    expect(within(panel).getByText('deploy-console.yml')).toBeInTheDocument();
    expect(within(panel).getByText('console-stg-deploy-evidence')).toBeInTheDocument();
    expect(within(panel).getByText('console-deploy-evidence-manifest.json')).toBeInTheDocument();
    expect(within(panel).getByText('docs/ops/runbooks/DEPLOYMENTS.md')).toBeInTheDocument();
  });

  it('shows only parts with a gap in the Gaps tab', async () => {
    renderWithProviders(<ReleaseProofModule />, { capabilities: ['settings.read'] });

    fireEvent.keyDown(await screen.findByRole('tab', { name: 'All 15' }), { key: 'ArrowRight' });
    const gaps = screen.getByRole('tab', { name: 'Gaps 0' });
    expect(gaps).toHaveAttribute('aria-selected', 'true');
    expect(gaps).toHaveFocus();
    expect(screen.getByText('No gaps. Every part has its proof set up.')).toBeInTheDocument();
  });

  it('shows KPI totals from the row-driven proof resource', async () => {
    renderWithProviders(<ReleaseProofModule />, { capabilities: ['settings.read'] });
    const kpis = await screen.findByTestId('release-proof-kpis');

    expect(within(kpis).getByText('Parts')).toBeInTheDocument();
    expect(within(kpis).getAllByText('15').length).toBeGreaterThanOrEqual(2);
    expect(within(kpis).getByText('Configured')).toBeInTheDocument();
    expect(within(kpis).getAllByText('15').length).toBeGreaterThanOrEqual(2);
    expect(within(kpis).getByText('Evidence gaps')).toBeInTheDocument();
    expect(within(kpis).getByText('Console gaps')).toBeInTheDocument();
    expect(within(kpis).getAllByText('0').length).toBeGreaterThanOrEqual(2);
  });

  it('denies the page when settings.read is missing', async () => {
    renderWithProviders(<ReleaseProofModule />, { capabilities: [] });

    expect(await screen.findByText(/You need settings permission to see release proof/i)).toBeInTheDocument();
    expect(screen.queryByText('deploy-stg-promote.yml')).not.toBeInTheDocument();
  });
});
