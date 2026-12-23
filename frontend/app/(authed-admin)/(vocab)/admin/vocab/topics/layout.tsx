import type { ReactNode } from 'react';

import { av2FontClass } from '@/styles/av2/fonts';

// Mục 667 · D-799 (PR 1): scope av2FontClass to /admin/vocab/topics in a Server
// Component layout so fonts load even when ADMIN_FRAME_V2 is off, without
// touching the shared (authed-admin)/(vocab)/layout.tsx.
export default function AdminVocabTopicsLayout({ children }: { children: ReactNode }) {
  return <div className={av2FontClass}>{children}</div>;
}
