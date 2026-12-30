import { describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { DeveloperHubModule } from './developer-hub';

describe('DeveloperHubModule', () => {
  it('renders safe sandbox samples and capability sections', async () => {
    renderWithProviders(<DeveloperHubModule />, { capabilities: ['all'] });
    expect(await screen.findByRole('heading', { name: 'Developer Hub' })).toBeInTheDocument();
    expect(screen.getByTestId('developer-hub-curl')).toHaveTextContent('MASARX_API_KEY');
    expect(screen.getByTestId('developer-hub-curl')).toHaveTextContent('sandbox.api.masarx.example');
    expect(screen.getByTestId('developer-hub-typescript')).toHaveTextContent('crypto.randomUUID');
    expect(screen.getByRole('heading', { name: 'Webhook subscriptions' })).toBeInTheDocument();
  });

  it('fails closed when the integration capability is missing', async () => {
    renderWithProviders(<DeveloperHubModule />, { capabilities: [] });
    expect(await screen.findByText('Your role cannot see this.')).toBeInTheDocument();
    expect(screen.queryByTestId('developer-hub-curl')).not.toBeInTheDocument();
  });

  it('keeps the hub copy in Arabic', async () => {
    renderWithProviders(<DeveloperHubModule />, { locale: 'ar', capabilities: ['all'] });
    expect(await screen.findByRole('heading', { name: 'مركز المطوّرين' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'اشتراكات الويب هوك' })).toBeInTheDocument();
  });
});
