import type { ReactNode } from 'react';

import { av2FontClass } from '@/styles/av2/fonts';

// ADMINGROUP-0077: the admin shell and base sheets come from (authed-admin)/layout.tsx.
// Mục 674 · D-820: the page's styles are a CSS module; fonts load here so they
// work even when ADMIN_FRAME_V2 is off.
export default function AdminInstructorsLayout({ children }: { children: ReactNode }) {
  return <div className={av2FontClass}>{children}</div>;
}

// Per-request render for the CSP nonce (PC-J38); see components/authed-shell.tsx.
export const instant = false;
