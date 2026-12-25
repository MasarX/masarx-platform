// Lookup labels follow the console language; the stored rows and English output stay as they are.
import { afterEach, describe, expect, it } from 'vitest';
import * as ds from '../data-source';

const label = (category: string, value: string) => ds.lookupRow(category, value)?.label;

// Every status, service and reason an Operate screen reads through a lookup.
const OPERATE_CATEGORIES = [
  'shipment_status',
  'service_type',
  'shipment_amend_op',
  'shipment_timeline_status',
  'route_run_status',
  'route_run_assignment_status',
  'route_assignment_mode',
  'route_plan_status',
  'stop_sla_tone',
  'task_status',
  'task_type',
  'pickup_request_status',
  'pickup_wave_status',
  'pickup_failure_reason',
  'basket_state',
  'basket_type',
  'constraint_check_status',
  'ndr_branch_next_action',
  'delivery_completion_kind',
  'delivery_handover_mode',
  'payment_collection_method',
  'payment_collection_outcome',
  'driver_status',
  'driver_application_status',
  'driver_application_doc_kind',
  'driver_application_doc_status',
  'driver_compliance_severity',
  'driver_document_kind',
  'driver_document_status',
  'driver_suspend_reason',
  'duty_status',
  'vehicle_status',
  'vehicle_kind',
  'vehicle_fuel_type',
  'vehicle_event_type',
  'vehicle_maintenance_kind',
  'vehicle_document_kind',
  'vehicle_document_status',
  'maintenance_window_status',
];

describe('lookup labels in Arabic', () => {
  afterEach(() => {
    localStorage.removeItem('console-v2.locale');
    ds.liveMetadataCache.lookups = {};
  });

  it('translates every Operate lookup label', () => {
    localStorage.setItem('console-v2.locale', 'ar');
    const english = OPERATE_CATEGORIES.flatMap((category) => {
      const rows = ds.getLookups(category);
      expect(rows.length, category).toBeGreaterThan(0);
      return rows
        .filter((row) => /[a-z]/i.test(row.label))
        .map((row) => `${category}.${row.value}: ${row.label}`);
    });
    expect(english).toEqual([]);
    expect(label('shipment_status', 'delivered')).toBe('تم التسليم');
    expect(label('vehicle_kind', 'pickup')).not.toBe(label('service_type', 'pickup'));
  });

  it('translates rows of the live read, prefers an Arabic label set on the row, and keeps a renamed one', () => {
    ds.liveMetadataCache.lookups = {
      service_type: [
        { value: 'delivery', label: 'Delivery', metadata: {} },
        { value: 'swap', label: 'Swap', metadata: { label_ar: 'تبديل' } },
        { value: 'night', label: 'Night owl', metadata: {} },
      ],
    };
    expect(label('service_type', 'delivery')).toBe('Delivery');
    localStorage.setItem('console-v2.locale', 'ar');
    expect(label('service_type', 'delivery')).toBe('توصيل');
    expect(label('service_type', 'swap')).toBe('تبديل');
    expect(label('service_type', 'night')).toBe('Night owl');
    localStorage.setItem('console-v2.locale', 'en');
    expect(label('service_type', 'swap')).toBe('Swap');
  });
});
