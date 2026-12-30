'use client';

import type { ReactNode } from 'react';
import { useSearchParams } from 'next/navigation';

/** A saved message, shown while `?saved=` still names this save. A form clears the parameter to hide it. */
export default function SavedStatus({ value, children }: { value: string; children: ReactNode }) {
  return useSearchParams()?.get('saved') === value ? <p role="status">{children}</p> : null;
}
