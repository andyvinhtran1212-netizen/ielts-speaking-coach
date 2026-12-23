import type { ReactNode } from 'react';

import { av2FontClass } from '@/styles/av2/fonts';

// Provide av2FontClass at the layout boundary (never inside components) so fonts
// work even when ADMIN_FRAME_V2 is off (mục 670 · D-799).
export default function AdminReadingAttemptsLayout({ children }: { children: ReactNode }) {
  return <div className={av2FontClass}>{children}</div>;
}

// Per-request render for the CSP nonce (PC-J38); see components/authed-shell.tsx.
export const instant = false;
