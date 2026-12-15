'use client';

import { useState } from 'react';
import { useFormState, useFormStatus } from 'react-dom';
import { StickerButton } from '@/components/design';
import { isValidPlayerName } from '@/lib/playerName';

export type NicknameError = 'nickname' | 'save' | null;

function SaveNickname({ onboarding }: { onboarding: boolean }) {
  const { pending } = useFormStatus();
  return (
    <StickerButton type="submit" disabled={pending}>
      {pending ? '儲存中… · Saving…' : onboarding ? '儲存並繼續 · Save and continue' : '儲存暱稱 · Save nickname'}
    </StickerButton>
  );
}

export default function NicknameForm({
  action, initialNickname = '', contactDefault, privacyURL,
}: {
  action: (previous: NicknameError, form: FormData) => Promise<NicknameError>;
  initialNickname?: string;
  contactDefault?: boolean;
  privacyURL?: string;
}) {
  const [result, submit] = useFormState(action, null);
  const [nickname, setNickname] = useState(initialNickname);
  const [contactOptIn, setContactOptIn] = useState(contactDefault ?? false);
  const [showError, setShowError] = useState(false);
  const [edited, setEdited] = useState(false);
  const invalid = (showError && !isValidPlayerName(nickname)) || (!edited && result === 'nickname');
  const onboarding = contactDefault !== undefined;

  return (
    <form
      action={submit}
      className="member-card-actions"
      noValidate
      onSubmit={(event) => {
        setShowError(true);
        if (!isValidPlayerName(nickname)) event.preventDefault();
        else setEdited(false);
      }}
    >
      <label className="member-nickname-field">
        <span>暱稱 · Nickname</span>
        <input
          name="nickname"
          autoComplete="nickname"
          required
          value={nickname}
          onChange={(event) => {
            setNickname(event.target.value);
            setEdited(true);
            if (event.target.value.length > 20) setShowError(true);
          }}
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? 'nickname-help nickname-error' : 'nickname-help'}
        />
        <small id="nickname-help">1 到 20 個字 · Use 1 to 20 characters.</small>
        {invalid && (
          <span id="nickname-error" className="member-error" role="alert">
            請輸入 1 到 20 個字 · Enter 1 to 20 characters.
          </span>
        )}
      </label>
      {onboarding && (
        <>
          <label className="member-opt-in">
            <input name="contactOptIn" type="checkbox" checked={contactOptIn}
              onChange={(event) => setContactOptIn(event.target.checked)} />
            <span>寄送 OCF 最新消息與教學素材給我<br />Send me OCF news and teaching materials</span>
          </label>
          {privacyURL ? <a href={privacyURL}>隱私權聲明 · Privacy notice</a> :
            <small>隱私權聲明待公布 · Privacy notice pending</small>}
        </>
      )}
      {result === 'save' && <p className="member-error" role="alert">儲存失敗，請再試一次。 Could not save. Try again.</p>}
      <SaveNickname onboarding={onboarding} />
    </form>
  );
}
