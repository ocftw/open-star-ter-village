/** @jest-environment jsdom */
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import MobileActionDock from './MobileActionDock';

it('has two labelled slots wired to the callbacks and toggles the sheet', () => {
  const toggle = jest.fn();
  const end = jest.fn();
  const { rerender } = render(<MobileActionDock open={false} onToggleAction={toggle} onEndTurn={end} sheet={<p>panel</p>} />);
  const action = screen.getByRole('button', { name: '行動' });
  expect(action.getAttribute('aria-expanded')).toBe('false');
  expect(screen.getByTestId('mobile-action-sheet').hasAttribute('hidden')).toBe(true);
  fireEvent.click(action);
  fireEvent.click(screen.getByRole('button', { name: '結束我的回合' }));
  expect(toggle).toHaveBeenCalledTimes(1);
  expect(end).toHaveBeenCalledTimes(1);
  rerender(<MobileActionDock open onToggleAction={toggle} onEndTurn={end} sheet={<p>panel</p>} />);
  expect(action.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByTestId('mobile-action-sheet').hasAttribute('hidden')).toBe(false);
  expect(action.getAttribute('aria-controls')).toBe(screen.getByTestId('mobile-action-sheet').id);
});

it('keeps the sheet mounted while closed and disables both slots when the viewer cannot act', () => {
  render(<MobileActionDock open={false} disabled onToggleAction={jest.fn()} onEndTurn={jest.fn()} sheet={<p>panel</p>} />);
  expect(screen.getByText('panel')).toBeTruthy();
  expect((screen.getByRole('button', { name: '行動' }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole('button', { name: '結束我的回合' }) as HTMLButtonElement).disabled).toBe(true);
});

it('keeps the right label 結束我的回合 and swaps only the left label to 收起行動', () => {
  const end = jest.fn();
  const { rerender } = render(<MobileActionDock open={false} onToggleAction={jest.fn()} onEndTurn={end} />);
  expect(screen.getByTestId('dock-action').textContent).toBe('行動');
  rerender(<MobileActionDock open onToggleAction={jest.fn()} onEndTurn={end} />);
  expect(screen.getByTestId('dock-action').textContent).toBe('收起行動');
  expect(screen.getByTestId('dock-end-turn').textContent).toBe('結束我的回合');
  fireEvent.click(screen.getByTestId('dock-end-turn'));
  expect(end).toHaveBeenCalledTimes(1);
});

it('disables 收起行動 while the START flow pins the sheet open and leaves 結束我的回合 enabled', () => {
  const toggle = jest.fn();
  render(
    <MobileActionDock open actionLocked onToggleAction={toggle} onEndTurn={jest.fn()} sheet={<p>panel</p>} />,
  );
  const action = screen.getByTestId('dock-action') as HTMLButtonElement;
  expect(action.textContent).toBe('收起行動');
  expect(action.disabled).toBe(true);
  expect(action.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByTestId('mobile-action-sheet').hasAttribute('hidden')).toBe(false);
  fireEvent.click(action);
  expect(toggle).not.toHaveBeenCalled();
  expect((screen.getByRole('button', { name: '結束我的回合' }) as HTMLButtonElement).disabled).toBe(false);
});

it('Escape anywhere folds the sheet and returns focus to the toggle, but yields to open dialogs', () => {
  const close = jest.fn();
  const { rerender } = render(
    <>
      <button type="button">outside</button>
      <MobileActionDock open onToggleAction={jest.fn()} onEndTurn={jest.fn()} onClose={close} sheet={<p>panel</p>} />
    </>,
  );
  const dialog = document.createElement('dialog');
  dialog.setAttribute('open', '');
  document.body.appendChild(dialog);
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(close).not.toHaveBeenCalled();
  dialog.remove();
  screen.getByText('outside').focus();
  fireEvent.keyDown(screen.getByText('outside'), { key: 'Escape' });
  expect(close).toHaveBeenCalledTimes(1);
  rerender(
    <>
      <button type="button">outside</button>
      <MobileActionDock open={false} onToggleAction={jest.fn()} onEndTurn={jest.fn()} onClose={close} sheet={<p>panel</p>} />
    </>,
  );
  expect(document.activeElement).toBe(screen.getByTestId('dock-action'));
});

it('folding while focus is on 結束我的回合 returns focus to the left toggle', () => {
  const { rerender } = render(<MobileActionDock open onToggleAction={jest.fn()} onEndTurn={jest.fn()} onClose={jest.fn()} />);
  screen.getByTestId('dock-end-turn').focus();
  rerender(<MobileActionDock open={false} onToggleAction={jest.fn()} onEndTurn={jest.fn()} onClose={jest.fn()} />);
  expect(document.activeElement).toBe(screen.getByTestId('dock-action'));
});

it('moves focus to the end-turn confirmation after the right button opens it', () => {
  jest.useFakeTimers();
  render(
    <MobileActionDock open onToggleAction={jest.fn()} onEndTurn={jest.fn()} sheet={<button data-testid="ca-confirm">確認結束</button>} />,
  );
  fireEvent.click(screen.getByTestId('dock-end-turn'));
  act(() => { jest.runAllTimers(); });
  expect(document.activeElement).toBe(screen.getByTestId('ca-confirm'));
  jest.useRealTimers();
});
