'use client';

import { useId, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { clearLocalDraft, listLocalDrafts } from '@/lib/writing-local-draft.mjs';
import { isClosedByArchive, retainedDraftsHint, showsRetainedDraft } from '@/lib/writing-submit-conflict.mjs';

import { receiptStore, tabStorage } from './reconcile-submissions';
import type { WritingAssignment } from './use-writing-essays';
import styles from './writing-essays.module.css';

/** The blank practice sheet keeps its text under this id; it is not a submission. */
const BLANK_SHEET_ID = '__library_compose__';

/**
 * Text this browser still holds for assignments that are already handed in,
 * or whose class was archived before that (H99, D-902). Read-only: it never reopens the assignment.
 */
export function RetainedDrafts({ accountId, assignments, onEmptied }: {
  accountId: string;
  assignments: readonly WritingAssignment[];
  /** The last copy was dropped and the block is gone. */
  onEmptied: () => void;
}) {
  const id = useId();
  const box = useRef<HTMLElement>(null);
  const [, redraw] = useState(0);
  const byId = new Map(assignments.map((a) => [String(a.id), a]));
  const read = () => listLocalDrafts(tabStorage(), accountId).filter(({ assignmentId }) => {
    if (assignmentId === BLANK_SHEET_ID) return false;
    return showsRetainedDraft(byId.get(assignmentId), Boolean(receiptStore()?.read(accountId, assignmentId)));
  });
  const copies = read();
  if (!copies.length) return null;

  const discard = (assignmentId: string) => {
    clearLocalDraft(tabStorage(), accountId, assignmentId);
    if (read().length) box.current?.focus();
    else onEmptied();
    redraw((n) => n + 1);
  };

  return (
    <section ref={box} tabIndex={-1} aria-labelledby={id} className={styles.drafts}>
      <h2 id={id} className={styles.draftsTitle}>Bản viết dở chưa được nộp</h2>
      <p className={styles.draftsHint}>{retainedDraftsHint(copies.some(({ assignmentId }) => isClosedByArchive(byId.get(assignmentId))))}</p>
      {copies.map(({ assignmentId, text }) => {
        const listed = byId.get(assignmentId);
        return (
          <DraftCopy
            key={assignmentId}
            title={listed?.name || listed?.writing_prompts?.title || 'Bài đã nộp'}
            text={text}
            onDiscard={() => discard(assignmentId)}
          />
        );
      })}
    </section>
  );
}

/** One text to copy out. Without `onDiscard` it lives on the server and cannot be dropped here. */
export function DraftCopy({ title, text, onDiscard }: { title: string; text: string; onDiscard?: () => void }) {
  const id = useId();
  const area = useRef<HTMLTextAreaElement>(null);
  const [status, setStatus] = useState('');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setStatus('Đã sao chép.');
    } catch {
      area.current?.focus();
      area.current?.select();
      setStatus('Không sao chép tự động được. Đoạn chữ đã được chọn, hãy nhấn Ctrl+C.');
    }
  };
  return (
    <div className={styles.draft}>
      <label htmlFor={id} className={styles.draftLabel}>{title}</label>
      <textarea ref={area} id={id} readOnly rows={6} value={text} className={styles.draftText} />
      <div className={styles.draftActions}>
        <Button variant="secondary" onClick={() => { void copy(); }}>Sao chép</Button>
        {onDiscard ? <Button variant="text" onClick={onDiscard}>Đã sao chép, bỏ bản này</Button> : null}
        <span role="status" className={styles.draftStatus}>{status}</span>
      </div>
    </div>
  );
}
