import type { ReactNode } from 'react';

import { AuthedShell } from '@/components/authed-shell';
import { av2FontClass } from '@/styles/av2/fonts';

export default function AdminReadingContentLayout({ children }: { children: ReactNode }) {
  return <AuthedShell
    chrome="admin"
    bodyClass="av-page av-admin-surface"
    utilityLayer={false}
    tailwindLayer={false}
    pageStylesheets={[
      { href: '/css/aver-design/admin-surface.css', dataAverAdminSurface: true },
      '/css/aver-design/components.css',
      '/css/aver-design/admin-components.css',
      '/css/aver-design/admin-buttons.css',
      '/css/aver-design/admin-status.css',
      '/css/admin-reading-content-next.css',
    ]}
  ><div className={av2FontClass}>{children}</div></AuthedShell>;
}

// Per-request render for the CSP nonce (PC-J38); see components/authed-shell.tsx.
export const instant = false;
