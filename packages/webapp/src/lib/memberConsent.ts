export const CONSENT_VERSION = '2026-11-ocf-contact-v1';

export function privacyNoticeURL(value?: string) {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch {
    return undefined;
  }
}
