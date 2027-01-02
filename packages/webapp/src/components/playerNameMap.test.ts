import type { FilteredMetadata } from 'boardgame.io';
import { getPlayerName } from './playerNameMap';

const seats = (...values: object[]) => values.map((value, id) => ({ id, ...value })) as unknown as FilteredMetadata;

describe('getPlayerName', () => {
  it('uses the stub names only in a session where no seat has lobby data', () => {
    expect(getPlayerName(undefined, '1')).toBe('Bob');
    expect(getPlayerName(seats({}, { isConnected: true }), '1')).toBe('Bob');
    expect(getPlayerName(seats({ name: '阿村' }, {}), '1')).toBe('玩家 1');
  });

  it('prefers the lobby name, then the saved one, and ignores anything that is not text', () => {
    expect(getPlayerName(seats({ name: ' 阿村 ', data: { displayName: '舊名' } }), '0')).toBe('阿村');
    expect(getPlayerName(seats({ data: { displayName: '舊名' } }), '0')).toBe('舊名');
    expect(getPlayerName(seats({ name: { nested: true } }), '0')).toBe('玩家 0');
  });
});
