'use client';

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

import { passageRendererReady, readPassagePlace, restorePassagePlace } from '@/lib/passage-plain.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

const LOOK_AGAIN_MS = 2000;

/**
 * The passage as HTML, or '' while the text renderer is not here: the page then shows <PlainPassage>.
 * After ten seconds the miss is reported once, and the page keeps looking until the scripts arrive.
 * `scopeRef` holds the passage on screen, so a late swap can keep the reader's place.
 */
export function usePassageMarkdown({ markdown, scopeKey = '', scopeRef, where, format }: {
  markdown: string;
  scopeKey?: string;
  scopeRef: RefObject<HTMLElement | null>;
  /** Names the page in the error report. */
  where: string;
  /** Must be a stable function. */
  format?: (html: string) => string;
}): string {
  const source = markdown || '';
  const [rendered, setRendered] = useState({ scopeKey: '', source: '', html: '' });
  const reported = useRef(false);
  const place = useRef<ReturnType<typeof readPassagePlace>>(null);

  useEffect(() => {
    if (!source) return undefined;
    const controller = new AbortController();
    let timer: number | undefined;
    const render = () => {
      const out = window.renderMarkdown!(source, { breaks: false });
      place.current = readPassagePlace(scopeRef.current?.querySelector('[data-passage-plain]') ?? null);
      setRendered({ scopeKey, source, html: format ? format(out) : out });
    };
    const lookAgain = () => {
      if (passageRendererReady()) { render(); return; }
      timer = window.setTimeout(lookAgain, LOOK_AGAIN_MS);
    };
    if (reported.current) lookAgain();
    else {
      void whenGlobalReady(
        passageRendererReady,
        `window.renderMarkdown, marked, DOMPurify (${where})`,
        { signal: controller.signal },
      ).then((ready) => {
        if (controller.signal.aborted) return;
        if (ready) { render(); return; }
        reported.current = true;
        lookAgain();
      });
    }
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [format, scopeKey, scopeRef, source, where]);

  const html = source && rendered.scopeKey === scopeKey && rendered.source === source ? rendered.html : '';
  useLayoutEffect(() => {
    if (!html) return;
    restorePassagePlace(scopeRef.current, place.current);
    place.current = null;
  }, [html, scopeRef]);
  return html;
}
