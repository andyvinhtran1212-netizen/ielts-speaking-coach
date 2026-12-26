'use client';

import { usePathname } from 'next/navigation';
import { useLayoutEffect } from 'react';

const ENGLISH_EXAM_ROUTES = new Set([
  '/reading/exam/session', '/listening/test/session', '/mock-exam',
]);

export function ExamLanguageBridge() {
  const pathname = usePathname();

  useLayoutEffect(() => {
    if (!pathname || !ENGLISH_EXAM_ROUTES.has(pathname.replace(/\/$/, ''))) return;
    const root = document.documentElement;
    // A browser that translates the page would turn the paper into Vietnamese and
    // freeze the text that React updates ("Saving…", "Passage 1 of 3").
    const exam = { lang: 'en', translate: 'no' };
    const previous = Object.keys(exam).map((name) => [name, root.getAttribute(name)] as const);
    for (const [name, value] of Object.entries(exam)) root.setAttribute(name, value);
    return () => {
      for (const [name, value] of previous) {
        if (value === null) root.removeAttribute(name);
        else root.setAttribute(name, value);
      }
    };
  }, [pathname]);

  return null;
}
