import type { ReactNode } from 'react';

import { av2FontClass } from '@/styles/av2/fonts';

// ADMINGROUP-0077 / mục 678 · D-799: migrated to Admin v2 primitives and tokens.
// av2FontClass sits at the layout boundary so fonts load even when ADMIN_FRAME_V2 is off.
export default function AdminSpeakingSessionsLayout({ children }: { children: ReactNode }) {
  return <div className={av2FontClass}>{children}</div>;
}

// Per-request render for the CSP nonce (PC-J38); see components/authed-shell.tsx.
export const instant = false;
