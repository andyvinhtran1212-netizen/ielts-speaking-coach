import type { ReactNode } from 'react';

import { av2FontClass } from '@/styles/av2/fonts';

// Route-local font boundary for /admin/system/ai-usage so sibling routes in
// (authed-admin-system) stay untouched (mục 669 · D-799).
export default function AdminAiUsageLayout({ children }: { children: ReactNode }) {
  return <div className={av2FontClass}>{children}</div>;
}

// Per-request render for the CSP nonce (PC-J38); see components/authed-shell.tsx.
export const instant = false;
