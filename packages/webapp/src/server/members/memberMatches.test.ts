import { memberDatabase } from './database';
import { listOngoingSeats, ONGOING_SEATS_SQL } from './memberMatches';

jest.mock('./database', () => ({ memberDatabase: jest.fn() }));

const query = jest.fn();
beforeEach(() => {
  query.mockReset();
  jest.mocked(memberDatabase).mockReset().mockResolvedValue({ query } as never);
});

test('maps rows to the fields the lobby shows', async () => {
  query.mockResolvedValue({ rows: [{ match_id: 'm1', created_at: new Date('2027-01-01T01:02:03Z'), player_id: '1', player_name: 'Dana', other_players: ['Kai'] }] });
  await expect(listOngoingSeats('member-1')).resolves.toEqual([
    { matchID: 'm1', createdAt: '2027-01-01T01:02:03.000Z', playerName: 'Dana', otherPlayers: ['Kai'], playerID: '1' },
  ]);
  expect(query).toHaveBeenCalledWith(ONGOING_SEATS_SQL, ['member-1', 24, '1']);
});

test('the query reads no credentials and never returns the whole metadata', () => {
  expect(ONGOING_SEATS_SQL).not.toMatch(/credentials/i);
  expect(ONGOING_SEATS_SQL).not.toMatch(/select[^;]*\bm\.metadata\s*(,|\bfrom)/i);
  expect(ONGOING_SEATS_SQL).toMatch(/s\.user_id = \$1/);
  expect(ONGOING_SEATS_SQL).toMatch(/is_gameover = false/);
  expect(ONGOING_SEATS_SQL).toMatch(/abandoned_at is null/);
  expect(ONGOING_SEATS_SQL).toMatch(/credential_hash is not null/);
  expect(ONGOING_SEATS_SQL).toMatch(/order by m\.created_at desc\s+limit 10/);
});

test('a failed query rejects so the page can show its notice', async () => {
  query.mockRejectedValue(new Error('down'));
  await expect(listOngoingSeats('member-1')).rejects.toThrow('down');
});
