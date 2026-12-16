export interface Deck<T> {
  drawPile: T[];
  discardPile: T[];
}

const initialState = <T>(): Deck<T> => ({
  drawPile: [],
  discardPile: [],
});

const initialize = <T>(state: Deck<T>, cards: T[]): void => {
  state.drawPile = cards;
  state.discardPile = [];
}

const moveDiscardPileUnderDrawPile = <T>(state: Deck<T>): void => {
  state.drawPile.push(...state.discardPile);
  state.discardPile = [];
}

const draw = <T>(state: Deck<T>, n: number): void => {
  state.drawPile = state.drawPile.slice(n);
}

const discard = <T>(state: Deck<T>, discards: T[]): void => {
  state.discardPile.push(...discards);
}

const peek = <T>(state: Deck<T>, n: number): T[] => {
  return state.drawPile.slice(0, n);
}

/**
 * Draws `n` cards, recycling the discard pile when the draw pile alone is too short.
 * The remaining draw pile is dealt first; the shuffled discards go beneath it.
 */
const drawWithRecycledDiscards = <T>(state: Deck<T>, n: number, shuffle: (cards: T[]) => T[]): T[] => {
  if (state.drawPile.length < n) {
    state.discardPile = shuffle(state.discardPile);
    moveDiscardPileUnderDrawPile(state);
  }
  const cards = peek(state, n);
  draw(state, n);
  return cards;
}

const DeckSlice = {
  initialState,
  mutators: {
    initialize,
    moveDiscardPileUnderDrawPile,
    draw,
    drawWithRecycledDiscards,
    discard,
  },
  selectors: {
    peek,
  },
};

export const DeckMutator = DeckSlice.mutators;
export const DeckSelector = DeckSlice.selectors;
export default DeckSlice;
