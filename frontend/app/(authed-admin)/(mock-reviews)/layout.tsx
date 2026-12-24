import type { ReactNode } from 'react';
import { av2FontClass } from '@/styles/av2/fonts';

// ADMINGROUP-0077: the admin shell and base sheets come from (authed-admin)/layout.tsx.
// Item 679: the review desk and the score report are on the v2 content UI and load no old page sheet.
export default function AdminMockReviewsLayout({ children }: { children: ReactNode }) {
  return <div className={av2FontClass}>{children}</div>;
}

// Per-request render for the CSP nonce (PC-J38); see components/authed-shell.tsx.
export const instant = false;
