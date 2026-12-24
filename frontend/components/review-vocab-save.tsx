'use client';

import { useEffect, useRef, useState } from 'react';
import { stripBoldMarks } from '@/lib/bold-marks.mjs';
import type { ParsedReviewVocabEntry } from '@/lib/review-vocab-save.mjs';
import type { ReviewVocabBankController } from '@/lib/use-review-vocab-bank';
import styles from './review-vocab-save.module.css';

type FeedbackState = 'idle' | 'created' | 'updated' | 'duplicate';

export function ReviewVocabSaveButton({
  bank,
  entry,
  contextSentence,
}: {
  bank: ReviewVocabBankController | null | undefined;
  entry: ParsedReviewVocabEntry;
  contextSentence: string | null;
}) {
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<FeedbackState>('idle');
  const [error, setError] = useState(false);
  const sessionKey = bank?.sessionKey ?? null;
  const sessionRef = useRef(sessionKey);
  sessionRef.current = sessionKey;

  useEffect(() => {
    setBusy(false);
    setFeedback('idle');
    setError(false);
  }, [sessionKey, entry.headword]);

  if (!bank || !entry.headword) return null;

  const existing = bank.getSaved(entry.headword);
  const cleanContext = contextSentence ? stripBoldMarks(contextSentence).trim() || null : null;
  const hasNewContext = Boolean(existing && cleanContext && existing.contextSentence !== cleanContext);
  const isSaved = Boolean(existing) && !hasNewContext;

  let label = cleanContext ? 'Lưu từ kèm câu gốc' : 'Lưu vào sổ từ';
  if (busy) {
    label = 'Đang lưu…';
  } else if (feedback === 'created') {
    label = 'Đã lưu vào sổ từ';
  } else if (feedback === 'updated') {
    label = 'Đã có · đã cập nhật câu gốc';
  } else if (feedback === 'duplicate') {
    label = 'Đã có trong sổ từ';
  } else if (hasNewContext) {
    label = 'Đã có · cập nhật câu gốc';
  } else if (existing) {
    label = 'Đã có trong sổ từ';
  }

  async function onSave() {
    if (busy || !bank) return;
    const requestSession = sessionRef.current;
    setBusy(true);
    setError(false);
    try {
      const result = await bank.saveWord({
        headword: entry.headword,
        definitionVi: entry.definitionVi,
        contextSentence: cleanContext,
      });
      if (result.stale || sessionRef.current !== requestSession) return;
      if (!result.alreadySaved) {
        setFeedback('created');
      } else if (result.contextUpdated) {
        setFeedback('updated');
      } else {
        setFeedback('duplicate');
      }
    } catch {
      if (sessionRef.current === requestSession) {
        setError(true);
      }
    } finally {
      if (sessionRef.current === requestSession) {
        setBusy(false);
      }
    }
  }

  return (
    <span className={styles.wrap} aria-live="polite">
      <button
        type="button"
        className={isSaved || feedback !== 'idle' ? `${styles.button} ${styles.saved}` : styles.button}
        aria-label={`${label}: ${entry.headword}`}
        disabled={busy}
        onClick={() => void onSave()}
      >
        {label}
      </button>
      {error ? <span className={styles.error} role="alert">Không lưu được. Thử lại.</span> : null}
    </span>
  );
}
