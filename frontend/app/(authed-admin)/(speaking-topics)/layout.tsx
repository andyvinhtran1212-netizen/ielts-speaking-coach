import type { ReactNode } from 'react';

import { av2FontClass } from '@/styles/av2/fonts';

// ADMINGROUP-0077: the admin shell and base sheets come from (authed-admin)/layout.tsx.
export default function AdminSpeakingTopicsLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <link rel="stylesheet" href="/css/admin-speaking-topics-next.css" />
      <div className={av2FontClass}>{children}</div>
    </>
  );
}

// Per-request render for the CSP nonce (PC-J38); see components/authed-shell.tsx.
export const instant = false;
