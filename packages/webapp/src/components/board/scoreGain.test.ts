import {
  formatScoreGain, getScoreGain, initialScoreGainState, orderGains, scoreGainReducer,
} from './scoreGain';

describe('getScoreGain', () => {
  it.each([[0, 1, 1], [3, 5, 2], [4, 16, 12]])('%i -> %i is +%i', (a, b, gain) => {
    expect(getScoreGain(a, b)).toBe(gain);
  });
  it('is silent for equal, decreasing and unknown totals', () => {
    expect(getScoreGain(3, 3)).toBe(0);
    expect(getScoreGain(5, 2)).toBe(0);
    expect(getScoreGain(undefined, 2)).toBe(0);
    expect(getScoreGain(2, undefined)).toBe(0);
  });
  it('formats the label, with a name for another player', () => {
    expect(formatScoreGain(12)).toBe('影響力+12');
    expect(formatScoreGain(2, '小明')).toBe('小明 影響力+2');
  });
});

it('orders one update with the viewer first, then by seat', () => {
  expect(orderGains({ 0: 1, 1: 2, 2: 3 }, '2')).toEqual([
    { playerID: '2', amount: 3 }, { playerID: '0', amount: 1 }, { playerID: '1', amount: 2 },
  ]);
});

describe('scoreGainReducer', () => {
  it('queues gains in order and advances on expiry', () => {
    let s = scoreGainReducer(initialScoreGainState, { type: 'gain', playerID: '0', amount: 2 });
    s = scoreGainReducer(s, { type: 'gain', playerID: '1', amount: 1 });
    expect(s.active).toBeNull();
    s = scoreGainReducer(s, { type: 'next' });
    expect(s.active).toMatchObject({ playerID: '0', amount: 2 });
    expect(scoreGainReducer(s, { type: 'next' })).toBe(s);
    expect(scoreGainReducer(s, { type: 'expire', id: 99 })).toBe(s);
    s = scoreGainReducer(s, { type: 'expire', id: s.active!.id });
    expect(s.active).toBeNull();
    s = scoreGainReducer(s, { type: 'next' });
    expect(s.active).toMatchObject({ playerID: '1', amount: 1 });
    s = scoreGainReducer(s, { type: 'expire', id: s.active!.id });
    expect(scoreGainReducer(s, { type: 'next' })).toMatchObject({ active: null, queue: [] });
  });
  it('reset clears active and queue', () => {
    let s = scoreGainReducer(initialScoreGainState, { type: 'gain', playerID: '0', amount: 2 });
    s = scoreGainReducer(s, { type: 'gain', playerID: '1', amount: 1 });
    s = scoreGainReducer(s, { type: 'next' });
    s = scoreGainReducer(s, { type: 'reset' });
    expect(s.active).toBeNull();
    expect(s.queue).toEqual([]);
  });
});
