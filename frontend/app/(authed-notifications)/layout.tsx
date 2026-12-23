// Route group of /notifications (NOTIFY-0079 FR-010 / G11-T11):
// v2 learner page without activationGate so unactivated accounts can still read their own notifications.
import type { Viewport } from 'next';
import type { ReactNode } from 'react';

import '@/styles/av2/tokens.css';
import '@/styles/av2/base.css';
import { AuthedShell } from '@/components/authed-shell';
import { LearnerFrame } from '@/components/learner/learner-frame';
import { AV2_VIEWPORT } from '@/components/ui/theme-color';
import { av2FontClass } from '@/styles/av2/fonts';

export const viewport: Viewport = AV2_VIEWPORT;

export default function AuthedNotificationsLayout({ children }: { children: ReactNode }) {
  return (
    <AuthedShell design="v2" chrome="none" bodyClass={`av2-root av2-body ${av2FontClass}`}>
      <div className={`av2-root ${av2FontClass}`}>
        <LearnerFrame>{children}</LearnerFrame>
      </div>
    </AuthedShell>
  );
}

export const instant = false;
