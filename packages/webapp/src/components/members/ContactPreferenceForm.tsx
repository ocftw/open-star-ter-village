'use client';

import { useEffect } from 'react';
import { useFormState, useFormStatus } from 'react-dom';
import { StickerButton } from '@/components/design';

export type ContactPreferenceError = 'save' | null;

function SubmitPreference({ optedIn }: { optedIn: boolean }) {
  const { pending } = useFormStatus();
  return (
    <StickerButton type="submit" size="sm" variant={optedIn ? 'ghost' : 'primary'} disabled={pending}>
      {pending ? '儲存中… · Saving…' : optedIn ? '取消訂閱 · Opt out' : '訂閱 · Opt in'}
    </StickerButton>
  );
}

export default function ContactPreferenceForm({
  action, optedIn, privacyURL,
}: {
  action: (previous: ContactPreferenceError, form: FormData) => Promise<ContactPreferenceError>;
  optedIn: boolean;
  privacyURL?: string;
}) {
  const [result, submit] = useFormState(action, null);
  // Drop `?saved=` so an earlier save's status cannot sit beside this error. Not on submit: a URL change
  // while the action runs makes Next.js discard its redirect.
  useEffect(() => {
    if (result === 'save') window.history.replaceState(null, '', window.location.pathname);
  }, [result]);
  return (
    <form action={submit} className="member-card-actions">
      <input type="hidden" name="contactOptIn" value={optedIn ? 'off' : 'on'} />
      <p>寄送 OCF 最新消息與教學素材給我 · Send me OCF news and teaching materials<br />
        <strong>{optedIn ? '已訂閱 · Opted in' : '未訂閱 · Opted out'}</strong>
      </p>
      {result === 'save' && (
        <p className="member-error" role="alert">
          訂閱設定儲存失敗，請再試一次。 Could not save your preference. Try again.
        </p>
      )}
      <SubmitPreference optedIn={optedIn} />
      {!optedIn && (privacyURL ? <a href={privacyURL}>隱私權聲明 · Privacy notice</a> :
        <small>隱私權聲明待公布 · Privacy notice pending</small>)}
    </form>
  );
}
