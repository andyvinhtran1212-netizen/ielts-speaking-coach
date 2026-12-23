import type { ReactNode } from 'react';
import { AuthedShell } from '@/components/authed-shell';
import { RouteScriptChain } from '@/components/route-script-chain';
import { av2FontClass } from '@/styles/av2/fonts';

export default function AdminWritingTipsLayout({ children }: { children: ReactNode }) {
  return <AuthedShell chrome="admin" bodyClass="av-page av-admin-surface" utilityLayer={false} tailwindLayer={false} pageStylesheets={[
    { href: '/css/aver-design/admin-surface.css', dataAverAdminSurface: true },
    '/css/aver-design/admin-components.css', '/css/aver-design/admin-buttons.css', '/css/aver-design/admin-status.css', '/css/markdown.css', '/css/admin-writing-tips-next.css',
  ]} extraScripts={<RouteScriptChain scripts={[
    { src: '/vendor/marked.min.js' },
    { src: '/vendor/purify.min.js' },
    { src: '/js/markdown.js' },
  ]} />}><div className={av2FontClass}>{children}</div></AuthedShell>;
}

// Per-request render for the CSP nonce (PC-J38); see components/authed-shell.tsx.
export const instant = false;
