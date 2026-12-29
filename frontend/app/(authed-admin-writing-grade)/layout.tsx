import type { ReactNode } from 'react';

import { AuthedShell } from '@/components/authed-shell';
import { RouteScriptChain } from '@/components/route-script-chain';
import { av2FontClass } from '@/styles/av2/fonts';

// Mục 677 · D-799: page styles live in admin-writing-grade.module.css; fonts
// load here so they stay available even when ADMIN_FRAME_V2 is off.
export default function AdminWritingGradeLayout({ children }: { children: ReactNode }) {
  return (
    <AuthedShell
      chrome="admin"
      bodyClass="av-page av-admin-surface"
      utilityLayer={false}
      tailwindLayer={false}
      pageStylesheets={[
        {
          href: '/css/aver-design/admin-surface.css',
          dataAverAdminSurface: true,
        },
        '/css/image-lightbox.css',
      ]}
      extraScripts={<RouteScriptChain scripts={[
        { src: '/js/toast.js' },
        { src: '/js/writing-renderers.js' },
        { src: '/js/image-lightbox.js' },
      ]} />}
    >
      <div className={av2FontClass}>{children}</div>
    </AuthedShell>
  );
}

// Per-request render for the CSP nonce (PC-J38); see components/authed-shell.tsx.
export const instant = false;
