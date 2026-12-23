import type { ReactNode } from 'react';
import { av2FontClass } from '@/styles/av2/fonts';

// ADMINGROUP-0077 / mục 668 · D-799: attach av2FontClass at the route layout boundary
// so v2 fonts load even when ADMIN_FRAME_V2 is off (never inside client components).
export default function AdminVocabQuizAnalyticsLayout({ children }: { children: ReactNode }) {
  return <div className={av2FontClass}>{children}</div>;
}

// Per-request render for the CSP nonce (PC-J38); see components/authed-shell.tsx.
export const instant = false;
