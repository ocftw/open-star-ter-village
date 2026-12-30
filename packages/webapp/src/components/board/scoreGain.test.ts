import {
  formatScoreGain, getScoreGain, initialScoreGainState, scoreGainReducer,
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
  it('formats the label', () => expect(formatScoreGain(12)).toBe('影響力+12'));
});

describe('scoreGainReducer', () => {
  it('queues gains in order and advances on expiry', () => {
    let s = scoreGainReducer(initialScoreGainState, { type: 'gain', amount: 2 });
    s = scoreGainReducer(s, { type: 'gain', amount: 1 });
    expect(s.active?.amount).toBe(2);
    s = scoreGainReducer(s, { type: 'expire', id: 99 });
    expect(s.active?.amount).toBe(2);
    s = scoreGainReducer(s, { type: 'expire', id: s.active!.id });
    expect(s.active?.amount).toBe(1);
    s = scoreGainReducer(s, { type: 'expire', id: s.active!.id });
    expect(s.active).toBeNull();
  });
  it('reset clears active and queue', () => {
    let s = scoreGainReducer(initialScoreGainState, { type: 'gain', amount: 2 });
    s = scoreGainReducer(s, { type: 'gain', amount: 1 });
    s = scoreGainReducer(s, { type: 'reset' });
    expect(s.active).toBeNull();
    expect(s.queue).toEqual([]);
  });
});
