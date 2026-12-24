'use client';

// CLASS-LATE-RESULT-NOTE-1 (item 929, D-1202): a class task handed in after its
// deadline keeps its result but the class does not count it, and the result and
// review pages say so. The server decides `late`; this only words it. Quiet
// while loading and on any error, so the page never guesses.
import { useEffect, useState } from 'react';

import { vnDateTime } from '@/app/(authed-my-class)/course/assigned/assigned-v2-model';
import { useAuth } from '@/lib/auth/auth-provider';
import { getClassLateNote, type ClassLateNoteKind } from '@/lib/class-late-note-api';

import styles from './class-late-note.module.css';

type Props = { kind: ClassLateNoteKind; attemptId: string | null | undefined };

/** `classWork`: the page knows the attempt belongs to a class task; self-study never asks. */
export function ClassLateNote({ classWork, kind, attemptId }: Props & { classWork: boolean }) {
  return classWork && attemptId ? <LateNote kind={kind} attemptId={attemptId} /> : null;
}

function LateNote({ kind, attemptId }: { kind: ClassLateNoteKind; attemptId: string }) {
  const { status, user } = useAuth();
  const userId = status === 'signed-in' ? user?.id || null : null;
  // An answer belongs to one account and one attempt; any other is not shown.
  const key = userId ? `${userId}:${kind}:${attemptId}` : null;
  const [note, setNote] = useState<{ key: string; due: string } | null>(null);

  useEffect(() => {
    if (!key) return undefined;
    const controller = new AbortController();
    void (async () => {
      try {
        const answer = await getClassLateNote(kind, attemptId, controller.signal);
        const due = answer?.late === true ? vnDateTime(answer.due_at) : null;
        if (!controller.signal.aborted) setNote(due ? { key, due } : null);
      } catch {
        if (!controller.signal.aborted) setNote(null);
      }
    })();
    return () => controller.abort();
  }, [attemptId, key, kind]);

  if (!note || note.key !== key) return null;
  return (
    <p className={styles.note} role="status">
      Bạn nộp sau hạn {note.due} nên lớp không ghi nhận bài này. Kết quả vẫn được giữ để bạn xem lại.
    </p>
  );
}
