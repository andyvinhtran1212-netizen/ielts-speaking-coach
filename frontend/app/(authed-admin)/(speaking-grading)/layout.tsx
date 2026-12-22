import type { ReactNode } from 'react';

// ADMINGROUP-0077: the admin shell and base sheets come from (authed-admin)/layout.tsx.
// admin-credits-next.css carries the page shell and table (cr-*);
// admin-speaking-grading-next.css the filter and the "Quá hạn" chip.
export default function AdminSpeakingGradingLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <link rel="stylesheet" href="/css/admin-credits-next.css" />
      <link rel="stylesheet" href="/css/admin-speaking-grading-next.css" />
      {children}
    </>
  );
}

// Per-request render for the CSP nonce (PC-J38); see components/authed-shell.tsx.
export const instant = false;
