import { describe, expect, it } from 'vitest';
import { fuelReading, fuelState } from './fuel-state';

const bands = { fuel_level_warn: 0.5, fuel_level_danger: 0.2 };

describe('fuel state', () => {
  it('follows the policy limits', () => {
    expect(fuelState(0.19, bands)).toBe('low');
    expect(fuelState(0.2, bands)).toBe('watch');
    expect(fuelState(0.5, bands)).toBe('ok');
    expect(fuelState(0.04, undefined)).toBe('unknown');
    expect(fuelState(null, bands)).toBe('unknown');
  });

  it('does not read a vehicle without any fuel reading as empty', () => {
    expect(fuelReading({ fuel_level: 0, last_fuel_event_at: null })).toBeNull();
    expect(fuelReading({ fuel_level: 0, last_fuel_event_at: '2026-05-01T08:00:00Z' })).toBe(0);
    expect(fuelReading({ fuel_level: 0.7 })).toBe(0.7);
  });
});
