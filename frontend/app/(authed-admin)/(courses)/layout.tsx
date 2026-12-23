import type { ReactNode } from 'react';

import { av2FontClass } from '@/styles/av2/fonts';

// ADMINGROUP-0077: the admin shell and base sheets come from (authed-admin)/layout.tsx.
// Mục 675 · D-799: the two course pages carry their own v2 CSS module; the font
// variables are set here (Server Component) so they also work with ADMIN_FRAME_V2 off.
export default function AdminCoursesLayout({ children }: { children: ReactNode }) {
  return <div className={av2FontClass}>{children}</div>;
}

// Per-request render for the CSP nonce (PC-J38); see components/authed-shell.tsx.
export const instant = false;
