// fuel-state.ts: what a vehicle's fuel reading means under the tenant's vehicle_kpi_thresholds policy.
export interface FuelBands {
  fuel_level_warn?: number;
  fuel_level_danger?: number;
}

export type FuelState = 'low' | 'watch' | 'ok' | 'unknown';

/** Fuel is a share of the tank from 0 to 1. Without a reading or a threshold the state is unknown, never "ok". */
export function fuelState(value: unknown, bands: FuelBands | undefined): FuelState {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'unknown';
  if (bands?.fuel_level_danger != null && value < bands.fuel_level_danger) return 'low';
  if (bands?.fuel_level_warn != null && value < bands.fuel_level_warn) return 'watch';
  return bands?.fuel_level_danger == null && bands?.fuel_level_warn == null ? 'unknown' : 'ok';
}

/** The directory answers 0 for a vehicle that never had a fuel reading; its empty reading time tells the two apart. */
export function fuelReading(vehicle: {
  fuel_level?: number | null;
  last_fuel_event_at?: unknown;
}): number | null {
  if ('last_fuel_event_at' in vehicle && vehicle.last_fuel_event_at == null) return null;
  return typeof vehicle.fuel_level === 'number' && Number.isFinite(vehicle.fuel_level)
    ? vehicle.fuel_level
    : null;
}
