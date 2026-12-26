import { useCallback, useEffect, useRef, useState } from 'react';

import { getBrowserJson } from '@/lib/browser-api';
import { openClassAssignment, type OpenableAssignment } from '@/lib/class-assignment-open';
import { pageErrorMessage } from '@/lib/learner-error-message.mjs';
import { normalizeMyClassResponse } from '@/lib/my-class-model.mjs';
import { resultExits } from '@/lib/result-next-step-model.mjs';

export type ClassReviewNextExit = {
  key: string;
  label: string;
  href: string;
  detail?: string;
  source?: string;
};

export type ClassReviewNextResult = {
  status: 'idle' | 'loading' | 'ready' | 'empty' | 'error';
  row: OpenableAssignment | null;
  exit: ClassReviewNextExit | null;
};

function rowResultAttemptId(resultPath: unknown): string | null {
  if (typeof resultPath !== 'string' || !resultPath.includes('?')) return null;
  const query = resultPath.slice(resultPath.indexOf('?') + 1);
  return new URLSearchParams(query).get('attempt_id')?.trim() || null;
}

/**
 * Resolve the next unsubmitted class assignment for a submitted Listening or
 * Reading review opened with `from=my-class`, reusing Speaking's `resultExits`
 * priority rule while excluding the assignment currently being reviewed.
 */
export function selectClassReviewNextStep(opts: {
  raw: unknown;
  skill: 'listening' | 'reading';
  attemptId?: string | null;
  classItemId?: string | null;
  backHref: string;
}): ClassReviewNextResult {
  const parsed = normalizeMyClassResponse(opts.raw);
  if (!parsed) return { status: 'error', row: null, exit: null };
  if (!parsed.hasClass) return { status: 'empty', row: null, exit: null };
  if (
    parsed.warnings?.includes('assignments')
    || parsed.warnings?.includes('assignments_contract')
    || !Array.isArray(parsed.assignments)
  ) {
    return { status: 'error', row: null, exit: null };
  }
  const filtered = parsed.assignments.filter((row: any) => {
    if (!row) return false;
    if (opts.classItemId && row.itemId === opts.classItemId) return false;
    if (opts.attemptId && rowResultAttemptId(row.resultPath) === opts.attemptId) return false;
    return true;
  });
  const assignmentHref = (row: { itemId?: string }) => (
    row?.itemId ? `/course/assigned?item=${encodeURIComponent(row.itemId)}` : null
  );
  const exits = resultExits({
    skill: opts.skill,
    hasAnnotations: false,
    retryHref: null,
    assignments: filtered,
    assignmentHref,
    nextLesson: null,
    returnHref: opts.backHref,
    hideHub: true,
  }) as ClassReviewNextExit[];
  const nextExit = exits.find((item) => item?.source === 'assignment') ?? null;
  if (!nextExit) return { status: 'empty', row: null, exit: null };
  const row = filtered.find((item: any) => assignmentHref(item) === nextExit.href) ?? null;
  if (!row) return { status: 'empty', row: null, exit: null };
  return { status: 'ready', row, exit: nextExit };
}

export function useClassReviewNextStep(opts: {
  enabled: boolean;
  skill: 'listening' | 'reading';
  attemptId?: string | null;
  classItemId?: string | null;
  backHref: string;
  ownerKey: string;
}) {
  const [state, setState] = useState<ClassReviewNextResult>({ status: 'idle', row: null, exit: null });
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState('');
  const openingRef = useRef(false);
  const aliveRef = useRef(true);
  const ownerRef = useRef(opts.ownerKey);
  ownerRef.current = opts.ownerKey;

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  useEffect(() => {
    if (!opts.enabled) {
      setState({ status: 'idle', row: null, exit: null });
      setOpenError('');
      return undefined;
    }
    if (typeof window === 'undefined' || typeof window.api?.getWith !== 'function') {
      setState({ status: 'error', row: null, exit: null });
      return undefined;
    }
    const controller = new AbortController();
    setState({ status: 'loading', row: null, exit: null });
    setOpenError('');
    void Promise.resolve(getBrowserJson('/api/class/me', undefined, controller.signal))
      .then((raw) => {
        if (controller.signal.aborted) return;
        setState(selectClassReviewNextStep({
          raw,
          skill: opts.skill,
          attemptId: opts.attemptId,
          classItemId: opts.classItemId,
          backHref: opts.backHref,
        }));
      })
      .catch(() => {
        if (!controller.signal.aborted) setState({ status: 'error', row: null, exit: null });
      });
    return () => controller.abort();
  }, [opts.attemptId, opts.backHref, opts.classItemId, opts.enabled, opts.ownerKey, opts.skill]);

  const openNext = useCallback(async () => {
    const row = state.row;
    if (!row || openingRef.current) return;
    const expectedOwner = opts.ownerKey;
    openingRef.current = true;
    setOpening(true);
    setOpenError('');
    try {
      await openClassAssignment(row, {
        router: { push: (href: string) => { window.location.assign(href); } },
        isCurrent: () => aliveRef.current && ownerRef.current === expectedOwner,
      });
    } catch (caught) {
      if (!aliveRef.current || ownerRef.current !== expectedOwner) return;
      const message = pageErrorMessage(caught, 'vui lòng quay về Lớp học của tôi.');
      if (message) setOpenError(`Không mở được bài tiếp theo: ${message}`);
    } finally {
      openingRef.current = false;
      if (aliveRef.current) setOpening(false);
    }
  }, [opts.ownerKey, state.row]);

  return {
    status: state.status,
    nextExit: state.exit,
    row: state.row,
    opening,
    openError,
    openNext,
  };
}
