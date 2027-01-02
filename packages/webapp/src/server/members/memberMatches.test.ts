import { memberDatabase } from './database';
import { listOngoingSeats, listMemberMatches, ONGOING_SEATS_SQL, MATCH_HISTORY_SQL } from './memberMatches';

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

const selectList = (sql: string) => sql.slice(0, sql.indexOf('from match_seats'));

test('the query compares credentials but never selects them or the whole metadata', () => {
  expect(selectList(ONGOING_SEATS_SQL)).not.toMatch(/credentials/i);
  expect(ONGOING_SEATS_SQL).toMatch(/s\.credential_hash = osv_seat_credential_key\(/);
  expect(ONGOING_SEATS_SQL).not.toMatch(/\bstate\b/);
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

describe('listMemberMatches', () => {
  const seats = { '0': { name: 'Dana', displayName: null }, '1': { name: 'Kai', displayName: null } };
  const board = { '0': 30, '1': 30, '2': 10 };
  const row = (over: Record<string, unknown> = {}) => ({
    match_id: 'm1', created_at: new Date('2027-01-01T01:02:03Z'), updated_at: new Date('2027-01-01T02:00:00Z'),
    is_gameover: false, game_version: '1', player_id: '0', resumable: false,
    result: null, score_board: null, gameover: null, seats, ...over,
  });
  const finished = (over: Record<string, unknown> = {}) => row({
    is_gameover: true, score_board: board, gameover: { x: 1 },
    seats: { ...seats, '2': { name: 'Lee', displayName: null } }, ...over,
  });

  it('labels ongoing, unfinished and finished matches', async () => {
    query.mockResolvedValue({ rows: [row({ resumable: true }), row({ match_id: 'm2' }), finished({ match_id: 'm3' })] });
    const { entries } = await listMemberMatches('member-1', 1);
    expect(entries.map((e) => e.status)).toEqual(['ongoing', 'unfinished', 'finished']);
    expect(entries[0]).toMatchObject({ hasResult: false, players: [{ nickname: 'Dana', isMe: true }, { nickname: 'Kai', isMe: false }] });
    expect(JSON.stringify(entries)).not.toMatch(/member-1/);
  });

  it('ranks ties equally and computes old rows without players', async () => {
    query.mockResolvedValue({ rows: [finished({ player_id: '1' }), finished({ player_id: '2' })] });
    const { entries } = await listMemberMatches('member-1', 1);
    expect(entries[0]).toMatchObject({ hasResult: true, myRank: 1, myScore: 30 });
    expect(entries[1]).toMatchObject({ myRank: 3, myScore: 10 });
    expect(entries[0].players.map((p) => [p.nickname, p.score, p.rank])).toEqual([['Dana', 30, 1], ['Kai', 30, 1], ['Lee', 10, 3]]);
  });

  it('uses a stored summary only when it matches the scoreboard', async () => {
    const forged = { version: 1, endedAt: 1, winners: ['2'], players: [{ playerID: '2', nickname: 'Forged', score: 99, rank: 1 }] };
    query.mockResolvedValue({ rows: [finished({ result: forged })] });
    const got = (await listMemberMatches('member-1', 1)).entries[0];
    expect(got.players.map((p) => p.nickname)).not.toContain('Forged');
    expect(got.myScore).toBe(30);
  });

  it('lists a finished match of another version or without scores as finished, without a result', async () => {
    query.mockResolvedValue({ rows: [finished({ game_version: '0' }), finished({ match_id: 'm2', score_board: null })] });
    const { entries } = await listMemberMatches('member-1', 1);
    for (const entry of entries) {
      expect(entry).toMatchObject({ status: 'finished', hasResult: false });
      expect(entry.myScore).toBeUndefined();
      expect(entry.players.every((p) => p.score === undefined)).toBe(true);
    }
    expect(entries[0].players.map((p) => p.nickname)).toEqual(['Dana', 'Kai', 'Lee']);
  });

  it('pages by 20 and reads one more row to find a next page', async () => {
    query.mockResolvedValue({ rows: Array.from({ length: 21 }, (_, i) => row({ match_id: `m${i}` })) });
    const result = await listMemberMatches('member-1', 3);
    expect(result.entries).toHaveLength(20);
    expect(result.hasNext).toBe(true);
    expect(query).toHaveBeenCalledWith(MATCH_HISTORY_SQL, ['member-1', 24, '1', 21, 40]);
  });

  it('only the member parameter selects rows, and no whole metadata or credential is selected', () => {
    expect(MATCH_HISTORY_SQL).toMatch(/s\.user_id = \$1/);
    expect(MATCH_HISTORY_SQL).toMatch(/order by m\.created_at desc, m\.match_id desc/);
    expect(selectList(MATCH_HISTORY_SQL)).not.toMatch(/\bm\.metadata\s*(,|\))/);
    // Credentials appear only inside the comparison with the link's hash, never as a column.
    expect(MATCH_HISTORY_SQL.replace(/osv_seat_credential_key\([^)]*\)/g, '')).not.toMatch(/credentials/i);
    expect(selectList(MATCH_HISTORY_SQL)).not.toMatch(/\bu\.|user_id/);
    expect(MATCH_HISTORY_SQL).toMatch(/s\.credential_hash is not null/);
  });
});
