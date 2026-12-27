// Synthetic rows for driver withdrawals and driver papers, shaped like ui_list_driver_withdrawals_v1 and ui_list_driver_kyc_v1.
const hoursAgo = (hours) => new Date(Date.now() - hours * 3600000).toISOString();

const withdrawal = (id, driver, name, amount, state, hours, extra = {}) => ({
  id,
  driver_user_id: driver,
  driver_name: name,
  driver_code: null,
  amount,
  currency: 'SAR',
  state,
  requested_at: hoursAgo(hours),
  decided_at: state === 'requested' ? null : hoursAgo(hours - 1),
  reason: null,
  payment_reference: null,
  wallet_balance: 640,
  is_own: false,
  ...extra,
});

export const driver_withdrawals = [
  withdrawal('tsk_wd_1', 'usr_dr_khalid', 'Khalid Al-Otaibi', 250, 'requested', 3),
  withdrawal('tsk_wd_2', 'usr_dr_mohammed', 'Mohammed Hassan', 180.5, 'approved', 27, {
    wallet_balance: 420,
  }),
  withdrawal('tsk_wd_3', 'usr_dr_khalid', 'Khalid Al-Otaibi', 300, 'paid', 190, {
    payment_reference: 'PAYOUT-0193',
    wallet_balance: null,
  }),
  withdrawal('tsk_wd_4', 'usr_dr_mohammed', 'Mohammed Hassan', 900, 'rejected', 260, {
    reason: 'The amount is more than the balance.',
    wallet_balance: null,
  }),
];

const paper = (id, driver, name, doc_key, state, hours, extra = {}) => ({
  id,
  kind: doc_key === 'istimara' ? 'vehicle' : 'document',
  doc_key,
  state,
  driver_user_id: driver,
  driver_name: name,
  driver_code: null,
  vehicle: null,
  submitted_at: hoursAgo(hours),
  reviewed_at: null,
  reviewed_by_name: null,
  reason: null,
  expires_on: null,
  is_own: false,
  ...extra,
});

export const driver_papers = [
  paper('kyc_1', 'usr_dr_khalid', 'Khalid Al-Otaibi', 'licenseDoc', 'pending', 2),
  paper('kyc_2', 'usr_dr_mohammed', 'Mohammed Hassan', 'istimara', 'pending', 6, {
    vehicle: { plate: 'ABC 1234', vin: 'SAMPLEVIN00000001', year: '2024', model: 'Panel van' },
  }),
  paper('kyc_3', 'usr_dr_mohammed', 'Mohammed Hassan', 'idDoc', 'rejected', 30, {
    reviewed_at: hoursAgo(28),
    reviewed_by_name: 'Rashed Al-Otaibi',
    reason: 'The photo is blurred.',
  }),
  paper('kyc_4', 'usr_dr_khalid', 'Khalid Al-Otaibi', 'idDoc', 'approved', 400, {
    reviewed_at: hoursAgo(396),
    reviewed_by_name: 'Rashed Al-Otaibi',
    expires_on: '2028-04-30',
  }),
];

// Off, as every organization starts: no rule and no amount.
export const driver_earnings = {
  organization_id: 'org_rashed',
  currency: 'SAR',
  policy: null,
  failed: 0,
  total: 0,
  items: [],
};

export const driver_wallet_breakdown = {
  usr_dr_khalid: [
    { key: 'adjustment', count: 3, amount: '940' },
    { key: 'payout', count: 1, amount: '-300' },
  ],
  usr_dr_mohammed: [{ key: 'adjustment', count: 2, amount: '420' }],
};
