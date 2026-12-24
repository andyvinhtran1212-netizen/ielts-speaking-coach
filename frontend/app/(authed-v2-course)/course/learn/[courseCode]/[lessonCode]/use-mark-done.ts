'use client';

// LESSON-DONE-AND-REWATCH-1 (item 578): the write behind the "Đánh dấu đã đọc" / "Đánh dấu đã
// học xong" buttons. It has its own state, apart from the position saves of the video: a press
// is kept until the server has it, however often the connection drops, or until an answer
// says it cannot be saved. Marking a lesson done twice changes nothing on the server, so a
// write whose answer was lost is safe to send again.
import { useCallback, useEffect, useRef, useState } from 'react';

import { saveProgress, type ProgressSaved } from '@/lib/course-learner-api';
import { lessonFailure, type LessonFailure } from '@/lib/course-learner-model.mjs';

const FIRST_PAUSE_MS = 2000;
const LONGEST_PAUSE_MS = 30_000;
/** A write with no answer by now is given up and tried again: the button must not stay locked on a dead connection. */
const ANSWER_LIMIT_MS = 30_000;

/**
 * `idle`: can be pressed. `saving`: sent, no answer yet. `waiting`: did not get through, tried
 * again by itself. `saved`. `stale`: the server no longer takes a manual mark for this lesson.
 * `failed`: an error that trying again by itself cannot fix; the button can be pressed again.
 */
export type MarkState = 'idle' | 'saving' | 'waiting' | 'saved' | 'stale' | 'failed';

type Job = { lessonId: string; accountId: string; pause: number };

class AccountChanged extends Error {}

/** The account signed in right now, as AuthProvider last recorded it (synchronous: a page being left cannot wait). */
function currentAccountId(): string | null {
  const shared = (globalThis as { __averAuthMeSingleFlight?: { accountId?: string | null } }).__averAuthMeSingleFlight;
  return shared?.accountId ?? null;
}

/** Only what goes away by itself: no answer at all, 429 and 5xx. */
function worthRetrying(caught: unknown): boolean {
  if (caught instanceof SyntaxError) return false; // an answer came, and it is not ours
  const status = (caught as { status?: unknown } | null)?.status;
  return typeof status !== 'number' || status === 429 || status >= 500;
}

export function useMarkDone({ accountId, done, refused, onSaved, onRefused }: {
  /** Who the page was opened for: a press is written for this account or not at all. */
  accountId: string;
  /** The lesson is done, by this button or by the video. */
  done: boolean;
  /** Another write of this page was refused for good. */
  refused: boolean;
  onSaved: () => void;
  onRefused: (failure: LessonFailure) => void;
}): { state: MarkState; press: (lessonId: string) => void } {
  const [state, setState] = useState<MarkState>('idle');
  const job = useRef<Job | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const attempt = useRef<AbortController | null>(null);
  // From `pagehide` or the cleanup until the page is shown again. Next keeps the state of a page it hides
  // (`cacheComponents`) and the browser may restore one whole, so a page that was left can come back.
  const away = useRef(false);
  const savedWhileAway = useRef(false);
  const callbacks = useRef({ onSaved, onRefused });
  callbacks.current = { onSaved, onRefused };

  const halt = useCallback(() => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
    attempt.current?.abort();
    attempt.current = null;
  }, []);

  const finish = useCallback((next: MarkState) => {
    halt();
    job.current = null;
    setState(next);
  }, [halt]);

  const send = useCallback(() => {
    const current = job.current;
    if (!current || away.current) return;
    halt();
    const controller = new AbortController();
    attempt.current = controller;
    const limit = window.setTimeout(() => controller.abort(), ANSWER_LIMIT_MS);
    saveProgress(current.lessonId, { completed: true }, {
      signal: controller.signal,
      assertSessionOwner: (owner) => {
        // No session: expired and not renewable while offline. AuthProvider takes the page away if it is a sign-out.
        if (owner === null) throw new Error('no session to send with');
        if (owner !== current.accountId) throw new AccountChanged();
      },
    }).then(
      (saved: ProgressSaved | null) => {
        if (attempt.current !== controller) return;
        if (saved?.completed === true) {
          finish('saved');
          callbacks.current.onSaved();
        } else finish(saved?.completed === false ? 'stale' : 'failed');
      },
      (caught: unknown) => {
        if (attempt.current !== controller) return;
        if (caught instanceof AccountChanged) { finish('idle'); return; }
        const failure = lessonFailure(caught);
        if (failure.kind === 'expired' || failure.kind === 'required' || failure.kind === 'missing') {
          finish('idle');
          callbacks.current.onRefused(failure);
        } else if (worthRetrying(caught)) {
          attempt.current = null;
          setState('waiting');
          timer.current = window.setTimeout(send, current.pause);
          current.pause = Math.min(current.pause * 2, LONGEST_PAUSE_MS);
        } else finish('failed');
      },
    ).finally(() => window.clearTimeout(limit));
  }, [finish, halt]);

  const press = useCallback((lessonId: string) => {
    if (job.current) return;
    // AuthProvider records a new account before React takes this page away: a press in between is not that account's.
    if (currentAccountId() !== accountId) { setState('failed'); return; }
    savedWhileAway.current = false;
    job.current = { lessonId, accountId, pause: FIRST_PAUSE_MS };
    setState('saving');
    send();
  }, [accountId, send]);

  useEffect(() => {
    const leave = () => {
      if (away.current) return; // `pagehide` and the cleanup can both run for one leave
      away.current = true;
      halt();
      const current = job.current;
      if (!current) return;
      const { accountId } = current;
      if (currentAccountId() !== accountId) { finish('idle'); return; }
      // The write on the wire, if any, dies with the page; this one does not. `noRedirect`: a page being left goes nowhere else.
      saveProgress(current.lessonId, { completed: true }, {
        keepalive: true,
        noRedirect: true,
        // The token it will carry may already be another account's before AuthProvider has heard.
        assertSessionOwner: (owner) => { if (owner !== accountId) throw new AccountChanged(); },
      }).then(
        (saved: ProgressSaved | null) => {
          if (saved?.completed !== true || job.current !== current) return;
          savedWhileAway.current = true;
          if (!away.current) { finish('saved'); callbacks.current.onSaved(); }
        },
        () => {}, // still waiting; it goes on if the page comes back
      );
    };
    const comeBack = () => {
      if (!away.current) return;
      away.current = false;
      if (!job.current) return;
      if (savedWhileAway.current) {
        finish('saved');
        callbacks.current.onSaved();
        return;
      }
      job.current.pause = FIRST_PAUSE_MS;
      send();
    };
    const online = () => {
      if (!job.current) return;
      job.current.pause = FIRST_PAUSE_MS;
      if (timer.current !== undefined) send();
    };
    comeBack();
    window.addEventListener('pagehide', leave);
    window.addEventListener('pageshow', comeBack);
    window.addEventListener('online', online);
    return () => {
      window.removeEventListener('pagehide', leave);
      window.removeEventListener('pageshow', comeBack);
      window.removeEventListener('online', online);
      leave();
    };
  }, [finish, halt, send]);

  useEffect(() => {
    if (!job.current) return;
    if (done) finish('saved');
    else if (refused) finish('idle');
  }, [done, refused, finish]);

  return { state, press };
}
