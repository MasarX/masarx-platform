import { describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { DeveloperHub } from './DeveloperHub';

describe('DeveloperHub', () => {
  it('shows the capability-filtered developer workspace and interactive reference', async () => {
    const user = userEvent.setup();
    renderWithProviders(<DeveloperHub />, { capabilities: ['api_gateway.read', 'webhooks.read'] });
    expect(screen.getByTestId('developer-hub')).toBeInTheDocument();
    expect(screen.getByTestId('developer-card-keys')).toHaveTextContent('Available');
    expect(screen.getByTestId('developer-card-events')).toHaveTextContent('Restricted');
    await user.click(screen.getByRole('button', { name: 'API reference' }));
    expect(screen.getByTestId('developer-api-reference')).toBeInTheDocument();
    expect(screen.getByLabelText('Generated cURL request')).toHaveTextContent('/api/v1/shipments');
  });

  it('fails closed for a role without developer capabilities', () => {
    renderWithProviders(<DeveloperHub />, { capabilities: [] });
    expect(screen.queryByTestId('developer-hub')).toBeNull();
    expect(screen.getByRole('heading', { name: 'You cannot view this here' })).toBeInTheDocument();
  });
});
