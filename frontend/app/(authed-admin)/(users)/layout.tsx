import type { ReactNode } from 'react';
import { av2FontClass } from '@/styles/av2/fonts';

// ADMINGROUP-0077: the admin shell and base sheets come from (authed-admin)/layout.tsx.
// Mục 673 · D-799: /admin/users uses admin-users.module.css; keep admin-users-next.css
// because /admin/activation-codes (mục 674) still shares this route group.
export default function AdminUsersLayout({ children }: { children: ReactNode }) {
  return (
    <div className={av2FontClass}>
      <link rel="stylesheet" href="/css/admin-users-next.css" />
      {children}
    </div>
  );
}

// Per-request render for the CSP nonce (PC-J38); see components/authed-shell.tsx.
export const instant = false;
