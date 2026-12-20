import { isAdminFrameV2 } from '@/lib/admin-frame-redirect';
import type { ReactNode } from 'react';

import { RouteScriptChain } from '@/components/route-script-chain';

// ADMINGROUP-0077: the admin shell and base sheets come from (authed-admin)/layout.tsx.
export default function AdminWritingLayout({ children }: { children: ReactNode }) {
  const v2 = isAdminFrameV2();
  return (
    <>
      <link rel="stylesheet" href="/css/admin-writing-hub-next.css" />
      {v2 && (
        <>
          <link rel="stylesheet" href="/css/admin-writing-prompts-next.css" />
          <link rel="stylesheet" href="/css/admin-writing-tips-next.css" />
          <link rel="stylesheet" href="/css/markdown.css" />
          <RouteScriptChain scripts={[
            { src: '/vendor/marked.min.js' },
            { src: '/vendor/purify.min.js' },
            { src: '/js/markdown.js' },
          ]} />
        </>
      )}
      {children}
    </>
  );
}

// Per-request render for the CSP nonce (PC-J38); see components/authed-shell.tsx.
export const instant = false;
