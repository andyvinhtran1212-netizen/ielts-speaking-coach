import type { ReactNode } from 'react';

import { av2FontClass } from '@/styles/av2/fonts';

// Mục 663 · D-799: scope av2FontClass to /admin/listening/dictation in a Server Component
// layout so fonts load even when ADMIN_FRAME_V2 is off, without breaking Vitest.
export default function AdminListeningDictationLayout({ children }: { children: ReactNode }) {
  return <div className={av2FontClass}>{children}</div>;
}
