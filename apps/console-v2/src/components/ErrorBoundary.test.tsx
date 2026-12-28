import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { ErrorBoundary } from './ErrorBoundary';

function Boom({ shouldThrow, error }: { shouldThrow: boolean; error?: Error }) {
  if (shouldThrow) throw error ?? new Error('raw internal secret Bearer tok_12345 at /app/src/Foo.tsx:99');
  return <div>ok</div>;
}

afterEach(() => {
  localStorage.removeItem('console-v2.locale');
});

describe('ErrorBoundary', () => {
  it('renders children when no error', () => {
    render(
      <ErrorBoundary>
        <Boom shouldThrow={false} />
      </ErrorBoundary>,
    );
    expect(screen.getByText('ok')).toBeInTheDocument();
  });

  it('catches render errors and shows safe localized fallback without leaking raw error text or secrets', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const correlationId = '550e8400-e29b-41d4-a716-446655440627';
    const err = Object.assign(
      new Error('raw internal secret Bearer tok_12345 at /app/src/Foo.tsx:99'),
      { correlation_id: correlationId },
    );
    render(
      <ErrorBoundary>
        <Boom shouldThrow={true} error={err} />
      </ErrorBoundary>,
    );
    const alert = screen.getByRole('alert');
    expect(alert).toHaveAttribute('dir', 'ltr');
    expect(alert).toHaveAttribute('lang', 'en');
    expect(screen.getByText(/Something went wrong/i)).toBeInTheDocument();
    expect(screen.getByText(/An unexpected error occurred/i)).toBeInTheDocument();
    expect(screen.getByText(correlationId).tagName).toBe('BDI');
    expect(alert.textContent).not.toContain('tok_12345');
    expect(alert.textContent).not.toContain('Foo.tsx');
    expect(alert.textContent).not.toContain('raw internal secret');
    spy.mockRestore();
  });

  it('reset button restores rendering', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let shouldThrow = true;
    function Wrapper() {
      return <Boom shouldThrow={shouldThrow} />;
    }
    const { rerender } = render(
      <ErrorBoundary>
        <Wrapper />
      </ErrorBoundary>,
    );
    expect(screen.getByText(/Something went wrong/i)).toBeInTheDocument();
    shouldThrow = false;
    fireEvent.click(screen.getByText(/Try again/i));
    rerender(
      <ErrorBoundary>
        <Wrapper />
      </ErrorBoundary>,
    );
    expect(screen.getByText('ok')).toBeInTheDocument();
    spy.mockRestore();
  });
});
