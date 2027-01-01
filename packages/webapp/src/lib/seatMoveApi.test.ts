/** @jest-environment jsdom */
import { checkSeat, fetchMySeat, moveSeat } from './seatMoveApi';

jest.mock('@/lib/getHostToken', () => ({ hostTokenInit: jest.fn(async () => ({ headers: { Authorization: 'Bearer t' } })) }));

const reply = (status: number, body?: unknown): jest.Mock =>
  jest.fn(async (..._args: unknown[]) => ({ ok: status < 300, status, json: async () => { if (body === undefined) throw new Error('no body'); return body; } }));
const use = (fetchMock: jest.Mock) => { (globalThis as { fetch: unknown }).fetch = fetchMock; };

test('a bare 404 is an old server, a coded one is "no seat"', async () => {
  use(reply(404));
  await expect(fetchMySeat('m')).resolves.toEqual({ ok: false, reason: 'unsupported' });
  use(reply(404, { code: 'NO_SEAT' }));
  await expect(fetchMySeat('m')).resolves.toEqual({ ok: false, reason: 'no-seat' });
});

test.each([
  [401, undefined, 'unauthorized'], [429, { code: 'RATE_LIMITED' }, 'limited'], [503, { code: 'UNAVAILABLE' }, 'unavailable'],
  [409, { code: 'SEAT_CONNECTED' }, 'connected'], [409, { code: 'SEAT_CHANGED' }, 'changed'], [500, undefined, 'failed'],
])('status %s maps to %s', async (status, body, reason) => {
  use(reply(status, body));
  await expect(moveSeat('m', '1', 0, false)).resolves.toEqual({ ok: false, reason });
});

test('sends the expected version and confirmation, and check needs no token', async () => {
  const fetchMock = reply(200, { playerID: '1', playerCredentials: 'c', playerName: 'Bob', seatVersion: 1 });
  use(fetchMock);
  await expect(moveSeat('m 1', '1', 0, true)).resolves.toMatchObject({ ok: true });
  expect(fetchMock.mock.calls[0]).toEqual([expect.stringContaining('/m%201/seats/1/move'), expect.objectContaining({
    method: 'POST', body: JSON.stringify({ confirm: true, expectedSeatVersion: 0 }),
  })]);
  const check = reply(200, { current: true, seatVersion: 2 });
  use(check);
  await expect(checkSeat('m', '1', 'cred')).resolves.toEqual({ ok: true, value: { current: true, seatVersion: 2 } });
  expect(JSON.stringify(check.mock.calls[0][1])).not.toContain('Authorization');
});

test('a malformed success or a network error is a failure, not a crash', async () => {
  use(reply(200, { nope: true }));
  await expect(fetchMySeat('m')).resolves.toEqual({ ok: false, reason: 'failed' });
  use(jest.fn(async () => { throw new TypeError('offline'); }));
  await expect(checkSeat('m', '1', 'c')).resolves.toEqual({ ok: false, reason: 'failed' });
});
