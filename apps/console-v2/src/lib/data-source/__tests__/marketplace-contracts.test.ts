import { beforeEach, describe, expect, it, vi } from 'vitest';

const liveRpc = vi.hoisted(() => vi.fn());
vi.mock('../../data-source', () => ({ liveRpc, seed: {}, sleep: () => Promise.resolve() }));

import {
  marketplace_award_withdraw_v1,
  marketplace_contract_change_propose_v1,
  marketplace_contract_change_respond_v1,
  marketplace_contract_room_v1,
  marketplace_contract_terminate_v1,
  marketplace_dispute_workspace_v1,
  marketplace_settlement_finalize_v1,
  marketplace_settlement_reverse_v1,
} from '../marketplace-contracts';

const answers = (...results: unknown[]) => results.forEach((data) => liveRpc.mockResolvedValueOnce({ data }));
const source = { source: 'console-v2/network/marketplace' };

describe('marketplace contract calls', () => {
  beforeEach(() => liveRpc.mockReset());

  it('names the parameters each read takes', async () => {
    answers({ ok: true }, { ok: true });
    await marketplace_contract_room_v1('c-1');
    await marketplace_dispute_workspace_v1('d-1');
    expect(liveRpc.mock.calls).toEqual([
      ['marketplace_contract_room_v1', { p_contract_id: 'c-1' }],
      ['marketplace_dispute_workspace_v1', { p_dispute_id: 'd-1' }],
    ]);
  });

  it('names the parameters each award and contract action takes', async () => {
    answers({ ok: true }, { ok: true }, { ok: true }, { ok: true });
    await marketplace_award_withdraw_v1({ award_id: 'a-1', reason: 'Wrong day' });
    await marketplace_contract_terminate_v1({ contract_id: 'c-1', reason: 'No vans' });
    await marketplace_contract_change_propose_v1({
      contract_id: 'c-1',
      amount: 120,
      notes: null,
      reason: 'More stops',
    });
    await marketplace_contract_change_respond_v1({
      contract_id: 'c-1',
      change_id: 'ch-1',
      decision: 'approve',
    });
    expect(liveRpc.mock.calls).toEqual([
      ['marketplace_award_withdraw_v1', { p_award_id: 'a-1', p_reason: 'Wrong day', p_metadata: source }],
      [
        'marketplace_contract_terminate_v1',
        { p_contract_id: 'c-1', p_reason: 'No vans', p_metadata: source },
      ],
      [
        'marketplace_contract_change_propose_v1',
        { p_contract_id: 'c-1', p_amount: 120, p_notes: null, p_reason: 'More stops' },
      ],
      [
        'marketplace_contract_change_respond_v1',
        { p_contract_id: 'c-1', p_change_id: 'ch-1', p_decision: 'approve' },
      ],
    ]);
  });

  it('settles one work package and reads it back', async () => {
    answers({ ok: true, id: 'w-1', status: 'settled' }, { ok: true, work_package: { status: 'settled' } });
    await marketplace_settlement_finalize_v1({ contract_id: 'c-1', work_package_id: 'w-1' });
    expect(liveRpc.mock.calls).toEqual([
      [
        'marketplace_settlement_finalize_v1',
        { p_work_package_id: 'w-1', p_contract_id: 'c-1', p_metadata: source },
      ],
      ['marketplace_settlement_workspace_v1', { p_contract_id: null, p_work_package_id: 'w-1' }],
    ]);
  });

  it('sends the reason when it reverses', async () => {
    answers(
      { ok: true, id: 'w-1', status: 'completed' },
      { ok: true, work_package: { status: 'completed' } },
    );
    await marketplace_settlement_reverse_v1({ work_package_id: 'w-1', reason: 'Billed twice' });
    expect(liveRpc.mock.calls[0]).toEqual([
      'marketplace_settlement_reverse_v1',
      { p_work_package_id: 'w-1', p_reason: 'Billed twice', p_metadata: source },
    ]);
  });

  it('does not report success when the saved status did not change', async () => {
    answers({ ok: true }, { ok: true, work_package: { status: 'completed' } });
    await expect(
      marketplace_settlement_finalize_v1({ contract_id: 'c-1', work_package_id: 'w-1' }),
    ).rejects.toThrow('not confirmed');
  });

  it('keeps the code of a refusal and names a missing permission', async () => {
    answers({ ok: false, error: { code: 'open_dispute_exists' } });
    await expect(
      marketplace_settlement_finalize_v1({ contract_id: 'c-1', work_package_id: 'w-1' }),
    ).rejects.toMatchObject({ code: 'open_dispute_exists' });
    liveRpc.mockRejectedValueOnce(new Error('marketplace_contracts.read capability required'));
    await expect(marketplace_contract_room_v1('c-1')).rejects.toMatchObject({ code: 'not_allowed' });
    liveRpc.mockRejectedValueOnce(new Error('network down'));
    await expect(marketplace_contract_room_v1('c-1')).rejects.toThrow('network down');
  });
});
