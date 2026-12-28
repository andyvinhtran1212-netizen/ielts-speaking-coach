import type { ReactNode } from 'react';

// admin-classes-next.css carries the shared dialog styles (acd-*).
// ADMINGROUP-0077: the admin shell and base sheets come from (authed-admin)/layout.tsx.
export default function AdminMockTestsLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <link rel="stylesheet" href="/css/admin-classes-next.css" />
      <link rel="stylesheet" href="/css/admin-mock-tests-next.css" />
      <link rel="stylesheet" href="/css/admin-exam-ops-next.css" />
      {children}
    </>
  );
}

// Per-request render for the CSP nonce (PC-J38); see components/authed-shell.tsx.
export const instant = false;
