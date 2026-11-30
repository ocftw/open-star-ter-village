import { memberCallback, memberEntry } from './memberCallback';

test.each([
  ['https://example.test/lobby', '/lobby'],
  ['//example.test/lobby', '/lobby'],
  ['/\\example.test', '/lobby'],
  ['/lobby?intent=join&room=../example', '/lobby'],
  ['/lobby?intent=join&room=room_1&credentials=private', '/lobby?intent=join&room=room_1'],
  ['/lobby?intent=create&return=https://example.test', '/lobby?intent=create'],
  ['/game/match-1?credentials=private', '/game/match-1'],
])('restricts the callback %s to the intended task', (callback, destination) => {
  expect(memberCallback(callback)).toBe(destination);
});

test('keeps the pending join when building a retry link', () => {
  const destination = '/lobby?intent=join&room=room_1';
  const url = new URL(memberEntry('/sign-in', destination, 'retry'), 'https://example.test');
  expect(url.pathname).toBe('/sign-in');
  expect(url.searchParams.get('callbackUrl')).toBe(destination);
  expect(url.searchParams.get('error')).toBe('retry');
});
