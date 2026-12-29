/**
 * @jest-environment jsdom
 */
import React from 'react';
import { fireEvent, render } from '@testing-library/react';
import TutorialDialog from './TutorialDialog';
import { DESKTOP_TUTORIAL_TEXT, MOBILE_TUTORIAL_TEXT } from './tutorialContent';

beforeAll(() => {
  // jsdom lacks <dialog> modal methods.
  HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); };
});

describe('TutorialDialog (#519)', () => {
  it('is an accessibly named dialog containing the exact desktop text', () => {
    const { getByRole, getByTestId } = render(<TutorialDialog open onClose={jest.fn()} />);
    expect(getByRole('dialog', { name: '新手教學', hidden: true })).toBeTruthy();
    expect(getByTestId('tutorial-body').textContent).toBe(DESKTOP_TUTORIAL_TEXT);
  });

  it('renders the mobile variant and keeps COST in a nowrap span', () => {
    const { getByTestId } = render(<TutorialDialog open onClose={jest.fn()} variant="mobile" />);
    const body = getByTestId('tutorial-body');
    expect(body.textContent).toBe(MOBILE_TUTORIAL_TEXT);
    expect(body.querySelector('.tutorial-cost')?.textContent).toBe('COST');
  });

  it('closes via 關閉 and Escape (cancel)', () => {
    const onClose = jest.fn();
    const { getByTestId } = render(<TutorialDialog open onClose={onClose} />);
    fireEvent.click(getByTestId('tutorial-close'));
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent(getByTestId('tutorial-dialog'), new Event('cancel', { cancelable: true }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('renders nothing when closed', () => {
    const { queryByTestId } = render(<TutorialDialog open={false} onClose={jest.fn()} />);
    expect(queryByTestId('tutorial-dialog')).toBeNull();
  });
});
