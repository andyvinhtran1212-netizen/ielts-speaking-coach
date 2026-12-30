'use client';

// EXAMROOM-0066 FR-014: the strip right above the bottom bar while offline, then
// "Back online" for five seconds once the queue has drained. It takes its room from
// the foot of the work, so the question being read stays where it is.
import { useLayoutEffect, useRef } from 'react';

import { connectionBanner } from '@/lib/exam-room/connection-state.mjs';

import { Notice } from '../ui/notice';
import styles from './exam-room.module.css';
import type { ExamRoomStrings } from './strings';
import type { ExamRoomShellProps } from './types';

/** Clear of the strip by a focus ring. */
const FIELD_GAP_PX = 8;

/** The field being typed in, when the strip has just taken its place at the foot of the work, scrolls clear of it. */
function revealFocusedField(strip: HTMLElement) {
  const field = document.activeElement;
  if (!(field instanceof HTMLElement) || !field.matches('input, textarea, select') || !field.closest('[data-exam-room]')) return;
  let scroller = field.parentElement;
  while (scroller && !(scroller.scrollHeight > scroller.clientHeight && /auto|scroll/.test(getComputedStyle(scroller).overflowY))) scroller = scroller.parentElement;
  const box = field.getBoundingClientRect();
  const hidden = box.bottom + FIELD_GAP_PX - strip.getBoundingClientRect().top;
  // A field taller than the room left keeps its top in sight.
  const room = box.top - Math.max(0, scroller?.getBoundingClientRect().top ?? 0);
  const by = Math.min(hidden, room);
  if (by > 0) (scroller ?? window).scrollBy({ top: by, behavior: 'instant' });
}

type ConnectionState = Parameters<typeof connectionBanner>[0];

export function ConnectionBanner({ state, strings, savedUpTo, keepOpen = false, copy }: {
  state: ConnectionState; strings: ExamRoomStrings; savedUpTo: string | null;
  /** In a mock test the page also saves and submits by itself, so it has to stay open (0071 FR-011). */
  keepOpen?: boolean;
  copy?: ExamRoomShellProps['connectionCopy'];
}) {
  const banner = connectionBanner(state, strings, savedUpTo);
  const ref = useRef<HTMLDivElement>(null);
  const shown = banner != null;
  // Said once, the surface's own "back online" words stay until this strip goes: they must not
  // turn into "saved" because the learner dismissed what was not kept.
  const ownOnline = useRef<string | undefined>(undefined);
  if (state.status !== 'back-online') ownOnline.current = undefined;
  else if (copy?.online) ownOnline.current = copy.online;
  useLayoutEffect(() => { if (shown && ref.current) revealFocusedField(ref.current); }, [shown]);
  if (!banner) return null;
  return (
    <div ref={ref} className={styles.connection} data-connection-banner="">
      <Notice kind={banner.tone === 'warning' ? 'warning' : 'success'} lang={strings.lang === 'en' ? 'en' : 'vi'} live="status">
        {(banner.tone === 'warning' ? (state.status === 'syncing' && copy?.syncing) || copy?.offline : ownOnline.current) ?? banner.text}{keepOpen && banner.tone === 'warning' ? ` ${strings.shell.keepOpen}` : ''}
      </Notice>
    </div>
  );
}
