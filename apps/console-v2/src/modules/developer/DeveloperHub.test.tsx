import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { DeveloperHub } from './DeveloperHub';

describe('DeveloperHub', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  it('shows the capability-filtered developer workspace and interactive reference', async () => {
    const user = userEvent.setup();
    vi.stubEnv('VITE_API_GATEWAY_BASE_URL', 'https://live.example.test');
    vi.stubEnv('VITE_API_GATEWAY_SANDBOX_BASE_URL', '');
    renderWithProviders(<DeveloperHub />, { locale: 'en', capabilities: ['api_gateway.read'] });
    expect(document.documentElement.dir).toBe('ltr');
    expect(screen.getByTestId('developer-hub')).toBeInTheDocument();
    expect(screen.getByTestId('developer-card-keys')).toHaveTextContent('Available');
    expect(screen.getByTestId('developer-card-events')).toHaveTextContent('Restricted');
    expect(screen.getByTestId('developer-card-integrations')).toHaveTextContent('Restricted');
    expect(screen.getByTestId('developer-card-integrations')).toHaveTextContent(
      'You do not have integrations.read access for this organization.',
    );
    await user.click(screen.getByRole('button', { name: 'API reference' }));
    expect(screen.getByTestId('developer-api-reference')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('No separate sandbox');
    expect(screen.getByRole('status')).not.toHaveTextContent('live.example.test');
    await user.selectOptions(screen.getByTestId('developer-sandbox-toggle'), 'live');
    expect(screen.getByLabelText('Generated cURL request')).toHaveTextContent('/api/v1/shipments');
    expect(screen.getByLabelText('Generated cURL request')).toHaveTextContent('$MASARX_API_KEY');
    expect(screen.getByLabelText('Generated cURL request')).not.toHaveTextContent('mxk_');
  });

  it('isolates sandbox commands in the Arabic workspace', async () => {
    const user = userEvent.setup();
    vi.stubEnv('VITE_API_GATEWAY_BASE_URL', 'https://live.example.test');
    vi.stubEnv('VITE_API_GATEWAY_SANDBOX_BASE_URL', 'https://sandbox.example.test');
    renderWithProviders(<DeveloperHub />, { locale: 'ar', capabilities: ['api_gateway.read'] });
    expect(document.documentElement.dir).toBe('rtl');
    await user.click(screen.getByRole('button', { name: 'مرجع API' }));
    const command = screen.getByLabelText('طلب cURL مُنشأ');
    expect(command.querySelector('bdi')).toHaveTextContent('https://sandbox.example.test/api/v1/shipments');
    expect(command).toHaveTextContent('$MASARX_SANDBOX_API_KEY');
    expect(command).not.toHaveTextContent('live.example.test');
  });

  it('uses authorized outbound tools and onboarding only', () => {
    renderWithProviders(<DeveloperHub />, {
      locale: 'ar',
      capabilities: ['integrations.read', 'webhooks.read'],
    });
    expect(screen.getByRole('link', { name: 'إعداد التكامل' })).toHaveAttribute(
      'href',
      '/developer/onboarding',
    );
    expect(screen.getByRole('link', { name: 'فاحص التسليم' })).toHaveAttribute(
      'href',
      '/integrations/health?tab=events',
    );
    expect(screen.queryByRole('button', { name: 'مرجع API' })).toBeNull();
  });

  it('fails closed for a role without developer capabilities', () => {
    renderWithProviders(<DeveloperHub />, { locale: 'en', capabilities: [] });
    expect(screen.queryByTestId('developer-hub')).toBeNull();
    expect(screen.getByRole('heading', { name: 'You cannot view this here' })).toBeInTheDocument();
  });
});
