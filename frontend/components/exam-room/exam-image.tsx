'use client';

// EXAM-IMAGE-LOAD-FAIL-1: every picture in a paper (map, plan, diagram, Task 1
// chart). When it does not load, the learner reads why and gets one button
// instead of an empty frame. One press first draws the tag again with the same
// address; if that fails too, it asks the room once for a fresh address.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import styles from './exam-image.module.css';

/** Reads the paper again and returns the address of this picture, or null. It must not change anything in the room. */
export type ExamImageRefresh = (imageKey?: number) => Promise<string | null>;

interface ExamImageContextValue {
  refresh?: ExamImageRefresh;
  /** The paper is submitted: the button stops, and a late reply is dropped. */
  closed: boolean;
  /** Learner, attempt and part. A reply asked for under another scope is dropped. */
  scope?: string;
}

const ExamImageContext = createContext<ExamImageContextValue>({ closed: false });

export function ExamImageProvider({ refresh, closed = false, scope = '', children }: { refresh?: ExamImageRefresh; closed?: boolean; scope?: string; children: ReactNode }) {
  const value = useMemo(() => ({ refresh, closed, scope }), [closed, refresh, scope]);
  return <ExamImageContext.Provider value={value}>{children}</ExamImageContext.Provider>;
}

const COPY = {
  en: {
    failed: 'This picture did not load.',
    still: 'This picture still did not load. Check your connection, then try again.',
    button: 'Load the picture again',
    loading: 'Loading the picture…',
  },
  vi: {
    failed: 'Hình chưa tải được.',
    still: 'Hình vẫn chưa tải được. Bạn kiểm tra mạng rồi thử lại.',
    button: 'Tải lại hình',
    loading: 'Đang tải lại hình…',
  },
} as const;

/**
 * shown    the picture is up, or its first load is under way
 * failed   it did not load; nothing is running
 * quiet    drawn again without a press (back online, or the room sent another address); the line stays up
 * same     the press: drawn again with the same address
 * asking   the press: waiting for a fresh address
 * fresh    the press: drawn with the fresh address
 */
type Step = 'shown' | 'failed' | 'quiet' | 'same' | 'asking' | 'fresh';
interface View { step: Step; src: string; draw: number; pressed: boolean }

export function ExamImage({ src, alt, className, imageKey, lang = 'en', imageLang, refresh: ownRefresh, closed: ownClosed }: {
  src: string;
  alt: string;
  className?: string;
  /** Question number the room looks the fresh address up by. */
  imageKey?: number;
  /** FR-002: English in a test, Vietnamese in practice. */
  lang?: keyof typeof COPY;
  /** Language of `alt`, when it differs from the page. */
  imageLang?: string;
  /** For a room that shows a single picture; otherwise the provider's. */
  refresh?: ExamImageRefresh;
  closed?: boolean;
}) {
  const room = useContext(ExamImageContext);
  const refresh = ownRefresh ?? room.refresh;
  const closed = ownClosed ?? room.closed;
  const [view, setView] = useState<View>({ step: 'shown', src, draw: 0, pressed: false });
  const [given, setGiven] = useState({ src, imageKey });
  // A question asked for one picture must not answer for another one, nor after the submit.
  const askRef = useRef(0);
  const closedRef = useRef(closed);
  closedRef.current = closed;
  const frameRef = useRef<HTMLSpanElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);

  if (given.src !== src || given.imageKey !== imageKey) {
    setGiven({ src, imageKey });
    setView((now) => (given.imageKey !== imageKey || now.step === 'shown'
      ? { step: 'shown', src, draw: now.draw + (given.imageKey !== imageKey ? 1 : 0), pressed: false }
      : { ...now, step: 'quiet', src, draw: now.draw + 1 }));
  }
  useEffect(() => {
    // Whatever was asked for before this belongs to another picture, attempt or part.
    setView((now) => (now.step === 'asking' ? { ...now, step: 'failed' } : now));
    return () => { askRef.current += 1; };
  }, [src, imageKey, room.scope]);

  const drawAgain = useCallback((step: Step, nextSrc?: string) => setView((now) => ({
    ...now, step, src: nextSrc ?? now.src, draw: now.draw + 1,
  })), []);

  const ask = useCallback(async () => {
    const mine = ++askRef.current;
    setView((now) => ({ ...now, step: 'asking' }));
    const next = refresh ? await refresh(imageKey).catch(() => null) : null;
    if (mine !== askRef.current) return;
    if (next && !closedRef.current) drawAgain('fresh', next);
    else setView((now) => ({ ...now, step: 'failed' }));
  }, [drawAgain, imageKey, refresh]);

  const failed = view.step !== 'shown';
  const busy = view.step === 'same' || view.step === 'asking' || view.step === 'fresh';

  const onError = () => {
    if (view.step === 'same') void ask();
    else setView((now) => ({ ...now, step: 'failed' }));
  };
  const onLoad = () => {
    // The button goes away with the line: keep the keyboard where the learner was.
    if (buttonRef.current && buttonRef.current === document.activeElement) frameRef.current?.focus({ preventScroll: true });
    setView((now) => (now.step === 'shown' ? now : { ...now, step: 'shown', pressed: false }));
  };

  // Back online: only the tag, never the paper, so a whole class does not ask at once.
  const idle = view.step === 'failed';
  useEffect(() => {
    if (!idle) return undefined;
    const online = () => drawAgain('quiet');
    window.addEventListener('online', online);
    return () => window.removeEventListener('online', online);
  }, [drawAgain, idle]);

  const copy = COPY[lang];
  const drawn = view.step !== 'failed' && view.step !== 'asking';
  return (
    <span className={styles.frame} data-exam-image={failed ? 'failed' : 'shown'} ref={frameRef} tabIndex={-1}>
      {drawn ? (
        <img
          alt={alt}
          className={className}
          key={view.draw}
          lang={imageLang}
          onError={onError}
          onLoad={onLoad}
          src={view.src}
          style={failed ? { display: 'none' } : undefined}
        />
      ) : null}
      {failed ? (
        <span className={styles.failed} lang={lang}>
          <span role="alert">{busy ? copy.loading : view.pressed ? copy.still : copy.failed}</span>
          <button
            aria-disabled={busy || undefined}
            className={styles.button}
            disabled={closed}
            onClick={() => {
              if (busy || closed) return;
              setView((now) => ({ ...now, step: 'same', draw: now.draw + 1, pressed: true }));
            }}
            ref={buttonRef}
            type="button"
          >
            {copy.button}
          </button>
        </span>
      ) : null}
    </span>
  );
}
