import type { ReactNode } from 'react';

import { av2FontClass } from '@/styles/av2/fonts';

// Mục 674 · D-820: the ledger and the code page are on the v2 kit; fonts load
// here so they work even when ADMIN_FRAME_V2 is off. The parent (users) layout
// keeps the old sheet for /admin/users.
export default function AdminActivationCodesLayout({ children }: { children: ReactNode }) {
  return <div className={av2FontClass}>{children}</div>;
}

// Per-request render for the CSP nonce (PC-J38); see components/authed-shell.tsx.
export const instant = false;
