import type { ReactNode } from 'react';
import { av2FontClass } from '@/styles/av2/fonts';

// ADMINGROUP-0077: the admin shell and base sheets come from (authed-admin)/layout.tsx.
// Mục 673 · D-799: admin-learners-next.css is retired (CSS modules used on /admin/learners
// and /admin/learners/[ref]). admin-classes-next.css stays strictly for the shared
// legacy grant/extend/revoke dialogs (acd-*) until 672 migrates them.
export default function AdminLearnersLayout({ children }: { children: ReactNode }) {
  return (
    <div className={av2FontClass}>
      <link rel="stylesheet" href="/css/admin-classes-next.css" />
      {children}
    </div>
  );
}

// Per-request render for the CSP nonce (PC-J38); see components/authed-shell.tsx.
export const instant = false;
