'use client';

// Chooses the /home tree (LEARNERCORE-0063 FR-075). Flag off — the default
// for everyone — renders the legacy tree passed in, unchanged: same DOM, same
// CSS, same requests. Flag on (`learnerV2Enabled(me)`, FR-073) swaps in the new
// Today page, loaded lazily so its CSS and its request never reach the old tree.
//
// The flag comes from the shared `/auth/me` profile. With no remembered hint
// (or a remembered 'off') the legacy tree shows until it arrives, so a missing
// or slow profile never blanks the page. HOME-V2-NO-FLASH-1: when this browser
// remembers 'on' for the account, the v2 "Đang mở Hôm nay" frame shows instead
// while `useLearnerV2HintWait` reads `/auth/me` itself (`<aver-chrome>`, which
// would read it, lives in the legacy tree); after 4 s without a profile the
// legacy tree shows as before. `useLearnerV2` writes the hint from /home too.
// `?classic` skips the wait.
//
// HOME-V2-PREHYDRATE-HINT-1: before hydration AuthedShell's anti-flash script
// may mark <html data-lv2-hint="on"> (home.css then hides the legacy tree and
// draws the same frame). This component drops the mark as soon as the wait is
// over (`waiting` false: v2 shows, or the legacy tree is the answer) and when
// it unmounts, so the mark never outlives /home.
import { Fragment, useEffect, useState, type ReactNode } from 'react';

import { lazyPage } from '@/components/learner/lazy-page';
import { useLearnerV2HintWait, useLocationSearch } from '@/components/learner/skill-hub/use-learner-v2';
import { useAuth } from '@/lib/auth/auth-provider';
import { clearLearnerV2PrehydrateHint } from '@/lib/auth/learner-v2-prehydrate-script.mjs';

const loadToday = () => import('./today-v2').then((m) => m.default);
const TodayV2 = lazyPage(loadToday);
const WaitingFrame = lazyPage(() => import('@/components/learner/learner-v2-waiting-frame').then((m) => m.LearnerV2WaitingFrame));

function wantsClassicHome(search: string): boolean {
  try {
    return new URLSearchParams(search).has('classic');
  } catch {
    return false;
  }
}

export function HomeTreeSwitch({ children }: { children: ReactNode }) {
  const { status, user } = useAuth();
  const accountId = status === 'signed-in' ? user?.id || null : null;
  const [slot, setSlot] = useState<{ owner: string | null; epoch: number }>({
    owner: accountId,
    epoch: 0,
  });

  if (accountId !== slot.owner) {
    // Adopt the first signed-in owner on the same epoch so cold hydration
    // (`initial-loading` -> `firstAccountId`) never remounts <aver-chrome>
    // mid-interaction. Leaving a signed-in owner (`u01 -> initial-loading`,
    // `u01 -> u02`, or `u01 -> signed-out`) increments `epoch` synchronously.
    setSlot({
      owner: accountId,
      epoch: slot.owner !== null ? slot.epoch + 1 : slot.epoch,
    });
  }

  const forceClassic = wantsClassicHome(useLocationSearch());
  const { state, waiting } = useLearnerV2HintWait(forceClassic);

  useEffect(() => {
    if (!waiting) clearLearnerV2PrehydrateHint();
  }, [waiting]);
  useEffect(() => () => clearLearnerV2PrehydrateHint(), []);

  // Preload Today's chunk as soon as the wait starts, not after /auth/me. A
  // failure is reported by the page itself when it mounts and tries again.
  useEffect(() => {
    if (waiting) loadToday().catch(() => {});
  }, [waiting]);

  // Keyed by account for v2 and by transition epoch for v1: leaving an active
  // account remounts synchronously so nothing from the prior session survives.
  if (state === 'on' && accountId) return <TodayV2 key={accountId} accountId={accountId} />;
  if (waiting) return <WaitingFrame key={`wait:${slot.epoch}`} title="Đang mở Hôm nay" />;
  return <Fragment key={`v1:${slot.epoch}`}>{children}</Fragment>;
}
