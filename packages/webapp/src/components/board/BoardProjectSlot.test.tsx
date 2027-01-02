/**
 * @jest-environment jsdom
 */
import React from 'react';
import { act, fireEvent, render, within } from '@testing-library/react';
import type { FilteredMetadata } from 'boardgame.io';
import { Provider } from 'react-redux';
import BoardProjectSlot from './BoardProjectSlot';
import { makeStore } from '@/lib/store';
import {
  setOwnedContributionInteractive,
  setJoinedContributionInteractive,
  resetAction,
  setProjectSlotsInteractive,
} from '@/lib/reducers/actionStepSlice';
import { toggleProjectSlotSelection } from '@/lib/reducers/projectSlotSlice';
import { ProjectSlotState } from '@/game';

const slot: ProjectSlotState = {
  id: 'projectSlot-0',
  owner: '0',
  ownerToken: 1,
  lastContributor: '0',
  card: {
    id: 'project-test',
    name: '測試專案',
    difficulty: 2,
    description: '',
    requirements: { 工程師: 8, 設計師: 4, 行銷企劃: 4 },
  },
  contributions: [
    // Editable row: current player ('0') already has a worker on 工程師.
    { jobName: '工程師', worker: '0', value: 4 },
    // Non-editable rows: another player's worker, and no worker at all.
    { jobName: '設計師', worker: '1', value: 1 },
  ],
};

const renderSlot = () => {
  const store = makeStore();
  // Contribute-to-owned-projects mode: only the player's own rows get steppers.
  store.dispatch(setOwnedContributionInteractive());
  return render(
    <Provider store={store}>
      <BoardProjectSlot slot={slot} playerID="0" idle={false} />
    </Provider>,
  );
};

describe('BoardProjectSlot requirement rows', () => {
  it('reserves an identical fixed-width control column in every row', () => {
    const { getAllByTestId } = renderSlot();
    const controls = getAllByTestId('contribution-controls');
    expect(controls).toHaveLength(3);
    const widths = controls.map((el) => el.style.width);
    expect(new Set(widths).size).toBe(1);
    expect(widths[0]).not.toBe('');
  });

  it('renders steppers only in editable rows; other rows expose no controls', () => {
    const { getAllByTestId } = renderSlot();
    const controls = getAllByTestId('contribution-controls');
    const withButtons = controls.filter((el) => within(el).queryAllByRole('button').length > 0);
    expect(withButtons).toHaveLength(1);
    expect(within(withButtons[0]).getAllByRole('button')).toHaveLength(2);

    // Placeholder columns are hidden from the a11y tree and contain nothing.
    controls
      .filter((el) => el !== withButtons[0])
      .forEach((el) => {
        expect(el.getAttribute('aria-hidden')).toBe('true');
        expect(el.childElementCount).toBe(0);
      });
  });
});

it('shares the action budget across rows and projects and signals a cap only from an accepted increment', () => {
  const store = makeStore();
  store.dispatch(setOwnedContributionInteractive());
  const cap = jest.fn();
  const nearlyFull = {
    ...slot, contributions: [{ ...slot.contributions[0], value: 7 }, { jobName: '設計師', worker: '0', value: 1 }],
  };
  const { getByTestId } = render(
    <Provider store={store}>
      <BoardProjectSlot slot={nearlyFull} playerID="0" idle={false} contributionMax={3} onContributionCap={cap} />
      <BoardProjectSlot slot={{ ...slot, id: 'second' }} playerID="0" idle={false} contributionMax={3} onContributionCap={cap} />
    </Provider>,
  );
  const first = within(getByTestId(slot.id));
  const second = within(getByTestId('second'));
  const plus = first.getByLabelText('增加 工程師 貢獻') as HTMLButtonElement;
  const minus = first.getByLabelText('減少 工程師 貢獻') as HTMLButtonElement;
  const secondPlus = second.getByTestId('contribution-increment') as HTMLButtonElement;
  expect(minus.disabled).toBe(true);
  fireEvent.click(plus);
  expect(plus.disabled).toBe(true);
  expect(secondPlus.disabled).toBe(false);
  expect(cap).toHaveBeenCalledTimes(1);
  fireEvent.click(first.getByLabelText('增加 設計師 貢獻'));
  fireEvent.click(secondPlus);
  expect(cap).toHaveBeenCalledTimes(2);
  expect(secondPlus.disabled).toBe(true);
  expect((first.getByLabelText('增加 設計師 貢獻') as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(secondPlus);
  expect(cap).toHaveBeenCalledTimes(2);
  fireEvent.click(minus);
  fireEvent.click(plus);
  expect(cap).toHaveBeenCalledTimes(3);
  expect(first.getByText('8/8')).toBeTruthy();
  expect(second.getByText('5/8')).toBeTruthy();
});

it('gates the joined group on the acting worker, drops controls on eligibility loss, and clears fading outside the mode', () => {
  const store = makeStore();
  store.dispatch(setJoinedContributionInteractive());
  const joined = { ...slot, owner: '3' };
  const cards = (eligible = true) => (
    <Provider store={store}>
      <BoardProjectSlot slot={slot} playerID="0" idle={false} contributionMax={5} />
      <BoardProjectSlot
        slot={{ ...joined, id: 'joined', contributions: eligible ? joined.contributions : joined.contributions.slice(1) }}
        playerID="0"
        matchData={[{ id: 0, name: 'Alice' }, { id: 1, name: 'Bob' }, { id: 2, name: 'Charlie' },
          { id: 3, name: 'A fourth player with a long display name' }]}
        idle={false}
        contributionMax={5}
      />
    </Provider>
  );
  const { getByTestId, rerender } = render(cards());
  const ownCard = getByTestId(slot.id);
  const joinedCard = getByTestId('joined');
  expect(ownCard.hasAttribute('data-contribution-faded')).toBe(true);
  expect(within(ownCard).queryByTestId('contribution-increment')).toBeNull();
  expect(joinedCard.hasAttribute('data-contribution-faded')).toBe(false);
  expect(within(joinedCard).getByText('A fourth player with a long display name')).toBeTruthy();
  fireEvent.click(within(joinedCard).getByLabelText('增加 工程師 貢獻'));
  expect(within(joinedCard).getByText('5/8')).toBeTruthy();
  rerender(cards(false));
  expect(joinedCard.hasAttribute('data-contribution-faded')).toBe(true);
  expect(within(joinedCard).queryByTestId('contribution-increment')).toBeNull();
  expect(within(joinedCard).queryByText('5/8')).toBeNull();
  act(() => store.dispatch(resetAction()));
  expect(ownCard.hasAttribute('data-contribution-faded')).toBe(false);
  expect(joinedCard.hasAttribute('data-contribution-faded')).toBe(false);
});

const visualSlot: ProjectSlotState = {
  id: 'project-slot-visual',
  owner: '0',
  ownerToken: 1,
  lastContributor: '1',
  card: {
    id: 'project-visual',
    name: '資料申請小幫手',
    difficulty: 3,
    description: '',
    requirements: { 工程師: 2, 視覺設計: 4, 社群行銷: 3 },
  },
  contributions: [
    { jobName: '工程師', worker: '0', value: 2 },
    { jobName: '視覺設計', worker: '1', value: 3 },
    { jobName: '社群行銷', worker: '0', value: 1 },
  ],
};

const matchData: FilteredMetadata = [
  { id: 0, name: 'Claire' },
  { id: 1, name: 'Eva' },
];

function renderVisualSlot(
  props: Partial<React.ComponentProps<typeof BoardProjectSlot>> = {},
  store = makeStore(),
  width = 1280,
) {
  return render(
    <Provider store={store}>
      <div style={{ width }}>
        <BoardProjectSlot
          slot={visualSlot}
          playerID="0"
          matchData={matchData}
          idle={false}
          {...props}
        />
      </div>
    </Provider>,
  );
}

describe('BoardProjectSlot card content', () => {
  it.each(['0', '1', '2', '3'])('uses scoped seat styling for seat %s initials', (seat) => {
    const { getByTestId, getByLabelText, getByText } = renderVisualSlot({
      slot: {
        ...visualSlot,
        owner: seat,
        contributions: [{ jobName: '工程師', worker: seat, value: 1 }],
      },
    });
    const card = getByTestId(visualSlot.id);
    const initials = card.querySelectorAll('.project-card__seat');
    expect(initials).toHaveLength(2);
    initials.forEach((initial) => expect(initial.getAttribute('data-seat')).toBe(seat));
    expect(getByLabelText(/貢獻 1/).querySelector('.project-card__seat')).toBe(initials[1]);
    if (seat === '0') {
      expect(getByText('YOUR PROJECT').classList.contains('project-card__own')).toBe(true);
    }
  });

  it.each([1, 2, 3])('shows a %i-star difficulty label', (difficulty) => {
    const { getByLabelText } = renderVisualSlot({
      slot: { ...visualSlot, card: { ...visualSlot.card!, difficulty } },
    });
    expect(getByLabelText(`難度 ${difficulty}`).textContent).toBe('★'.repeat(difficulty));
  });

  it('shows the initiator, title, ownership, progress fractions and contributor chips', () => {
    const { getByTestId, getByText, getByLabelText, getByRole } = renderVisualSlot();
    expect(getByTestId(visualSlot.id).getAttribute('data-job-requirements')).toBe(
      JSON.stringify(visualSlot.card!.requirements),
    );
    expect(getByText('Claire')).toBeTruthy();
    expect(getByRole('heading', { name: '資料申請小幫手' })).toBeTruthy();
    expect(getByLabelText('難度 3').textContent).toBe('★★★');
    expect(getByText('YOUR PROJECT')).toBeTruthy();
    ['2/2', '3/4', '1/3'].forEach((fraction) => expect(getByText(fraction)).toBeTruthy());
    expect(getByText('貢獻者 CONTRIBUTORS')).toBeTruthy();
    expect(getByLabelText('Claire 貢獻 3').textContent).toBe('C3');
    expect(getByLabelText('Eva 貢獻 3').textContent).toBe('E3');
  });

  it('shows each job name once beside a decorative avatar, with the full name in the title', () => {
    const { getAllByTestId, container } = renderVisualSlot();
    const names = getAllByTestId('job-name');
    expect(names.length).toBe(3);
    names.forEach((n) => expect(n.getAttribute('title')).toBe(n.textContent));
    expect(container.querySelectorAll('.job-char img[alt=""]').length).toBe(3);
    expect(container.querySelectorAll('.job-char[title]').length).toBe(0);
  });

  it('keeps a five-character name whole in the title and in what a screen reader gets', () => {
    const slot = { ...visualSlot, card: { ...visualSlot.card!, requirements: { 議題工作者: 2, 工程師: 1 } }, contributions: [] };
    const { getAllByText, getByTitle, getByRole } = renderVisualSlot({
      slot, professionPicker: { eligibleJobNames: ['工程師'], selectedJobName: null, onPick: jest.fn() },
    });
    expect(getAllByText('議題工作者')).toEqual([getByTitle('議題工作者')]);
    expect(getByRole('button', { name: /^工程師\s*0\/1$/ })).toBeTruthy();
  });

  it('acts on the card when a job name is clicked, once, and on the row while picking a profession', () => {
    const onIdleTap = jest.fn();
    const onPick = jest.fn();
    const plain = renderVisualSlot({ idle: true, onIdleTap });
    fireEvent.click(plain.getByTitle('視覺設計'));
    expect(onIdleTap).toHaveBeenCalledTimes(1);
    plain.unmount();
    const picking = renderVisualSlot({
      idle: true, onIdleTap, professionPicker: { eligibleJobNames: ['視覺設計'], selectedJobName: null, onPick },
    });
    fireEvent.click(picking.getByTitle('視覺設計'));
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onIdleTap).toHaveBeenCalledTimes(1);
  });

  it('shows a job without a picture as text, once', () => {
    const { getAllByText, queryByTestId } = renderVisualSlot({
      slot: { ...visualSlot, card: { ...visualSlot.card!, requirements: { 測試職業: 2 } }, contributions: [] },
    });
    expect(getAllByText('測試職業')).toHaveLength(1);
    expect(queryByTestId('job-name')).toBeNull();
  });

  it('only marks the current player’s own project', () => {
    const { queryByText } = renderVisualSlot({ playerID: '1' });
    expect(queryByText('YOUR PROJECT')).toBeNull();
  });

  it('does not render an empty slot as a card', () => {
    const { queryByTestId } = renderVisualSlot({ slot: { ...visualSlot, card: undefined } });
    expect(queryByTestId(visualSlot.id)).toBeNull();
  });
});

describe.each([1280, 390])('BoardProjectSlot visual states at %ipx', (width) => {
  it.each(['default', 'focused', 'generalHint', 'jobHint'] as const)(
    'renders %s with its own visual treatment and preserves slot/row selectors',
    (visualState) => {
      const { getByTestId, container } = renderVisualSlot(
        { visualState, hintJobNames: ['視覺設計'] },
        makeStore(),
        width,
      );
      const card = getByTestId(visualSlot.id);
      expect(card.getAttribute('data-visual-state')).toBe(visualState);
      const stateClasses = Array.from(card.classList).filter((name) =>
        ['default', 'focused', 'generalHint', 'jobHint'].some((state) => name === `project-card--${state}`),
      );
      expect(stateClasses).toEqual([`project-card--${visualState}`]);
      expect(container.querySelector('[data-testid^="project-slot-"]')).toBe(card);
      // No steppers, so no row gives up room for them.
      expect(within(card).queryAllByTestId('contribution-controls')).toHaveLength(0);
      // JSDOM has no layout: exercise the responsive hook; shots.mjs checks real overflow.
      expect(card.classList.contains('project-card--compact')).toBe(true);
      expect(card.parentElement!.style.width).toBe(`${width}px`);
      expect(within(card).getByLabelText('難度 3').textContent).toBe('★★★');
      expect(within(card).getByText('3/4')).toBeTruthy();
      expect(within(card).getByLabelText('Eva 貢獻 3')).toBeTruthy();
      const hintedRows = card.querySelectorAll('.project-card__progress-row--hinted');
      // Row hints depend only on hintJobNames, not on the visual state.
      expect(hintedRows).toHaveLength(1);
      expect(within(hintedRows[0] as HTMLElement).getByText('視覺設計')).toBeTruthy();
      expect(hintedRows[0].getAttribute('data-job-hint')).toBe('true');
    },
  );
});

describe('BoardProjectSlot interactions', () => {
  it.each(['Enter', ' '])('selects from a focusable native card button with %p', (key) => {
    const store = makeStore();
    store.dispatch(setProjectSlotsInteractive());
    store.dispatch(toggleProjectSlotSelection('project-slot-other'));
    const onIdleTap = jest.fn();
    const { getByTestId, getByRole } = renderVisualSlot({ idle: true, onIdleTap }, store);
    const card = getByTestId(visualSlot.id);
    const control = getByRole('button', { name: '選擇專案 資料申請小幫手（Claire）' });
    expect(control.tagName).toBe('BUTTON');
    expect(control.getAttribute('type')).toBe('button');
    expect(control.tabIndex).toBe(0);
    expect(control.classList.contains('project-card__control')).toBe(true);
    expect(control.getAttribute('aria-pressed')).toBe('false');
    control.focus();
    expect(document.activeElement).toBe(control);
    // JSDOM does not synthesize native keyboard clicks or paint :focus-visible.
    fireEvent.keyDown(control, { key });
    fireEvent.keyUp(control, { key });
    fireEvent.click(control);
    expect(card.getAttribute('data-visual-state')).toBe('focused');
    expect(control.getAttribute('aria-pressed')).toBe('true');
    expect(store.getState().projectSlots.selectedSlots).toEqual({ [visualSlot.id]: true });
    expect(onIdleTap).not.toHaveBeenCalled();
    fireEvent.click(control);
    expect(card.getAttribute('data-visual-state')).toBe('default');
    expect(control.getAttribute('aria-pressed')).toBe('false');
  });

  it('allows an explicit visual state to override selection without changing selection behavior', () => {
    const store = makeStore();
    store.dispatch(setProjectSlotsInteractive());
    store.dispatch(toggleProjectSlotSelection(visualSlot.id));
    const { getByTestId, getByRole } = renderVisualSlot({ visualState: 'generalHint' }, store);
    const card = getByTestId(visualSlot.id);
    expect(card.getAttribute('data-visual-state')).toBe('generalHint');
    fireEvent.click(getByRole('button', { name: '選擇專案 資料申請小幫手（Claire）' }));
    expect(store.getState().projectSlots.selectedSlots).toEqual({});
    expect(card.getAttribute('data-visual-state')).toBe('generalHint');
  });

  it.each(['Enter', ' '])('keeps idle tap inference through the native button with %p', (key) => {
    const onIdleTap = jest.fn();
    const { getByRole } = renderVisualSlot({ idle: true, onIdleTap });
    const control = getByRole('button', { name: '查看專案 資料申請小幫手（Claire）' });
    expect(control.tagName).toBe('BUTTON');
    expect(control.tabIndex).toBe(0);
    expect(control.hasAttribute('aria-pressed')).toBe(false);
    expect(control.classList.contains('project-card__control')).toBe(true);
    control.focus();
    expect(document.activeElement).toBe(control);
    fireEvent.keyDown(control, { key });
    fireEvent.keyUp(control, { key });
    fireEvent.click(control);
    expect(onIdleTap).toHaveBeenCalledWith(visualSlot);
    expect(onIdleTap).toHaveBeenCalledTimes(1);
  });

  it.each([
    { idle: false },
    { idle: true },
    { idle: false, onIdleTap: jest.fn() },
  ])('exposes no card button when it is not clickable (%p)', (props) => {
    const { queryByRole, getByTestId } = renderVisualSlot(props);
    expect(queryByRole('button')).toBeNull();
    expect(getByTestId(visualSlot.id).tabIndex).toBe(-1);
  });

  it('keeps only the independent steppers in the tab order during contribution', () => {
    const { getAllByRole, queryByRole } = renderSlot();
    expect(queryByRole('button', { name: /專案/ })).toBeNull();
    expect(getAllByRole('button')).toHaveLength(2);
    const increment = getAllByRole('button')[1];
    expect(increment.tabIndex).toBe(0);
    increment.focus();
    expect(document.activeElement).toBe(increment);
  });

  it('keeps stepper updates in the fraction, committed-only chips, and click isolation', () => {
    const store = makeStore();
    store.dispatch(setOwnedContributionInteractive());
    const onIdleTap = jest.fn();
    const { getByRole, getByText, getByLabelText } = renderVisualSlot({ idle: true, onIdleTap }, store);
    expect((getByRole('button', { name: '增加 工程師 貢獻' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(getByRole('button', { name: '增加 社群行銷 貢獻' }));
    expect(getByText('2/3')).toBeTruthy();
    expect(getByLabelText('Claire 貢獻 3')).toBeTruthy();
    fireEvent.click(getByRole('button', { name: '減少 社群行銷 貢獻' }));
    expect(getByText('1/3')).toBeTruthy();
    expect(onIdleTap).not.toHaveBeenCalled();
    const cardControl = getByRole('button', { name: '查看專案 資料申請小幫手（Claire）' });
    const increment = getByRole('button', { name: '增加 社群行銷 貢獻' });
    expect(cardControl.contains(increment)).toBe(false);
    expect(increment.parentElement!.closest('button')).toBeNull();
    expect(increment.classList.contains('project-card__stepper')).toBe(true);
  });

  it('lets the profession picker replace the hinted rows', () => {
    const onPick = jest.fn();
    const onIdleTap = jest.fn();
    const { getByTestId, queryByTestId } = renderVisualSlot({
      idle: true,
      onIdleTap,
      hintJobNames: ['視覺設計'],
      professionPicker: {
        eligibleJobNames: ['視覺設計', '社群行銷'],
        selectedJobName: '社群行銷',
        onPick,
      },
    });
    const hintedRow = getByTestId('profession-target-視覺設計');
    expect(hintedRow.classList.contains('project-card__progress-row--hinted')).toBe(false);
    expect(hintedRow.getAttribute('aria-pressed')).toBe('false');
    expect(within(hintedRow).getAllByText('視覺設計')).toHaveLength(1);
    expect(hintedRow.closest('button')).toBeNull();
    expect(getByTestId('profession-target-社群行銷').getAttribute('aria-pressed')).toBe('true');
    expect(queryByTestId('profession-target-工程師')).toBeNull();
    fireEvent.click(hintedRow);
    expect(onPick).toHaveBeenCalledWith('視覺設計');
    expect(onIdleTap).not.toHaveBeenCalled();
  });
});

describe('BoardProjectSlot join availability', () => {
  it('fades an unavailable card and removes its select button', () => {
    const store = makeStore();
    store.dispatch(setProjectSlotsInteractive());
    const { getByTestId, queryByRole } = renderVisualSlot({ unavailable: true }, store);
    const card = getByTestId(visualSlot.id);
    expect(card.hasAttribute('data-contribution-faded')).toBe(true);
    expect(card.getAttribute('data-join-unavailable')).toBe('true');
    expect(queryByRole('button', { name: /選擇專案/ })).toBeNull();
  });

  it('keeps the select button on an available card', () => {
    const store = makeStore();
    store.dispatch(setProjectSlotsInteractive());
    const { getByTestId, getByRole } = renderVisualSlot({ hintJobNames: ['視覺設計'] }, store);
    expect(getByTestId(visualSlot.id).hasAttribute('data-join-unavailable')).toBe(false);
    expect(getByRole('button', { name: /選擇專案/ })).toBeTruthy();
  });
});
