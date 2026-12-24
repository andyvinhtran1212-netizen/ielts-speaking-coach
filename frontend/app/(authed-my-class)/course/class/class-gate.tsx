'use client';

// /course/class gate (LEARNERCORE-0063 FR-119), same shape as /course: the
// learner frame is always drawn, reads `/auth/me` itself (there is no
// <aver-chrome> here to do it) and owns the page's one <main>. Flag on: the
// session page, loaded lazily and keyed by account. Flag off, or an unreadable
// profile: the URL is replaced by `/my-class` (307 → /course/assigned), the
// page every learner can use, and no class request is made.
import '@/styles/av2/tokens.css';
import '@/styles/av2/base.css';

import dynamic from 'next/dynamic';
import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';

import { LearnerFrame, useLearnerMe } from '@/components/learner/learner-frame';
import { PageState } from '@/components/ui/page-state';
import { useAuth } from '@/lib/auth/auth-provider';
import { learnerV2Enabled } from '@/lib/auth-wire-model.mjs';
import { documentNavigation, replaceAcrossTrees } from '@/lib/tree-replace';
import { av2FontClass } from '@/styles/av2/fonts';

const LOADING_TITLE = 'Đang tải buổi học…';

const ClassSessionsV2 = dynamic(() => import('./class-sessions-v2'), {
  ssr: false,
  loading: () => <PageState kind="loading" title={LOADING_TITLE} />,
});

export const CLASS_STAND_IN = '/my-class';
/** Longest wait for a profile read that neither answers nor fails. */
export const PROFILE_WAIT_MS = 8_000;

function Gate() {
  const router = useRouter();
  const { status, user } = useAuth();
  const { status: profileStatus, me } = useLearnerMe();
  const accountId = status === 'signed-in' ? user?.id || null : null;
  const waiting = Boolean(accountId) && profileStatus === 'loading';
  // The account whose wait ran out, so it never ends another account's wait.
  const [timedOutFor, setTimedOutFor] = useState<string | null>(null);
  useEffect(() => {
    if (!waiting) return undefined;
    const timer = window.setTimeout(() => setTimedOutFor(accountId), PROFILE_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [waiting, accountId]);
  const enabled = Boolean(accountId) && me?.id === accountId && learnerV2Enabled(me);
  const leave = Boolean(accountId) && !enabled && (!waiting || timedOutFor === accountId);
  useEffect(() => {
    if (status === 'signed-out') {
      documentNavigation.replace('/login');
    } else if (leave) {
      // A legacy page: a full load, so no av2 CSS and no hidden frame stay behind.
      replaceAcrossTrees(router, CLASS_STAND_IN);
    }
  }, [leave, router, status]);
  if (enabled && accountId) return <ClassSessionsV2 key={accountId} accountId={accountId} />;
  return <PageState kind="loading" title={LOADING_TITLE} />;
}

export function ClassGate() {
  return (
    <div className={`av2-root av2-body ${av2FontClass}`}>
      <LearnerFrame>
        <Gate />
      </LearnerFrame>
    </div>
  );
}
