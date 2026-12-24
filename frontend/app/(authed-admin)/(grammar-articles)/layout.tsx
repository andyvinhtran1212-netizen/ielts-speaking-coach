import type { ReactNode } from 'react';

import { av2FontClass } from '@/styles/av2/fonts';

// ADMINGROUP-0077: the admin shell and base sheets come from (authed-admin)/layout.tsx.
// Mục 662 · D-799: migrated to v2 content CSS module; dropped legacy page stylesheet
// and load av2FontClass here (Server Component) so fonts work even if ADMIN_FRAME_V2 is off.
export default function AdminGrammarArticlesLayout({ children }: { children: ReactNode }) {
  return <div className={av2FontClass}>{children}</div>;
}

// Per-request render for the CSP nonce (PC-J38); see components/authed-shell.tsx.
export const instant = false;
