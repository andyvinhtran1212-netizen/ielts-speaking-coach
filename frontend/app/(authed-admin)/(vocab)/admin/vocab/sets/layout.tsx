import type { ReactNode } from 'react';

import { av2FontClass } from '@/styles/av2/fonts';

// Mục 667 · D-799 (PR 1): scope av2FontClass to /admin/vocab/sets and
// /admin/vocab/sets/[setId] in a Server Component layout so fonts load even
// when ADMIN_FRAME_V2 is off, without touching (authed-admin)/(vocab)/layout.tsx.
export default function AdminVocabSetsLayout({ children }: { children: ReactNode }) {
  return <div className={av2FontClass}>{children}</div>;
}
