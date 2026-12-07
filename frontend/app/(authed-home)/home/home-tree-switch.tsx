'use client';

// Chooses the /home tree (LEARNERCORE-0063 FR-075). Flag off — the default
// for everyone — renders the legacy tree passed in, unchanged: same DOM, same
// CSS, same requests. Flag on (`learnerV2Enabled(me)`, FR-073) swaps in the new
// Today page, loaded lazily so its CSS and its request never reach the old tree.
//
// The flag comes from the shared `/auth/me` profile that `aver-chrome` loads on
// this page; until it arrives the legacy tree shows, so a missing or slow
// profile never blanks the page.
import dynamic from 'next/dynamic';
import { Fragment, useState, useSyncExternalStore, type ReactNode } from 'react';

import { useAuth } from '@/lib/auth/auth-provider';
import { getAuthMeProfile, subscribeAuthMeProfile } from '@/lib/auth/auth-me-single-flight.mjs';
import { learnerV2Enabled } from '@/lib/auth-wire-model.mjs';

const TodayV2 = dynamic(() => import('./today-v2'), { ssr: false });

export function HomeTreeSwitch({ children }: { children: ReactNode }) {
  const { status, user } = useAuth();
  const loading = status === 'initial-loading';
  const accountId = status === 'signed-in' ? user?.id || null : null;
  const [slot, setSlot] = useState<{ owner: string | null; epoch: number }>({
    owner: accountId,
    epoch: 0,
  });

  if (!loading && accountId !== slot.owner) {
    // Adopt the first signed-in owner on the same epoch so initial auth
    // hydration never remounts <aver-chrome> mid-interaction (mobile nav);
    // only switching accounts (A -> B) or signing out (A -> null) bumps epoch.
    const nextEpoch = slot.owner !== null ? slot.epoch + 1 : slot.epoch;
    setSlot({ owner: accountId, epoch: nextEpoch });
  }

  const effectiveEpoch =
    !loading && accountId !== slot.owner && slot.owner !== null
      ? slot.epoch + 1
      : slot.epoch;

  const enabled = useSyncExternalStore(
    subscribeAuthMeProfile,
    () => Boolean(accountId) && learnerV2Enabled(getAuthMeProfile(accountId)),
    () => false,
  );
  // Keyed by account for v2 and by transition epoch for v1: a switch or
  // sign-out remounts synchronously so nothing from the previous account survives.
  if (enabled && accountId) return <TodayV2 key={accountId} accountId={accountId} />;
  return <Fragment key={`v1:${effectiveEpoch}`}>{children}</Fragment>;
}
