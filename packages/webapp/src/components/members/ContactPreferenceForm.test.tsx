import { renderToStaticMarkup } from 'react-dom/server';
import ContactPreferenceForm from './ContactPreferenceForm';

let mockState: 'save' | null = null;
let mockPending = false;
jest.mock('react-dom', () => ({
  ...jest.requireActual('react-dom'),
  useFormState: (action: unknown) => [mockState, action],
  useFormStatus: () => ({ pending: mockPending }),
}));

const action = jest.fn();
beforeEach(() => { mockState = null; mockPending = false; });

test('opted in posts off and offers opt out without privacy text', () => {
  const markup = renderToStaticMarkup(<ContactPreferenceForm action={action} optedIn />);
  expect(markup).toContain('name="contactOptIn" value="off"');
  // Same consent sentence as onboarding, since both record the same CONSENT_VERSION.
  expect(markup).toContain('寄送 OCF 最新消息與教學素材給我 · Send me OCF news and teaching materials');
  expect(markup).toContain('<strong>已訂閱 · Opted in</strong>');
  expect(markup).toContain('取消訂閱 · Opt out');
  expect(markup).not.toContain('隱私權聲明');
});

test('opted out posts on and shows the privacy link or pending text', () => {
  const link = renderToStaticMarkup(<ContactPreferenceForm action={action} optedIn={false} privacyURL="https://x.test/p" />);
  expect(link).toContain('value="on"');
  expect(link).toContain('href="https://x.test/p"');
  const pending = renderToStaticMarkup(<ContactPreferenceForm action={action} optedIn={false} />);
  expect(pending).toContain('隱私權聲明待公布 · Privacy notice pending');
});

test('shows saving while pending and the alert on save error', () => {
  mockPending = true; mockState = 'save';
  const markup = renderToStaticMarkup(<ContactPreferenceForm action={action} optedIn={false} />);
  expect(markup).toContain('儲存中… · Saving…');
  expect(markup).toContain('role="alert"');
  expect(markup).toContain('Could not save your preference. Try again.');
});
