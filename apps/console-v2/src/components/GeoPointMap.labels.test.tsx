import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { GeoPointMap } from './GeoPointMap';

// A label that always opened to the right ran off the canvas for markers near the east edge, and was
// clipped once WCAG 1.4.12 text spacing widened it (#1330).
describe('GeoPointMap marker labels', () => {
  it('opens each label toward the centre of the canvas', () => {
    render(
      <GeoPointMap
        points={[
          { id: 'west', lat: 24.7, lng: 46.6, label: 'West stop' },
          { id: 'east', lat: 24.7, lng: 46.75, label: 'East stop' },
        ]}
      />,
    );

    const label = (text: string) =>
      [...document.querySelectorAll('.geo-point-map__marker text')].find((node) => node.textContent === text);

    expect(label('West stop')).toHaveAttribute('x', '15');
    expect(label('West stop')).toHaveAttribute('text-anchor', 'start');
    expect(label('East stop')).toHaveAttribute('x', '-15');
    expect(label('East stop')).toHaveAttribute('text-anchor', 'end');
    // The canvas does not mirror in right-to-left pages, so the anchor sides stay physical.
    expect(label('East stop')).toHaveAttribute('direction', 'ltr');
  });
});
