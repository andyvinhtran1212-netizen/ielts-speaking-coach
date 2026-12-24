import type { ReactNode } from 'react';

import { av2FontClass } from '@/styles/av2/fonts';

// Mục 662 · D-799: scope av2FontClass to /admin/listening/tf in a Server Component
// layout so fonts load even when ADMIN_FRAME_V2 is off, without breaking Vitest
// tests that import `./page.tsx` directly (next/font fails in jsdom).
export default function AdminListeningTrueFalseLayout({ children }: { children: ReactNode }) {
  return <div className={av2FontClass}>{children}</div>;
}
