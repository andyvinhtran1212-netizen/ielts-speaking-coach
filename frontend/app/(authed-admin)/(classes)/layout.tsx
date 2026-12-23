import type { ReactNode } from 'react';

import { av2FontClass } from '@/styles/av2/fonts';

// ADMINGROUP-0077: the admin shell and base sheets come from (authed-admin)/layout.tsx.
// Mục 672 · D-799: wrap with av2FontClass so both PR 1 and PR 2 exercise-book routes share v2 fonts.
export default function AdminClassesLayout({ children }: { children: ReactNode }) {
  return (
    <div className={av2FontClass}>
      <link rel="stylesheet" href="/css/admin-classes-next.css" />
      <link rel="stylesheet" href="/css/admin-class-detail-next.css" />
      <link rel="stylesheet" href="/css/admin-class-homework-next.css" />
      <link rel="stylesheet" href="/css/admin-class-submissions-next.css" />
      <link rel="stylesheet" href="/css/admin-class-student-work-next.css" />
      {children}
    </div>
  );
}

// Per-request render for the CSP nonce (PC-J38); see components/authed-shell.tsx.
export const instant = false;
