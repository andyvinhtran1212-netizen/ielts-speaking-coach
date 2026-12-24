import type { ReactNode } from 'react';

import '@/styles/av2/tokens.css';
import '@/styles/av2/base.css';
import '@/styles/av2/writing-renderers-v2.css';
import '@/styles/av2/writing-highlight-v2.css';
import { av2FontClass } from '@/styles/av2/fonts';
import { AuthedShell } from '@/components/authed-shell';
import { RouteScriptChain } from '@/components/route-script-chain';

// Mục 680 · D-799 / D-974: outside admin frame, self-load v2 fonts and .av2-root.
// Load v2-tokenized writing-renderers and writing-highlight CSS (no legacy /css/ link).
export default function InstructorGradeLayout({ children }: { children: ReactNode }) {
  return (
    <AuthedShell
      design="v2"
      chrome="none"
      quickSearch="instructor"
      utilityLayer={false}
      tailwindLayer={false}
      bodyClass={`av2-root av2-body ${av2FontClass}`}
      extraScripts={<RouteScriptChain scripts={[
        { src: '/js/writing-renderers.js' },
        { src: '/js/writing-highlight.js' },
      ]} />}
    >
      <div className={`av2-root ${av2FontClass}`}>{children}</div>
    </AuthedShell>
  );
}

// Per-request render for the CSP nonce (PC-J38); see components/authed-shell.tsx.
export const instant = false;
