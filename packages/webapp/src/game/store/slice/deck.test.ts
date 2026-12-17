import { Deck, DeckMutator } from './deck';

const reverse = <T>(cards: T[]): T[] => [...cards].reverse();

describe('drawWithRecycledDiscards', () => {
  it('leaves the discard pile alone while the draw pile has enough cards', () => {
    const deck: Deck<string> = { drawPile: ['a', 'b'], discardPile: ['x'] };
    expect(DeckMutator.drawWithRecycledDiscards(deck, 2, reverse)).toEqual(['a', 'b']);
    expect(deck).toEqual({ drawPile: [], discardPile: ['x'] });
  });

  it('deals the remaining draw pile first, then the shuffled discards', () => {
    const deck: Deck<string> = { drawPile: ['a'], discardPile: ['x', 'y', 'z'] };
    expect(DeckMutator.drawWithRecycledDiscards(deck, 3, reverse)).toEqual(['a', 'z', 'y']);
    expect(deck).toEqual({ drawPile: ['x'], discardPile: [] });
  });

  it('deals what exists when both piles together are too short', () => {
    const deck: Deck<string> = { drawPile: ['a'], discardPile: ['x'] };
    expect(DeckMutator.drawWithRecycledDiscards(deck, 5, reverse)).toEqual(['a', 'x']);
    expect(deck).toEqual({ drawPile: [], discardPile: [] });
  });
});
