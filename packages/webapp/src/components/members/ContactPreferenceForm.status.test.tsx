/** @jest-environment jsdom */
import { render } from '@testing-library/react';
import ContactPreferenceForm from './ContactPreferenceForm';

let mockState: 'save' | null = null;
jest.mock('react-dom', () => ({
  ...jest.requireActual('react-dom'),
  useFormState: () => [mockState, undefined],
  useFormStatus: () => ({ pending: false }),
}));

test('a failed save drops the last save from the URL, so its status cannot sit beside the error', () => {
  window.history.replaceState(null, '', '/account?saved=contact-in');
  const { rerender } = render(<ContactPreferenceForm action={jest.fn()} optedIn />);
  expect(window.location.search).toBe('?saved=contact-in');
  mockState = 'save';
  rerender(<ContactPreferenceForm action={jest.fn()} optedIn />);
  expect(window.location.pathname + window.location.search).toBe('/account');
});
