'use client';

// Reads and sends of the paragraph-rewrite page (spec 0090). One rule runs
// through it: a sent text keeps its request key until its outcome is known, so
// a lost reply is read back or asked again and never paid for twice.
import { useCallback, useEffect, useRef, useState } from 'react';

import { getBrowserJsonAt, postBrowserJsonAtWith } from '@/lib/browser-api';
import type { ApiGetJson } from '@/lib/openapi-contract';
import { withDeadline } from '@/lib/request-with-timeout.mjs';
import { secureRandomUuid } from '@/lib/secure-uuid.mjs';
import { sendWithDeadline } from '@/lib/send-with-deadline.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';
import {
  answeredByServer,
  attemptState,
  clearRewriteDraft,
  clearSent,
  keepSent,
  paragraphAt,
  quotaIsStale,
  readRewriteDraft,
  readSent,
  withLimits,
  withRewrite,
} from '@/lib/writing-rewrite-model.mjs';

const PATH = '/api/writing/my-essays/{essay_id}/rewrites';
export type RewriteView = ApiGetJson<typeof PATH>;
export type RewriteParagraph = RewriteView['paragraphs'][number];

export type LoadState =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'closed'; status: number }
  | { kind: 'ready'; view: RewriteView };

/** What the last send of a paragraph left to say. */
export type SendNote =
  /** The essay is no longer open for this. */
  | { kind: 'closed'; status: number }
  /** Not compared; the text stays and can be sent again. */
  | { kind: 'failed'; message?: string }
  /** No word from the server yet; the same key goes again. */
  | { kind: 'lost' }
  /** An earlier send, whose reply was lost, turned out to be saved. */
  | { kind: 'found' };

/** The server waits for two providers in turn (30 s each) before it answers. */
const SEND_TIMEOUT_MS = 80_000;
const POLL_MS = 4_000;
/** Longer than the server's own lease on one attempt (90 s). */
const POLL_LIMIT = 30;

/** Off for this account, not returned yet, or past its viewing time. */
const CLOSED = new Set([403, 404, 409, 410]);

export function tabStorage(): Storage | null {
  try { return window.sessionStorage; } catch { return null; }
}

const statusOf = (error: unknown) => Number((error as { status?: unknown } | null)?.status) || 0;

export function useRewrite(accountId: string, essayId: string, onDone: (index: number, requestId: string, sentText: string) => void) {
  const [load, setLoad] = useState<LoadState>({ kind: 'loading' });
  const [notes, setNotes] = useState<Record<number, SendNote | undefined>>({});
  const [sending, setSending] = useState<number | null>(null);
  const [pollsLeft, setPollsLeft] = useState(POLL_LIMIT);
  const busy = useRef(false);
  /** Counts sends: a read that began before one must not overwrite what it brought. */
  const epoch = useRef(0);
  const view = useRef<RewriteView | null>(null);
  const done = useRef(onDone);
  useEffect(() => { done.current = onDone; });
  // Storage can refuse; this page still remembers what it sent.
  const sent = useRef(new Map<number, { requestId: string; text: string }>());

  const url = `/api/writing/my-essays/${encodeURIComponent(essayId)}/rewrites`;

  const show = useCallback((next: RewriteView) => {
    view.current = next;
    setLoad({ kind: 'ready', view: next });
  }, []);
  const note = useCallback((index: number, value?: SendNote) => setNotes((all) => ({ ...all, [index]: value })), []);

  const sentOf = useCallback(
    (index: number) => sent.current.get(index) ?? readSent(tabStorage(), accountId, essayId, index),
    [accountId, essayId],
  );
  const forget = useCallback((index: number) => {
    sent.current.delete(index);
    clearSent(tabStorage(), accountId, essayId, index);
  }, [accountId, essayId]);

  /** The version is saved: its key is spent, and so is a draft that holds the same text. */
  const settle = useCallback((index: number, attempt: { requestId: string; text: string }) => {
    forget(index);
    if (readRewriteDraft(tabStorage(), accountId, essayId, index)?.text === attempt.text) {
      clearRewriteDraft(tabStorage(), accountId, essayId, index);
    }
  }, [accountId, essayId, forget]);

  const read = useCallback(async () => {
    const ready = await whenGlobalReady(() => typeof window.api?.getWith === 'function', 'window.api (writing rewrite)');
    if (!ready) throw new Error('window.api is not ready');
    const controller = new AbortController();
    return withDeadline(getBrowserJsonAt(PATH, url, controller.signal), { onTimeout: () => controller.abort() });
  }, [url]);

  /** Applies a read, then closes every attempt it accounts for. */
  const apply = useCallback((next: RewriteView) => {
    show(next);
    for (const { paragraph_index: index } of next.paragraphs) {
      const attempt = sentOf(index);
      if (!attempt) continue;
      const state = attemptState(next, index, attempt.requestId);
      if (state === 'done') {
        settle(index, attempt);
        note(index);
        done.current(index, attempt.requestId, attempt.text);
      } else if (state === 'gone') {
        note(index, { kind: 'lost' });
      }
    }
  }, [note, sentOf, settle, show]);

  const reload = useCallback(async () => {
    if (!view.current) setLoad({ kind: 'loading' });
    setPollsLeft(POLL_LIMIT);
    const at = epoch.current;
    try {
      const next = await read();
      if (at === epoch.current) apply(next);
    } catch (error) {
      if (view.current) return; // the page keeps what it shows, the text above all
      setLoad(CLOSED.has(statusOf(error)) ? { kind: 'closed', status: statusOf(error) } : { kind: 'error' });
    }
  }, [apply, read]);

  useEffect(() => { void reload(); }, [reload]);

  // A turn is running, here or in another tab: ask until it ends.
  const running = load.kind === 'ready' && load.view.paragraphs.some((item) => item.in_flight);
  useEffect(() => {
    if (!running || sending !== null || pollsLeft <= 0) return undefined;
    const timer = window.setTimeout(() => {
      const at = epoch.current;
      void read().then((next) => {
        if (at !== epoch.current) return;
        const ran = new Set(view.current?.paragraphs.filter((item) => item.in_flight).map((item) => item.paragraph_index));
        apply(next);
        // It ran and left nothing behind, so it failed: the next send is a new one.
        for (const { paragraph_index: index } of next.paragraphs) {
          const attempt = sentOf(index);
          if (attempt && ran.has(index) && attemptState(next, index, attempt.requestId) === 'gone') {
            forget(index);
            note(index, { kind: 'failed' });
          }
        }
      }).catch(() => undefined).finally(() => setPollsLeft((left) => left - 1));
    }, POLL_MS);
    return () => window.clearTimeout(timer);
  }, [apply, forget, note, pollsLeft, read, running, sending, sentOf]);

  // The day's turns open again at 00:00; a page left open reads the new day.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible' && view.current && !busy.current && quotaIsStale(view.current)) void reload();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('pageshow', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pageshow', onVisible);
    };
  }, [reload]);

  const post = (index: number, attempt: { requestId: string; text: string }) => sendWithDeadline(
    (signal) => postBrowserJsonAtWith(PATH, url, {
      paragraph_index: index, rewrite_text: attempt.text, request_id: attempt.requestId,
    }, { signal }),
    { timeoutMs: SEND_TIMEOUT_MS },
  );

  /** The read decides; `error` only says whether the key can still be on its way. */
  const settleByReading = async (index: number, attempt: { requestId: string; text: string }, error?: unknown) => {
    const status = statusOf(error);
    const { code, detail } = (error ?? {}) as { code?: unknown; detail?: unknown };
    // Only the service's own refusals carry a code and a sentence for the learner.
    const message = status === 422 && code && error instanceof Error ? error.message : undefined;
    let next: RewriteView;
    try {
      next = await read();
    } catch (unread) {
      if (view.current && status === 429) show(withLimits(view.current, index, detail));
      if (status === 429 || status === 422) {
        forget(index);
        note(index, { kind: 'failed', message });
      } else if (CLOSED.has(statusOf(unread))) note(index, { kind: 'closed', status: statusOf(unread) });
      else note(index, { kind: 'lost' });
      return;
    }
    const state = attemptState(next, index, attempt.requestId);
    if (state === 'done') {
      show(next);
      settle(index, attempt);
      note(index);
      done.current(index, attempt.requestId, attempt.text);
    } else if (state === 'running') {
      // 409 paragraph_in_flight: the running turn is another one, this key was never used.
      if (code === 'paragraph_in_flight') forget(index);
      show(next);
      note(index);
      setPollsLeft(POLL_LIMIT);
    } else if (error && !answeredByServer(error)) {
      show(next);
      note(index, { kind: 'lost' });
    } else {
      forget(index);
      show(next);
      const blocked = Boolean(paragraphAt(next, index)?.blocked_reasons.length);
      note(index, blocked ? undefined : { kind: 'failed', message });
    }
  };

  const send = async (index: number, text: string) => {
    if (busy.current) return;
    busy.current = true;
    epoch.current += 1;
    setSending(index);
    note(index);
    try {
      let earlier = sentOf(index);
      if (earlier && earlier.text !== text) {
        // Another text went out before and its outcome is unknown. Find out first.
        let next: RewriteView;
        try {
          next = await read();
        } catch {
          note(index, { kind: 'lost' });
          return;
        }
        const state = attemptState(next, index, earlier.requestId);
        show(next);
        if (state === 'done') {
          settle(index, earlier);
          note(index, { kind: 'found' });
          return;
        }
        if (state === 'running') {
          setPollsLeft(POLL_LIMIT);
          return;
        }
        forget(index);
        earlier = null;
        if (paragraphAt(next, index)?.blocked_reasons.length) return;
      }
      for (let attempt = earlier ?? { requestId: secureRandomUuid(), text }, replay = Boolean(earlier); ; replay = false) {
        sent.current.set(index, attempt);
        keepSent(tabStorage(), accountId, essayId, index, attempt);
        let reply;
        try {
          reply = await post(index, attempt);
        } catch (error) {
          await settleByReading(index, attempt, error);
          return;
        }
        if (reply?.status === 'succeeded' && reply.rewrite) {
          settle(index, attempt);
          if (view.current) show(withRewrite(view.current, index, reply.rewrite));
          done.current(index, attempt.requestId, attempt.text);
          const at = epoch.current;
          void read().then((next) => { if (at === epoch.current) show(next); }, () => undefined);
          return;
        }
        // The old key had already failed: this press starts a new turn, once.
        if (replay && (reply?.status === 'failed' || reply?.status === 'timed_out')) {
          attempt = { requestId: secureRandomUuid(), text };
          continue;
        }
        await settleByReading(index, attempt);
        return;
      }
    } finally {
      busy.current = false;
      setSending(null);
    }
  };

  return {
    load, reload, send, sending, running, notes,
    /** The wait ended without an answer: the learner asks again by hand. */
    gaveUp: running && pollsLeft <= 0,
    sentText: (index: number) => sentOf(index)?.text ?? null,
  };
}
