import { createRef } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, screen } from '@testing-library/react';
import { renderWithProviders } from '../test/render';

const refetchMock = vi.fn().mockResolvedValue({});
const useResourceMock = vi.fn();

vi.mock('@/lib/queries', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/queries')>();
  return {
    ...actual,
    useResource: (...args: unknown[]) => useResourceMock(...args),
  };
});

import { LegacyRecordDrawer } from './LegacyRecordDrawer';

describe('LegacyRecordDrawer error recovery', () => {
  it('renders localized Arabic error alert with Retry that refetches the record', () => {
    refetchMock.mockClear();
    useResourceMock.mockReturnValue({
      isPending: false,
      isError: true,
      data: undefined,
      refetch: refetchMock,
    });

    renderWithProviders(
      <LegacyRecordDrawer
        table="shipments"
        id="shp-1"
        onClose={vi.fn()}
        returnFocusRef={createRef<HTMLElement>()}
      />,
      { locale: 'ar' },
    );

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('حدث خطأ');
    expect(alert).toHaveTextContent('تعذّر تحميل هذا القسم');

    fireEvent.click(screen.getByRole('button', { name: 'إعادة المحاولة' }));
    expect(refetchMock).toHaveBeenCalledTimes(1);
  });
});
