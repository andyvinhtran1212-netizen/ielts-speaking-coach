'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  const trimmed = value.trim();
  return trimmed || null;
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
  const ownerRef = useRef<string | null>(ownerKey);
  const activeSessionRef = useRef<{ owner: string; epoch: number; controller: AbortController } | null>(null);
  ownerRef.current = ownerKey;
  const [available, setAvailable] = useState(false);
  const [savedByWord, setSavedByWord] = useState<Record<string, SavedReviewVocabEntry>>({});
  const [sessionKey, setSessionKey] = useState('0');

  useEffect(() => {
    const epoch = epochRef.current + 1;
    epochRef.current = epoch;
    activeSessionRef.current = null;
    setAvailable(false);
    setSavedByWord({});
    setSessionKey(`${epoch}:${ownerKey ?? ''}`);
    if (!enabled || !ownerKey) return undefined;

    const expectedOwner = ownerKey;
    const controller = new AbortController();
    const activeSession = { owner: expectedOwner, epoch, controller };
    activeSessionRef.current = activeSession;
    const assertSessionOwner = (sessionOwner: string | null) => {
      if (epochRef.current !== epoch || controller.signal.aborted || !sessionOwner || sessionOwner !== expectedOwner) {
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
      if (disposed || controller.signal.aborted) return;
      setSavedByWord(nextMap);
      setAvailable(true);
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

  const getSaved = useCallback((headword: string): SavedReviewVocabEntry | null => {
    const k = keyOf(headword);
    return k ? savedByWord[k] ?? null : null;
  }, [savedByWord]);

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
      !ownerKey
      || ownerRef.current !== ownerKey
      || !active
      || active.owner !== ownerKey
      || active.controller.signal.aborted
    ) {
      return { id: null, alreadySaved: false, contextUpdated: false, stale: true };
    }
    const requestEpoch = active.epoch;
    const signal = active.controller.signal;
    const assertSessionOwner = (sessionOwner: string | null) => {
      if (
        epochRef.current !== requestEpoch
        || ownerRef.current !== ownerKey
        || signal.aborted
        || !sessionOwner
        || sessionOwner !== ownerKey
      ) {
        throw sessionOwnerMismatchError();
      }
    };
    const cleanHeadword = headword.trim();
    const k = keyOf(cleanHeadword);
    const cleanContext = normalizeContext(contextSentence);
    const previous = k ? savedByWord[k] ?? null : null;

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
      if (epochRef.current !== requestEpoch || signal.aborted) {
        return { id: null, alreadySaved: false, contextUpdated: false, stale: true };
      }
      if (isSessionOwnerMismatch(caught)) {
        setAvailable(false);
        setSavedByWord({});
        return { id: null, alreadySaved: false, contextUpdated: false, stale: true };
      }
      if (statusOf(caught) === 409) {
        if (k) {
          setSavedByWord((prev) => ({
            ...prev,
            [k]: prev[k] ?? { id: '', headword: cleanHeadword, contextSentence: previous?.contextSentence ?? null },
          }));
        }
        return { id: previous?.id ?? null, alreadySaved: true, contextUpdated: false };
      }
      throw caught;
    }

    if (epochRef.current !== requestEpoch || signal.aborted) {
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
      setSavedByWord((prev) => ({
        ...prev,
        [k]: {
          id: savedId || '',
          headword: typeof row?.headword === 'string' && row.headword.trim() ? row.headword.trim() : cleanHeadword,
          contextSentence: savedContext,
        },
      }));
    }

    return { id: savedId, alreadySaved, contextUpdated };
  }, [ownerKey, savedByWord]);

  return useMemo(
    () => (available ? { sessionKey, getSaved, saveWord } : null),
    [available, getSaved, saveWord, sessionKey],
  );
}
