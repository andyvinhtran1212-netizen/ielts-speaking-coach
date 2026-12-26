import type { ReactNode } from 'react';

// ADMINGROUP-0077: the admin shell and base sheets come from (authed-admin)/layout.tsx.
// admin-classes-next.css carries the shared dialog and form styles (acd-*);
// admin-credits-next.css the page shell and table (cr-*); admin-courses-next.css
// the pinned first column and the edit form.
export default function AdminCoursesLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <link rel="stylesheet" href="/css/admin-classes-next.css" />
      <link rel="stylesheet" href="/css/admin-credits-next.css" />
      <link rel="stylesheet" href="/css/admin-courses-next.css" />
      {children}
    </>
  );
}

// Per-request render for the CSP nonce (PC-J38); see components/authed-shell.tsx.
export const instant = false;
