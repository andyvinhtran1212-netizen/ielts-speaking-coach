import type { ReactNode } from 'react';

import { AdminFrameLoader } from '@/components/admin/admin-frame-loader';
import { AuthedShell } from '@/components/authed-shell';
import { RouteScriptChain } from '@/components/route-script-chain';

export default function InstructorGradeLayout({ children }: { children: ReactNode }) {
  const v2 = process.env.ADMIN_FRAME_V2 === '1';
  return (
    <AuthedShell
      chrome="none"
      quickSearch="instructor"
      utilityLayer={false}
      tailwindLayer={false}
      bodyClass={v2 ? 'av-page av-admin-frame-v2' : 'av-page'}
      pageStylesheets={[
        '/css/writing-renderers.css',
        '/css/writing-highlight.css',
        '/css/instructor-grade-next.css',
      ]}
      extraScripts={<RouteScriptChain scripts={[
        { src: '/js/writing-renderers.js' },
        { src: '/js/writing-highlight.js' },
      ]} />}
    >
      {v2 ? <AdminFrameLoader role="instructor">{children}</AdminFrameLoader> : children}
    </AuthedShell>
  );
}

// Per-request render for the CSP nonce (PC-J38); see components/authed-shell.tsx.
export const instant = false;
