// exception-queues.js: demo rows for the wrong-basket queue (public.mis_sort_exceptions) and for the
// customer change requests (the customer_shipment_changes view of public.support_cases). All synthetic.
const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const daysFromNow = (days) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

const misSort = (row) => ({
  organization_id: 'org_rashed',
  actual_sort_branch_id: 'hub_ruh_n',
  expected_sort_branch_id: 'hub_ruh_n',
  actual_sort_service_key: 'standard',
  expected_sort_service_key: 'standard',
  actual_sort_route_key: null,
  expected_sort_route_key: null,
  actual_sort_priority_key: null,
  expected_sort_priority_key: null,
  updated_at: row.detected_at,
  ...row,
});

export const mis_sort_exceptions = [
  misSort({
    id: 'mse_001',
    shipment_id: 'shp_9381200',
    tracking_number: 'SHP-9381200',
    shipment_client_id: 'cl_exampleparcel_ksa',
    basket_item_id: 'bsi_001',
    basket_id: 'bsk_ruh_north_001',
    exception_reason: 'wrong_zone',
    actual_zone_id: 'zn_ruh_north',
    expected_zone_id: 'zn_ruh_south',
    expected_sort_branch_id: 'hub_ruh_s',
    detected_at: minutesAgo(18),
  }),
  misSort({
    id: 'mse_002',
    shipment_id: 'shp_9381204',
    tracking_number: 'SHP-9381204',
    shipment_client_id: 'cl_exampleparcel_ksa',
    basket_item_id: 'bsi_005',
    basket_id: 'bsk_ruh_south_001',
    exception_reason: 'wrong_zone',
    actual_zone_id: 'zn_ruh_south',
    expected_zone_id: 'zn_ruh_diplomatic',
    actual_sort_branch_id: 'hub_ruh_s',
    detected_at: minutesAgo(42),
  }),
  misSort({
    id: 'mse_003',
    shipment_id: 'shp_9381202',
    tracking_number: 'SHP-9381202',
    shipment_client_id: 'cl_exampleoutlet',
    basket_item_id: 'bsi_003',
    basket_id: 'bsk_ruh_north_001',
    exception_reason: 'basket_assignment_mismatch',
    actual_zone_id: 'zn_ruh_north',
    expected_zone_id: 'zn_ruh_north',
    expected_sort_service_key: 'express',
    detected_at: minutesAgo(65),
  }),
];

const changeRequest = (row) => ({
  organization_id: 'org_rashed',
  resource_type: 'shipment',
  request_source: 'public_tracking',
  requester_channel: 'public_tracking',
  priority: 'medium',
  status: 'open',
  status_reason: null,
  request_outcome: 'pending_review',
  updated_at: row.created_at,
  ...row,
  metadata: { source: 'public_tracking', request_outcome: row.request_outcome ?? 'pending_review', ...row.metadata },
});

export const customer_shipment_changes = [
  changeRequest({
    id: 'case_examplemarket_001',
    client_id: 'cl_exampleparcel_ksa',
    resource_id: 'shp_9381200',
    tracking_number: 'SHP-9381200',
    shipment_status_snapshot: 'in_transit',
    request_type_key: 'location_change',
    changed_fields: ['address.raw_input', 'address.landmark', 'address.map_pin.lat', 'address.map_pin.lng'],
    created_at: minutesAgo(35),
    sla_due_at: minutesAgo(-85),
    metadata: {
      before_snapshot: {
        address: { raw_input: 'Example Street 12, Riyadh', map_pin: { lat: 24.74, lng: 46.66 } },
      },
      requested_snapshot: {
        address: {
          raw_input: 'Sample Road 4, Riyadh',
          landmark: 'Beside the public library',
          map_pin: { lat: 24.76, lng: 46.69 },
        },
      },
      current_snapshot: {
        address: { raw_input: 'Example Street 12, Riyadh', map_pin: { lat: 24.74, lng: 46.66 } },
      },
    },
  }),
  changeRequest({
    id: 'case_examplemarket_002',
    client_id: 'cl_exampleparcel_ksa',
    resource_id: 'shp_9381204',
    tracking_number: 'SHP-9381204',
    shipment_status_snapshot: 'out_for_delivery',
    request_type_key: 'reschedule_date',
    requester_channel: 'portal_sender',
    changed_fields: ['promised_delivery_date'],
    status_reason: 'apply_failed_pending_review',
    created_at: minutesAgo(190),
    sla_due_at: minutesAgo(10),
    metadata: {
      before_snapshot: { promised_delivery_date: '2026-04-24' },
      requested_snapshot: { promised_delivery_date: daysFromNow(3) },
      current_snapshot: { promised_delivery_date: '2026-04-24' },
      last_apply_error: { code: 'capacity_exceeded' },
    },
  }),
  changeRequest({
    id: 'case_examplemarket_005',
    client_id: 'cl_exampleparcel_ksa',
    resource_id: 'shp_9381208',
    tracking_number: 'SHP-9381208',
    shipment_status_snapshot: 'pending',
    request_type_key: 'cancel',
    requester_channel: 'portal_client',
    changed_fields: [],
    created_at: minutesAgo(35),
    sla_due_at: minutesAgo(-25),
    metadata: { notes: 'The customer cancelled the order.' },
  }),
  changeRequest({
    id: 'case_examplemarket_004',
    client_id: 'cl_exampleparcel_ksa',
    resource_id: 'shp_9381208',
    tracking_number: 'SHP-9381208',
    shipment_status_snapshot: 'pending',
    request_type_key: 'reschedule_date',
    changed_fields: ['promised_delivery_date'],
    status: 'resolved',
    status_reason: 'applied',
    request_outcome: 'applied',
    created_at: minutesAgo(1500),
    sla_due_at: minutesAgo(1380),
    metadata: {
      before_snapshot: { promised_delivery_date: daysFromNow(-1) },
      requested_snapshot: { promised_delivery_date: daysFromNow(1) },
      current_snapshot: { promised_delivery_date: daysFromNow(1) },
    },
  }),
];
