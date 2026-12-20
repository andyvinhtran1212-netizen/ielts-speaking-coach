'use client';

// The v2 "Đang mở …" frame a page shows while a remembered learner_v2 'on'
// hint waits for `/auth/me` (HOME-V2-NO-FLASH-1; same frame as the skill hubs'
// wait in skill-hub-switch.tsx). Callers on a legacy page load it with
// next/dynamic so av2 CSS never reaches the legacy tree. The shell gets only
// the email: it must not start a second `/auth/me` read.
import '@/styles/av2/tokens.css';
import '@/styles/av2/base.css';

import { PageState } from '@/components/ui/page-state';
import { LearnerShell } from '@/components/ui/shell/learner-shell';
import { useAuth } from '@/lib/auth/auth-provider';
import { av2FontClass } from '@/styles/av2/fonts';

export function LearnerV2WaitingFrame({ title }: { title: string }) {
  const { status, user } = useAuth();
  const email = status === 'signed-in' ? user?.email ?? '' : '';
  return (
    <div className={`av2-root ${av2FontClass}`}>
      <LearnerShell user={{ name: email, email, initials: '' }} canSwitchToAdmin={false}>
        <PageState kind="loading" title={title} />
      </LearnerShell>
    </div>
  );
}

export default LearnerV2WaitingFrame;
