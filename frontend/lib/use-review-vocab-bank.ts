'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { stripBoldMarks } from '@/lib/bold-marks.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

export type SavedReviewVocabEntry = {
  id: string;
  headword: string;
  contextSentence: string | null;
};

export type ReviewVocabSaveResult = {
  id: string | null;
  alreadySaved: boolean;
  contextUpdated: boolean;
  stale?: boolean;
};

export type ReviewVocabBankController = {
  sessionKey?: string;
  getSaved(headword: string): SavedReviewVocabEntry | null;
  saveWord(input: {
    headword: string;
    definitionVi: string | null;
    contextSentence: string | null;
  }): Promise<ReviewVocabSaveResult>;
};

type BankRowPayload = {
  id?: unknown;
  headword?: unknown;
  context_sentence?: unknown;
  already_saved?: unknown;
};

function keyOf(headword: string): string {
  return headword.trim().toLowerCase();
}

function normalizeContext(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  // Words saved before the marks were dropped still count as the same sentence.
  return stripBoldMarks(value).trim() || null;
}

function statusOf(caught: unknown): number | null {
  const value = (caught as { status?: unknown } | null)?.status;
  return typeof value === 'number' ? value : null;
}

function normalizeOwner(userId: string | null | undefined): string | null {
  if (typeof userId !== 'string') return null;
  const trimmed = userId.trim();
  return trimmed || null;
}

function isSessionOwnerMismatch(caught: unknown): boolean {
  return (caught as { code?: unknown } | null)?.code === 'session_owner_mismatch';
}

function sessionOwnerMismatchError(): Error & { code: 'session_owner_mismatch' } {
  return Object.assign(new Error('session owner mismatch'), { code: 'session_owner_mismatch' as const });
}

/**
 * Fetches `/api/vocabulary/bank/stats` once per review workspace to decide if
 * the signed-in viewer has the Vocab Bank enabled (`200`). Any 401/403/error
 * or missing/mismatched session owner fails closed (`null`) so save buttons
 * stay hidden and never dispatch under another account's credentials.
 */
export function useReviewVocabBank(
  enabled: boolean,
  userId?: string | null,
): ReviewVocabBankController | null {
  const ownerKey = normalizeOwner(userId);
  const epochRef = useRef(0);
  const enabledRef = useRef(enabled);
  const ownerRef = useRef<string | null>(ownerKey);
  const activeSessionRef = useRef<{ owner: string; epoch: number; controller: AbortController } | null>(null);
  enabledRef.current = enabled;
  ownerRef.current = ownerKey;
  const [loadedSession, setLoadedSession] = useState<{
    owner: string;
    epoch: number;
    savedByWord: Record<string, SavedReviewVocabEntry>;
  } | null>(null);

  useEffect(() => {
    const epoch = epochRef.current + 1;
    epochRef.current = epoch;
    activeSessionRef.current = null;
    setLoadedSession(null);
    if (!enabled || !ownerKey) return undefined;

    const expectedOwner = ownerKey;
    const controller = new AbortController();
    const activeSession = { owner: expectedOwner, epoch, controller };
    activeSessionRef.current = activeSession;
    const assertSessionOwner = (sessionOwner: string | null) => {
      if (
        !enabledRef.current
        || epochRef.current !== epoch
        || activeSessionRef.current !== activeSession
        || controller.signal.aborted
        || !sessionOwner
        || sessionOwner !== expectedOwner
      ) {
        throw sessionOwnerMismatchError();
      }
    };

    let disposed = false;

    void (async () => {
      const ready = await whenGlobalReady(
        () => typeof window !== 'undefined' && !!window.api?.getWith && !!window.api?.postWith,
        'window.api (review vocab bank)',
        { signal: controller.signal },
      );
      if (disposed || controller.signal.aborted || !ready) return;

      try {
        const stats = await window.api.getWith<{ total?: unknown }>('/api/vocabulary/bank/stats', undefined, {
          noRedirect: true,
          signal: controller.signal,
          assertSessionOwner,
        });
        if (typeof stats?.total !== 'number') return;
      } catch {
        return;
      }
      if (disposed || controller.signal.aborted) return;

      let nextMap: Record<string, SavedReviewVocabEntry> = {};
      try {
        const rows = await window.api.getWith<unknown>('/api/vocabulary/bank/', undefined, {
          noRedirect: true,
          signal: controller.signal,
          assertSessionOwner,
        });
        if (Array.isArray(rows)) {
          for (const raw of rows as BankRowPayload[]) {
            if (typeof raw?.id !== 'string' || typeof raw?.headword !== 'string') continue;
            const k = keyOf(raw.headword);
            if (!k) continue;
            nextMap[k] = {
              id: raw.id,
              headword: raw.headword.trim(),
              contextSentence: normalizeContext(raw.context_sentence),
            };
          }
        }
      } catch (caught) {
        if (isSessionOwnerMismatch(caught) || statusOf(caught) === 401 || statusOf(caught) === 403) return;
        // Stats succeeded so the bank is on; non-auth list failure is fail-soft.
        nextMap = {};
      }
      if (disposed || controller.signal.aborted || activeSessionRef.current !== activeSession) return;
      setLoadedSession({ owner: expectedOwner, epoch, savedByWord: nextMap });
    })();

    return () => {
      disposed = true;
      epochRef.current += 1;
      if (activeSessionRef.current === activeSession) {
        activeSessionRef.current = null;
      }
      controller.abort();
    };
  }, [enabled, ownerKey]);

  const activeSession = activeSessionRef.current;
  const isAvailable = Boolean(
    enabled
    && ownerKey
    && loadedSession
    && loadedSession.owner === ownerKey
    && activeSession
    && activeSession.owner === ownerKey
    && activeSession.epoch === loadedSession.epoch
    && !activeSession.controller.signal.aborted,
  );
  const boundEpoch = isAvailable && loadedSession ? loadedSession.epoch : null;
  const boundOwner = isAvailable && loadedSession ? loadedSession.owner : null;
  const boundSavedByWord = isAvailable && loadedSession ? loadedSession.savedByWord : null;

  const getSaved = useCallback((headword: string): SavedReviewVocabEntry | null => {
    if (!boundSavedByWord) return null;
    const k = keyOf(headword);
    return k ? boundSavedByWord[k] ?? null : null;
  }, [boundSavedByWord]);

  const saveWord = useCallback(async ({
    headword,
    definitionVi,
    contextSentence,
  }: {
    headword: string;
    definitionVi: string | null;
    contextSentence: string | null;
  }): Promise<ReviewVocabSaveResult> => {
    const active = activeSessionRef.current;
    if (
      !enabledRef.current
      || boundEpoch === null
      || !boundOwner
      || ownerRef.current !== boundOwner
      || !active
      || active.epoch !== boundEpoch
      || active.owner !== boundOwner
      || active.controller.signal.aborted
    ) {
      return { id: null, alreadySaved: false, contextUpdated: false, stale: true };
    }
    const requestEpoch = boundEpoch;
    const signal = active.controller.signal;
    const assertSessionOwner = (sessionOwner: string | null) => {
      if (
        !enabledRef.current
        || epochRef.current !== requestEpoch
        || activeSessionRef.current !== active
        || ownerRef.current !== boundOwner
        || signal.aborted
        || !sessionOwner
        || sessionOwner !== boundOwner
      ) {
        throw sessionOwnerMismatchError();
      }
    };
    const cleanHeadword = headword.trim();
    const k = keyOf(cleanHeadword);
    const cleanContext = normalizeContext(contextSentence);
    const previous = k && boundSavedByWord ? boundSavedByWord[k] ?? null : null;

    let row: BankRowPayload | null = null;
    try {
      row = await window.api.postWith<BankRowPayload>(
        '/api/vocabulary/bank/',
        {
          headword: cleanHeadword,
          definition_vi: definitionVi || null,
          context_sentence: cleanContext,
          category: 'topic',
        },
        undefined,
        {
          signal,
          assertSessionOwner,
          rejectUnauthorized: true,
        },
      );
    } catch (caught) {
      if (!enabledRef.current || epochRef.current !== requestEpoch || activeSessionRef.current !== active || signal.aborted) {
        return { id: null, alreadySaved: false, contextUpdated: false, stale: true };
      }
      if (isSessionOwnerMismatch(caught)) {
        if (activeSessionRef.current === active) {
          activeSessionRef.current = null;
        }
        active.controller.abort();
        setLoadedSession((prev) => (prev && prev.epoch === requestEpoch ? null : prev));
        return { id: null, alreadySaved: false, contextUpdated: false, stale: true };
      }
      if (statusOf(caught) === 409) {
        if (k) {
          setLoadedSession((prev) => {
            if (!prev || prev.epoch !== requestEpoch || prev.owner !== boundOwner) return prev;
            return {
              ...prev,
              savedByWord: {
                ...prev.savedByWord,
                [k]: prev.savedByWord[k] ?? { id: '', headword: cleanHeadword, contextSentence: previous?.contextSentence ?? null },
              },
            };
          });
        }
        return { id: previous?.id ?? null, alreadySaved: true, contextUpdated: false };
      }
      throw caught;
    }

    if (!enabledRef.current || epochRef.current !== requestEpoch || activeSessionRef.current !== active || signal.aborted) {
      return { id: null, alreadySaved: false, contextUpdated: false, stale: true };
    }
    if (!row || typeof row !== 'object') {
      throw new Error('Không lưu được từ vào sổ từ.');
    }

    const alreadySaved = Boolean(row?.already_saved) || previous !== null;
    const savedContext = normalizeContext(row?.context_sentence) ?? cleanContext ?? previous?.contextSentence ?? null;
    const contextUpdated = Boolean(
      alreadySaved && cleanContext && savedContext === cleanContext && previous?.contextSentence !== cleanContext,
    );
    const savedId = typeof row?.id === 'string' ? row.id : previous?.id ?? null;

    if (k) {
      setLoadedSession((prev) => {
        if (!prev || prev.epoch !== requestEpoch || prev.owner !== boundOwner) return prev;
        return {
          ...prev,
          savedByWord: {
            ...prev.savedByWord,
            [k]: {
              id: savedId || '',
              headword: typeof row?.headword === 'string' && row.headword.trim() ? row.headword.trim() : cleanHeadword,
              contextSentence: savedContext,
            },
          },
        };
      });
    }

    return { id: savedId, alreadySaved, contextUpdated };
  }, [boundEpoch, boundOwner, boundSavedByWord]);

  return useMemo(
    () => (isAvailable && boundEpoch !== null && boundOwner
      ? { sessionKey: `${boundEpoch}:${boundOwner}`, getSaved, saveWord }
      : null),
    [boundEpoch, boundOwner, getSaved, isAvailable, saveWord],
  );
}
