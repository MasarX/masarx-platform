import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as api from '@/lib/api';
import { renderWithProviders } from '@/test/render';
import { TrackingMapModule } from '@/modules/operate/tracking-map';
import { RouteStopMap } from './RouteStopMap';

const src = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const css = (file: string) => readFileSync(resolve(src, 'styles', file), 'utf8');

afterEach(() => {
  vi.restoreAllMocks();
});

function sizePlot(width: number, height: number) {
  vi.spyOn(SVGSVGElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    width,
    height,
    top: 0,
    left: 0,
    right: width,
    bottom: height,
    toJSON: () => ({}),
  } as DOMRect);
}

function crowdedMap() {
  const list = api.ui_list_resource_v1;
  vi.spyOn(api, 'ui_list_resource_v1').mockImplementation(async (key, opts) => {
    if (key === 'hubs') return { rows: [], total: 0, page: 0, page_size: 100 };
    if (key === 'shipments') {
      const rows = Array.from({ length: 6 }, (_, i) => ({
        id: String(i),
        tracking_number: `SHP-${i}`,
        status: 'pending',
        destination_address_id: 'same',
      }));
      return { rows, total: rows.length, page: 0, page_size: 100 };
    }
    if (key === 'geocodes') {
      const rows = [{ id: 'geocode', address_id: 'same', lat: 24.69, lng: 46.69 }];
      return { rows, total: rows.length, page: 0, page_size: 100 };
    }
    if (key === 'canonical_districts') {
      const rows = [
        {
          id: 'a',
          city_code: 'RUH',
          name_canonical: 'Al-Malqa',
          name_arabic: 'الملقا',
          centroid_lat: 24.78,
          centroid_lng: 46.62,
        },
        {
          id: 'b',
          city_code: 'RUH',
          name_canonical: 'Al-Aqiq',
          name_arabic: 'العقيق',
          centroid_lat: 24.78,
          centroid_lng: 46.63,
        },
        {
          id: 'c',
          city_code: 'RUH',
          name_canonical: 'Hittin',
          name_arabic: 'حطين',
          centroid_lat: 24.69,
          centroid_lng: 46.69,
        },
      ];
      return { rows, total: rows.length, page: 0, page_size: 100 };
    }
    return list(key, opts);
  });
}

describe('Map label legibility', () => {
  it('separates stops sharing coordinates, keeping tracking details and keyboard selection', () => {
    sizePlot(330, 140);
    const onSelect = vi.fn();
    const { container } = renderWithProviders(
      <RouteStopMap
        stops={[
          { id: 'first', shipment_id: 'a', sequence_order: 15 },
          { id: 'second', shipment_id: 'b', sequence_order: 16 },
        ]}
        shipments={[
          { id: 'a', tracking_number: 'SHP-101', address_id: 'same' },
          { id: 'b', tracking_number: 'SHP-102', address_id: 'same' },
        ]}
        geocodes={[{ address_id: 'same', lat: 24.69, lng: 46.69 }]}
        onSelect={onSelect}
        selectedId="second"
        tileProvider={{
          attribution_label: '© OpenStreetMap contributors',
          attribution_url: 'https://www.openstreetmap.org/copyright',
        }}
      />,
      { locale: 'en' },
    );
    const plot = screen.getByRole('application');
    expect(plot).toHaveAttribute('viewBox', '0 0 330 140');
    const first = screen.getByRole('button', { name: /#15 SHP-101/ });
    const second = screen.getByRole('button', { name: /#16 SHP-102/ });
    expect(first.querySelector('text')?.textContent).toBe('#15');
    expect(second.querySelector('text')?.textContent).toBe('#16');
    expect(second.querySelector('title')).toHaveTextContent('SHP-102');
    expect(second).toHaveClass('is-selected');
    const position = (marker: Element) =>
      marker.getAttribute('transform')!.slice(10, -1).split(' ').map(Number);
    const [x1, y1] = position(first);
    const [x2, y2] = position(second);
    expect(Math.abs(x1 - x2) >= 36 || Math.abs(y1 - y2) >= 24).toBe(true);
    expect(plot.querySelector('line')).toBeInTheDocument();
    fireEvent.keyDown(second, { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledWith('second');
    const frame = container.querySelector('.geo-point-map__plot');
    expect(frame).toContainElement(plot);
    expect(frame).not.toContainElement(screen.getByRole('button', { name: 'Zoom out' }));
    expect(frame).not.toContainElement(screen.getByRole('link'));
    const styles = css('primitives.css');
    expect(styles).toMatch(/\.geo-point-map__plot\s*\{[^}]*margin-bottom:\s*52px/);
    expect(styles).toMatch(/\.geo-point-map__attribution\s*\{[^}]*order:\s*-1/);
    expect(styles).toMatch(/\.geo-point-map__marker rect \+ text\s*\{[^}]*font-size:\s*var\(--text-xs\)/);
  });

  it.each(['en', 'ar'] as const)('keeps %s names off each other and the cluster at 390px', async (locale) => {
    sizePlot(390, 240);
    crowdedMap();
    const { container } = renderWithProviders(<TrackingMapModule />, { locale, capabilities: ['all'] });
    const names = locale === 'ar' ? ['الملقا', 'العقيق', 'حطين'] : ['Al-Malqa', 'Al-Aqiq', 'Hittin'];
    await waitFor(() => {
      expect(container.querySelectorAll('.tracking-map__district')).toHaveLength(3);
      expect(container.querySelector('div.tracking-map__legend')).toBeInTheDocument();
    });
    const labels = names.map((name) => screen.getByText(name));
    const count = container.querySelector('.tracking-map__plot [role="button"] text');
    expect(count).toHaveAttribute('font-family', 'var(--font-mono)');
    expect(count).toHaveAttribute('font-size', 'var(--text-xs)');
    expect(count?.closest('svg')).toHaveAttribute('viewBox', '0 0 390 240');
    const delta = (a: Element, b: Element, axis: string) =>
      Math.abs(Number(a.getAttribute(axis)) - Number(b.getAttribute(axis)));
    for (const [i, label] of labels.entries()) {
      expect(label).toHaveAttribute('fill', 'var(--ink-2)');
      expect(label).not.toHaveAttribute('opacity');
      expect(label).toHaveAttribute('font-size', 'var(--text-xs)');
      for (const other of labels.slice(i + 1)) {
        expect(delta(label, other, 'x') >= 60 || delta(label, other, 'y') >= 20).toBe(true);
      }
      expect(delta(label, count!, 'x') >= 36 || delta(label, count!, 'y') >= 20).toBe(true);
    }
    const legend = container.querySelector('div.tracking-map__legend');
    expect(legend).toHaveTextContent(locale === 'ar' ? /دائرة واحدة/ : /one circle/);
    expect(legend?.closest('svg')).toBeNull();
    expect(legend?.parentElement).toBe(screen.getByRole('link', { name: /OpenStreetMap/ }).parentElement);
    const styles = css('modules.css');
    expect(styles).toMatch(/\.tracking-map__attribution\s*\{[^}]*grid-area:\s*1 \/ 1/);
    expect(styles).toMatch(/\.tracking-map__legend\s*\{[^}]*grid-row:\s*3/);
    expect(styles).toMatch(/\.tracking-map__legend,[^{]*\{[^}]*font-size:\s*var\(--text-xs\)/);
    expect(styles).toMatch(
      /\.tracking-map__plot text\s*\{[^}]*stroke:\s*var\(--paper\);[^}]*paint-order:\s*stroke/,
    );
  });

  it('uses the fallback stack for the wide legend and cluster counts', async () => {
    sizePlot(960, 540);
    crowdedMap();
    const { container } = renderWithProviders(<TrackingMapModule />, { locale: 'en', capabilities: ['all'] });
    const legend = await screen.findByText(/show as one circle/);
    expect(legend).toHaveAttribute('font-family', 'var(--font-mono)');
    await waitFor(() => expect(legend).toHaveAttribute('x', '480'));
    expect(container.querySelector('.tracking-map__plot [role="button"] text')).toHaveAttribute(
      'font-family',
      'var(--font-mono)',
    );
    expect(css('modules.css')).toMatch(/\.tracking-map__legend\s*\{[^}]*font-family:\s*var\(--font-mono\)/);
  });
});
