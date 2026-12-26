'use client';

// "Dặn dò" of an assigned task (item 609), on "Bài được giao" and in the
// homework of a session. Plain text with its line breaks; past three lines it
// is cut and gets a "Xem thêm" button.
import { useId, useLayoutEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';

import styles from './teacher-note.module.css';

const MAX_LINES = 3;

export function TeacherNote({ text, titleId }: { text: string | null; titleId: string }) {
  const note = text?.trim();
  const id = useId();
  const ref = useRef<HTMLParagraphElement>(null);
  const [long, setLong] = useState(false);
  const [open, setOpen] = useState(false);

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return undefined;
    // `scrollHeight` is the full text, cut or not, so one rule serves both states.
    const measure = () => {
      const line = parseFloat(getComputedStyle(element).lineHeight);
      if (element.scrollHeight) setLong(element.scrollHeight > line * MAX_LINES + 1);
    };
    measure();
    let live = true;
    // The first load draws a fallback font, whose lines may break elsewhere.
    void document.fonts?.ready.then(() => { if (live) measure(); });
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
    observer?.observe(element);
    return () => {
      live = false;
      observer?.disconnect();
    };
  }, [note]);

  if (!note) return null;
  return (
    <>
      <p ref={ref} id={id} className={`${styles.note} ${open ? '' : styles.cut}`}>Dặn dò: {note}</p>
      {long ? (
        <Button variant="text" className={styles.toggle} aria-expanded={open} aria-controls={id}
          aria-describedby={titleId} onClick={() => setOpen((was) => !was)}>
          {open ? 'Thu gọn' : 'Xem thêm'}
        </Button>
      ) : null}
    </>
  );
}
