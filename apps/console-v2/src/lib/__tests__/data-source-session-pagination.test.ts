import { expect, it, vi } from 'vitest';
import { ui_list_user_sessions_v1 } from '../data-source/platform';

const sessions = vi.hoisted(() => {
  const seen = '2026-12-01T12:00:00Z';
  const row = { user_id: 'target', created_at: seen, updated_at: seen };
  return [
    { ...row, id: 'c', created_at: '2026-12-01T11:00:00Z' },
    { ...row, id: 'a' },
    { ...row, id: '0', user_id: 'other', updated_at: '2026-12-01T12:30:00Z' },
    { ...row, id: 'b' },
  ];
});

vi.mock('../data-source', () => ({
  seed: { user_sessions: sessions },
  liveRpc: async () => null,
}));

it('pages scoped seed sessions by last seen, creation and id even if the boundary is removed', async () => {
  const first = await ui_list_user_sessions_v1('target', 1);
  expect(first).toMatchObject({
    total: 3,
    rows: [{ id: 'b' }],
    has_more: true,
    next_cursor: expect.any(String),
  });
  const second = await ui_list_user_sessions_v1('target', 1, first.next_cursor);
  expect(second).toMatchObject({
    total: 3,
    rows: [{ id: 'a' }],
    has_more: true,
    next_cursor: expect.any(String),
  });
  const last = await ui_list_user_sessions_v1('target', 1, second.next_cursor);
  expect(last).toMatchObject({ total: 3, rows: [{ id: 'c' }], has_more: false, next_cursor: null });

  const boundary = sessions.pop()!;
  try {
    const resumed = await ui_list_user_sessions_v1('target', 2, first.next_cursor);
    expect(resumed).toMatchObject({
      total: 2,
      rows: [{ id: 'a' }, { id: 'c' }],
      has_more: false,
      next_cursor: null,
    });
  } finally {
    sessions.push(boundary);
  }
});

it('sorts all users by last seen before creation time and id', async () => {
  const result = await ui_list_user_sessions_v1(null, 4);
  expect(result.rows.map(({ id }) => id)).toEqual(['0', 'b', 'a', 'c']);
  expect(result).toMatchObject({ total: 4, has_more: false, next_cursor: null });
});

it.each(['invalid!', '[null,0,"id"]', '[0,0,""]'])('rejects malformed seed cursor %s', async (cursor) => {
  await expect(ui_list_user_sessions_v1(null, 1, cursor)).rejects.toThrow(/cursor is invalid/);
});
