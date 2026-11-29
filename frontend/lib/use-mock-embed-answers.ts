'use client';

import { useCallback, useEffect, useRef } from 'react';

export interface MockEmbedAnswersOptions {
  enabled: boolean;
  section: 'reading' | 'listening';
  active: boolean;
  questionNumbers: ReadonlyArray<number>;
  answers: ReadonlyMap<number, string>;
}

/**
 * EXAMMOCK-0071 FR-014: when running embedded inside the mock exam runner
 * (`mock_embed=1`), report `{ type: 'mock-answers', section, questions }`
 * to the same-origin parent whenever the rendered paper's answers load or
 * change, and reply to `{ type: 'mock-answers-request' }` from that parent.
 */
export function useMockEmbedAnswers({
  enabled,
  section,
  active,
  questionNumbers,
  answers,
}: MockEmbedAnswersOptions) {
  const latestRef = useRef({ enabled, active, questionNumbers, answers });
  latestRef.current = { enabled, active, questionNumbers, answers };

  const postMockAnswers = useCallback(() => {
    const latest = latestRef.current;
    if (!latest.enabled || !latest.active || typeof window === 'undefined' || window.parent === window) {
      return;
    }
    const seen = new Set<number>();
    const questions: { q: number; answered: boolean }[] = [];
    for (const raw of latest.questionNumbers) {
      const q = Number(raw);
      if (!Number.isInteger(q) || q < 1 || seen.has(q)) continue;
      seen.add(q);
      questions.push({ q, answered: latest.answers.has(q) });
    }
    if (!questions.length) return; // paper not drawn yet: no list rather than "none blank"
    questions.sort((a, b) => a.q - b.q);
    try {
      window.parent.postMessage(
        { type: 'mock-answers', section, questions },
        window.location.origin,
      );
    } catch {
      // the parent's submit dialog then has no list; submit still works
    }
  }, [section]);

  useEffect(() => {
    if (!enabled || !active || !questionNumbers.length) return;
    postMockAnswers();
  }, [enabled, active, questionNumbers, answers, postMockAnswers]);

  useEffect(() => {
    if (!enabled) return undefined;
    const handler = (event: MessageEvent) => {
      if (event.origin !== window.location.origin
          || event.source !== window.parent
          || event.data?.type !== 'mock-answers-request') {
        return;
      }
      postMockAnswers();
    };
    window.addEventListener('message', handler);
    return () => window.removeEventListener('message', handler);
  }, [enabled, postMockAnswers]);
}
