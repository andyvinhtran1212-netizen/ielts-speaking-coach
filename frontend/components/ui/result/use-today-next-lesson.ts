'use client';

import { useEffect, useState } from 'react';

import { getBrowserJson } from '@/lib/browser-api';
import { normalizeToday } from '@/lib/today-v2-model.mjs';

export type TodayNextLessonTarget = { href: string; title: string } | null;

/**
 * Reads the learner's next course lesson from `/api/student/today` for
 * result-sheet next-step exits. Fails closed to `null` (skill-hub fallback).
 */
export function useTodayNextLesson(enabled = true): TodayNextLessonTarget {
  const [nextLesson, setNextLesson] = useState<TodayNextLessonTarget>(null);

  useEffect(() => {
    if (!enabled) {
      setNextLesson(null);
      return undefined;
    }
    const abort = new AbortController();
    (async () => {
      try {
        const raw = await getBrowserJson('/api/student/today', undefined, abort.signal);
        const lesson = normalizeToday(raw)?.nextLesson;
        if (!abort.signal.aborted && lesson) {
          setNextLesson({ href: lesson.href, title: lesson.title });
        }
      } catch {
        // Fall back to the skill hub when `/api/student/today` is unavailable.
      }
    })();
    return () => abort.abort();
  }, [enabled]);

  return nextLesson;
}
