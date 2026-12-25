import { fireEvent, screen, within } from '@testing-library/react';

/** Opens the filter bar if needed and picks one value. */
export function pickGatewayFilter(label: 'Time' | 'Status' | 'Route group' | 'Source', value: string): void {
  const bar = screen.getByTestId('api-gateway-filter-bar');
  const toggle = within(bar).getByRole('button', { name: /^Filter/ });
  if (toggle.getAttribute('aria-expanded') !== 'true') fireEvent.click(toggle);
  fireEvent.change(within(bar).getByLabelText(label), { target: { value } });
}
