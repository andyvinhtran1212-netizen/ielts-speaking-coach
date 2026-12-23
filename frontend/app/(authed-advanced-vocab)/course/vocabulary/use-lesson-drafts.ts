'use client';

// ADV-VOCAB-ANSWERS-LOST-1 (item 626): the answers typed in the graded parts of
// an Advanced Vocabulary lesson. They live above the parts, so opening another
// part does not lose them, and a copy stays on this device for a reload.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  clearForeignDrafts, dropDraft, dropExpiredDrafts, DURATION_MAX_SECONDS, hasAnswers, readDraft, writeDraft, writeDraftSeconds,
  type DraftScope, type LessonAnswers,
} from '@/lib/advanced-vocab-local-draft.mjs';
import { registerDraftSaver } from '@/lib/auth/draft-savers.mjs';

export type DraftPart = 'reading' | 'controlled_rewrite' | 'listening' | 'listening_retry';
type PartMap<Value> = Record<DraftPart, Value>;
type Update = (current: LessonAnswers) => LessonAnswers;
export type PartDraft = {
  answers: LessonAnswers;
  setAnswers: (update: Update) => void;
  /** Seconds this part was open on a visible page, over every sitting on this device. */
  seconds: () => number;
  /** The last write to this device worked and the copy is there. */
  kept: boolean;
};

export const DRAFT_WRITE_DELAY_MS = 400;
const PARTS: DraftPart[] = ['reading', 'controlled_rewrite', 'listening', 'listening_retry'];
const each = <Value,>(make: () => Value) => Object.fromEntries(PARTS.map((part) => [part, make()])) as PartMap<Value>;

function deviceStorage(): Storage | null {
  try { return window.localStorage; } catch { return null; }
}

type Payload = Record<string, any>;
const idsOf = (questions: Payload[] | undefined) => (questions || []).map((row) => String(row.question_number));

/** Which parts still take answers according to the server, and the questions each one has. */
function openParts(payload: Payload): Partial<PartMap<string[]>> {
  const progress = payload.progress || {};
  const activities = payload.lesson?.activities || {};
  const done = new Set<string>([
    ...(progress.completed_stages || []),
    ...(progress.sections || []).map((row: Payload) => row.section),
  ]);
  const rewrite = activities.controlled_rewrite?.content || {};
  const open: Partial<PartMap<string[]>> = {};
  if (!done.has('reading')) open.reading = idsOf(activities.reading?.questions);
  if (!done.has('controlled_rewrite') && !rewrite.submission && !progress.controlled_rewrite_submission) {
    open.controlled_rewrite = (rewrite.prompts || []).map((row: Payload) => String(row.item_id));
  }
  if (!done.has('listening')) {
    const first = activities.listening?.initial_attempt;
    if (!first) open.listening = idsOf(activities.listening?.questions);
    // Only the questions the server marked wrong can be corrected; none before the first try.
    open.listening_retry = (first?.answer_results || []).filter((row: Payload) => !row.is_correct).map((row: Payload) => String(row.id));
  }
  return open;
}

/** `openPart`: the timed part on screen, or null. */
export function useLessonDrafts(accountId: string | null, openPart: DraftPart | null) {
  const [answers, setAnswers] = useState(() => each<LessonAnswers>(() => ({})));
  const [kept, setKept] = useState(() => each(() => false));
  const typed = useRef(answers);
  const keptNow = useRef(kept);
  const changed = useRef(each<LessonAnswers | null>(() => null));
  const spentMs = useRef(each(() => 0));
  const running = useRef<{ part: DraftPart; since: number } | null>(null);
  const scope = useRef<DraftScope | null>(null);
  const writable = useRef(new Set<DraftPart>());
  const signedOut = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const account = useRef(accountId);
  account.current = accountId;

  const settleClock = useCallback(() => {
    const now = Date.now();
    if (!running.current) return;
    spentMs.current[running.current.part] += Math.max(0, now - running.current.since);
    running.current.since = now;
  }, []);
  const seconds = useCallback((part: DraftPart) => {
    settleClock();
    return Math.min(DURATION_MAX_SECONDS, Math.round(spentMs.current[part] / 1000));
  }, [settleClock]);
  const markKept = useCallback((part: DraftPart, value: boolean) => {
    if (keptNow.current[part] === value) return;
    keptNow.current = { ...keptNow.current, [part]: value };
    setKept(keptNow.current);
  }, []);
  const cancelTimer = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }, []);

  /** Writes what this tab typed since its last write. A tab that typed nothing changes no answer. */
  const flush = useCallback(() => {
    cancelTimer();
    // Another account is signed in now: this text is not theirs to keep.
    const otherAccount = account.current && account.current !== scope.current?.accountId;
    if (signedOut.current || !scope.current || otherAccount) return;
    const storage = deviceStorage();
    for (const part of writable.current) {
      const edits = changed.current[part];
      if (!edits) {
        writeDraftSeconds(storage, scope.current, part, seconds(part));
        continue;
      }
      const outcome = writeDraft(storage, scope.current, part, { changed: edits, answers: typed.current[part], seconds: seconds(part) });
      if (outcome !== 'failed') changed.current[part] = null; // a refused write is tried again next time
      markKept(part, outcome === 'kept');
    }
  }, [cancelTimer, markKept, seconds]);

  const change = useCallback((part: DraftPart, update: Update) => {
    const before = typed.current[part];
    const after = update(before);
    const edits = { ...changed.current[part] };
    for (const id of new Set([...Object.keys(before), ...Object.keys(after)])) if (before[id] !== after[id]) edits[id] = after[id];
    typed.current = { ...typed.current, [part]: after };
    changed.current[part] = edits;
    setAnswers(typed.current);
    if (!writable.current.has(part)) return;
    cancelTimer();
    timer.current = setTimeout(flush, DRAFT_WRITE_DELAY_MS);
  }, [cancelTimer, flush]);

  /** The server took the answers of `part`: drop the copy and never write it again. */
  const settle = useCallback((part: DraftPart) => {
    writable.current.delete(part);
    changed.current[part] = null;
    dropDraft(deviceStorage(), scope.current, part);
    markKept(part, false);
  }, [markKept]);

  /** Call with every lesson the server sends, before showing it. */
  const adopt = useCallback((payload: Payload) => {
    flush();
    const storage = deviceStorage();
    if (!scope.current) dropExpiredDrafts(storage);
    scope.current = { accountId: account.current, bankId: String(payload.bank?.id || ''), itemId: String(payload.assignment?.item_id || '') };
    const open = openParts(payload);
    const closed = payload.assignment?.accepting === false;
    const next = { ...typed.current };
    for (const part of PARTS) {
      const ids = open[part];
      if (!ids) {
        settle(part);
        next[part] = {};
      } else if (closed) {
        // The teacher may open the assignment again: keep the copy, but do not show or change it.
        writable.current.delete(part);
        markKept(part, false);
      } else {
        writable.current.add(part);
        const copy = hasAnswers(next[part]) ? null : readDraft(storage, scope.current, part);
        const known = Object.fromEntries(Object.entries(copy?.answers || {}).filter(([id]) => ids.includes(id)));
        if (!copy || !hasAnswers(known)) continue;
        next[part] = known;
        spentMs.current[part] = Math.max(spentMs.current[part], copy.seconds * 1000);
        markKept(part, true);
      }
    }
    typed.current = next;
    setAnswers(next);
  }, [flush, markKept, settle]);

  useEffect(() => {
    if (!openPart) return undefined;
    const run = () => { running.current = document.visibilityState === 'hidden' ? null : { part: openPart, since: Date.now() }; };
    const onVisibility = () => {
      settleClock();
      run();
    };
    run();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      settleClock();
      running.current = null;
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [openPart, settleClock]);

  useEffect(() => {
    // Sign-out clears the copies, then leaves the page; leaving must not write them back.
    const onSignedOut = () => {
      signedOut.current = true;
      cancelTimer();
      clearForeignDrafts(deviceStorage(), null);
    };
    const unregister = registerDraftSaver(() => {
      flush();
      return PARTS.some((part) => keptNow.current[part] && hasAnswers(typed.current[part]));
    });
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', flush);
    document.addEventListener('av-chrome-signed-out', onSignedOut);
    return () => {
      unregister();
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', flush);
      document.removeEventListener('av-chrome-signed-out', onSignedOut);
      flush();
    };
  }, [cancelTimer, flush]);

  const parts = useMemo(() => Object.fromEntries(PARTS.map((part) => [part, {
    answers: answers[part],
    setAnswers: (update: Update) => change(part, update),
    seconds: () => seconds(part),
    kept: kept[part],
  }])) as PartMap<PartDraft>, [answers, change, kept, seconds]);

  return { parts, adopt, settle };
}
