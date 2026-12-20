import { isAdminFrameV2 } from '@/lib/admin-frame-redirect';
import type { ReactNode } from 'react';

// ADMINGROUP-0077: the admin shell and base sheets come from (authed-admin)/layout.tsx.
export default function AdminReadingLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <link rel="stylesheet" href="/css/admin-reading-hub-next.css" />
      {isAdminFrameV2() && (
        <>
          <link rel="stylesheet" href="/css/aver-design/components.css" />
          <link rel="stylesheet" href="/css/admin-reading-content-next.css" />
        </>
      )}
      {children}
    </>
  );
}

// Per-request render for the CSP nonce (PC-J38); see components/authed-shell.tsx.
export const instant = false;
