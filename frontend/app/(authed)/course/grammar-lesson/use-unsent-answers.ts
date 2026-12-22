'use client';

// Choices picked but not sent yet, kept for a page reload (typed text is kept
// by the lesson itself, `lib/grammar-lesson-draft.mjs`). Only in
// this tab (`sessionStorage`), per account and assignment, and removed once
// sent or signed out. The server stays the only record of a sent answer.
import { useEffect, useRef } from 'react';

import type { useAssignedGrammarLesson } from './workspace';

type Work = ReturnType<typeof useAssignedGrammarLesson>;
type Unsent = { choices: Record<string, number> };

const PREFIX = 'av-grammar-lesson-unsent:';

function read(key: string): Unsent | null {
  try {
    const value = JSON.parse(window.sessionStorage.getItem(key) || 'null');
    return value && typeof value === 'object' ? { choices: value.choices || {} } : null;
  } catch { return null; }
}

function write(key: string, value: Unsent) {
  try {
    if (Object.keys(value.choices).length) {
      window.sessionStorage.setItem(key, JSON.stringify(value));
    } else window.sessionStorage.removeItem(key);
  } catch { /* Storage blocked or full: the page still works, a reload loses the choice. */ }
}

export function useUnsentAnswers({ authStatus, userId, itemId, lesson, loadedFor, choices, setChoices }: Work) {
  const key = userId && itemId ? `${PREFIX}${userId}:${itemId}` : '';
  const restored = useRef('');
  const lastKey = useRef('');

  useEffect(() => {
    if (authStatus === 'signed-out' && lastKey.current) {
      try { window.sessionStorage.removeItem(lastKey.current); } catch { /* nothing stored */ }
      restored.current = '';
    }
    if (key) lastKey.current = key;
  }, [authStatus, key]);

  useEffect(() => {
    // Right after an account change `lesson` and `choices` are still the previous learner's.
    // Coming back later must read the stored choices again, not write empty ones over them.
    if (key && loadedFor !== `${userId}:${itemId}`) { restored.current = ''; return; }
    if (!key || !lesson) return;
    const open = new Map(lesson.questions
      .filter((question) => question.answer_text == null && question.selected_index == null)
      .map((question) => [question.id, question]));
    if (restored.current !== key) {
      restored.current = key;
      const saved = read(key);
      if (saved) {
        setChoices((prev) => ({
          ...Object.fromEntries(Object.entries(saved.choices).filter(([id, index]) => index < (open.get(id)?.options?.length ?? 0))),
          ...prev,
        }));
        return;
      }
    }
    write(key, { choices: Object.fromEntries(Object.entries(choices).filter(([id]) => open.has(id))) });
  }, [key, userId, itemId, lesson, loadedFor, choices, setChoices]);
}
