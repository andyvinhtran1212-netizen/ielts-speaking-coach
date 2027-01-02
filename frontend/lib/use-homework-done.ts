'use client';

import { useCallback, useEffect, useState } from 'react';

import { withDeadline } from '@/lib/request-with-timeout.mjs';

export const HOMEWORK_DONE_TIMEOUT_MS = 3_000;
export const HOMEWORK_DONE_RECORDED_COPY =
  'You have already submitted this test. Your class result stays the same if you try again.';
export const HOMEWORK_DONE_UNRECORDED_COPY = 'You have already submitted this test.';
export const HOMEWORK_DONE_ERROR_COPY = 'Could not check your submission status.';
export const HOMEWORK_DONE_LOADING_COPY = 'Checking your submission status…';

export type HomeworkDoneAttempt = {
  attempt_id: string;
  submitted_at: string;
  class_result_recorded: boolean;
};

export type HomeworkDoneStatus = 'idle' | 'loading' | 'done' | 'none' | 'error' | 'timeout';

export type HomeworkDoneViewState = {
  status: Exclude<HomeworkDoneStatus, 'idle'>;
  attempt: HomeworkDoneAttempt | null;
  resultsHref: string | null;
  retry: () => void;
};

export function homeworkDonePath(
  skill: 'listening' | 'reading',
  testId: string,
  classItem: string,
): string {
  const encodedTestId = encodeURIComponent(testId);
  const encodedClassItem = encodeURIComponent(classItem);
  return skill === 'listening'
    ? `/api/listening/tests/${encodedTestId}/attempts/homework-done?class_item=${encodedClassItem}`
    : `/api/reading/test/${encodedTestId}/attempts/homework-done?class_item=${encodedClassItem}`;
}

export function homeworkDoneMessage(attempt: HomeworkDoneAttempt): string {
  return attempt.class_result_recorded
    ? HOMEWORK_DONE_RECORDED_COPY
    : HOMEWORK_DONE_UNRECORDED_COPY;
}

function parseHomeworkDonePayload(
  payload: unknown,
): { kind: 'done'; attempt: HomeworkDoneAttempt } | { kind: 'none' } | { kind: 'error' } {
  if (!payload || typeof payload !== 'object' || !('attempt' in payload)) {
    return { kind: 'error' };
  }
  const raw = (payload as { attempt: unknown }).attempt;
  if (raw === null) return { kind: 'none' };
  if (!raw || typeof raw !== 'object') return { kind: 'error' };
  const attempt = raw as Record<string, unknown>;
  const attemptId = typeof attempt.attempt_id === 'string' ? attempt.attempt_id.trim() : '';
  if (!attemptId) return { kind: 'error' };
  return {
    kind: 'done',
    attempt: {
      attempt_id: attemptId,
      submitted_at: typeof attempt.submitted_at === 'string' ? attempt.submitted_at : '',
      class_result_recorded: attempt.class_result_recorded === true,
    },
  };
}

type StoredResult = {
  key: string;
  status: 'done' | 'none' | 'error' | 'timeout';
  attempt: HomeworkDoneAttempt | null;
};

export function useHomeworkDone({
  skill,
  testId,
  classItem,
  enabled,
}: {
  skill: 'listening' | 'reading';
  testId: string | null | undefined;
  classItem: string | null | undefined;
  enabled: boolean;
}): {
  status: HomeworkDoneStatus;
  attempt: HomeworkDoneAttempt | null;
  retry: () => void;
} {
  const cleanTestId = String(testId ?? '').trim();
  const cleanClassItem = String(classItem ?? '').trim();
  const active = Boolean(enabled && cleanTestId && cleanClassItem);
  const [retryNonce, setRetryNonce] = useState(0);
  const requestKey = active ? `${skill}:${cleanTestId}:${cleanClassItem}:${retryNonce}` : null;
  const [result, setResult] = useState<StoredResult | null>(null);

  const retry = useCallback(() => {
    setRetryNonce((value) => value + 1);
  }, []);

  useEffect(() => {
    if (!active || !requestKey) return undefined;
    let cancelled = false;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const api = typeof window !== 'undefined' ? (window as unknown as {
      api?: {
        get?: (path: string) => Promise<unknown>;
        getWith?: (path: string, headers?: unknown, opts?: { signal?: AbortSignal }) => Promise<unknown>;
      };
    }).api : undefined;

    if (!api || (typeof api.getWith !== 'function' && typeof api.get !== 'function')) {
      setResult({ key: requestKey, status: 'error', attempt: null });
      return undefined;
    }

    const path = homeworkDonePath(skill, cleanTestId, cleanClassItem);
    const requestPromise = typeof api.getWith === 'function'
      ? api.getWith(path, undefined, controller ? { signal: controller.signal } : undefined)
      : api.get!(path);

    void withDeadline(Promise.resolve(requestPromise), {
      timeoutMs: HOMEWORK_DONE_TIMEOUT_MS,
      message: 'homework-done-timeout',
      onTimeout: () => controller?.abort(),
    }).then(
      (payload) => {
        if (cancelled) return;
        const parsed = parseHomeworkDonePayload(payload);
        if (parsed.kind === 'done') {
          setResult({ key: requestKey, status: 'done', attempt: parsed.attempt });
        } else if (parsed.kind === 'none') {
          setResult({ key: requestKey, status: 'none', attempt: null });
        } else {
          setResult({ key: requestKey, status: 'error', attempt: null });
        }
      },
      (caught: unknown) => {
        if (cancelled) return;
        const timedOut = Boolean((caught as { timeout?: boolean } | null)?.timeout);
        setResult({ key: requestKey, status: timedOut ? 'timeout' : 'error', attempt: null });
      },
    );

    return () => {
      cancelled = true;
      controller?.abort();
      setResult(null);
    };
  }, [active, cleanClassItem, cleanTestId, requestKey, skill]);

  if (!active || !requestKey) {
    return { status: 'idle', attempt: null, retry };
  }
  if (!result || result.key !== requestKey) {
    return { status: 'loading', attempt: null, retry };
  }
  return { status: result.status, attempt: result.attempt, retry };
}
