import { describe, expect, it } from 'vitest';

import { formatRunDisplayId } from '../run-display-id';
import { ui_list_resource_complete } from '../data-source';

const SEED_RUN_IDS = Array.from({ length: 8 }, (_, i) => `run_${2841 + i}`);

describe('formatRunDisplayId (#2470)', () => {
  it('keeps every seed run distinct and never doubles the RUN- prefix', () => {
    const codes = SEED_RUN_IDS.map(formatRunDisplayId);

    expect(codes).toEqual([
      'RUN-2841',
      'RUN-2842',
      'RUN-2843',
      'RUN-2844',
      'RUN-2845',
      'RUN-2846',
      'RUN-2847',
      'RUN-2848',
    ]);
    expect(new Set(codes).size).toBe(SEED_RUN_IDS.length);
    for (const code of codes) expect(code).not.toMatch(/^RUN-RUN/);
  });

  it('mirrors the v_route_run_directory code for UUID run ids and keeps distinct runs distinct', () => {
    const uuids = [
      '3f9a1c2e-7b4d-4e8a-9c1f-0a2b3c4d5e6f',
      'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
      '9e8d7c6b-5a49-4382-a716-05f4e3d2c1b0',
    ];
    const codes = uuids.map(formatRunDisplayId);

    // Server view: 'RUN-' || upper(substr(replace(id::text, '-', ''), 1, 6)).
    expect(codes).toEqual(['RUN-3F9A1C', 'RUN-A1B2C3', 'RUN-9E8D7C']);
    expect(new Set(codes).size).toBe(uuids.length);
  });

  it('keeps already prefixed or multi-part codes readable without doubling', () => {
    expect(formatRunDisplayId('RUN-2841')).toBe('RUN-2841');
    expect(formatRunDisplayId('RUN·72841')).toBe('RUN-72841');
    expect(formatRunDisplayId('run2843')).toBe('RUN-2843');
    expect(formatRunDisplayId('run_ruh_n_001')).toBe('RUN-RUH-N-001');
    expect(formatRunDisplayId('runway_7')).toBe('RUN-RUNWAY-7');
    expect(formatRunDisplayId('  ')).toBe('');
    expect(formatRunDisplayId(null)).toBe('');
  });

  it('projects a distinct run_display_id for every seeded Dispatch run', async () => {
    const { rows } = await ui_list_resource_complete('route_run_directory');
    const byId = new Map(rows.map((row) => [String(row.id), String(row.run_display_id ?? '')]));

    for (const id of SEED_RUN_IDS) {
      expect(byId.get(id)).toBe(formatRunDisplayId(id));
    }
    const codes = [...byId.values()];
    expect(new Set(codes).size).toBe(codes.length);
    for (const code of codes) expect(code).not.toMatch(/^RUN-RUN/);
  });
});
