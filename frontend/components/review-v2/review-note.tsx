'use client';

// LEARNERCORE-0063 amendment 4 (FR-106/FR-107): "Ghi chú của bạn" under each
// question's solution on the review pages' new tree.
//
// The notes of the attempt's test load once, separately from the review
// (a failed read hides the boxes; the review itself still shows). A save
// shows what the server returned, never the typed value (no optimistic
// state); a failed save keeps the typed text and says why at the box.
//
// What the learner is writing lives in a small store beside the page, not in
// the box: a filter or a passage change unmounts the card, and the text and
// its save must outlive that (REVIEW-NOTE-DRAFT-LOST-1). The store is read
// per question, so a keystroke renders one box and never the whole review.
import { useEffect, useId, useState, useSyncExternalStore } from 'react';

import { getBrowserJson, patchBrowserJsonAt } from '@/lib/browser-api';
import {
  NOTE_MAX_CHARS,
  normalizeReviewNotes,
  normalizeSavedNote,
  noteLength,
  noteSaveError,
  reviewNotesAvailable,
} from '@/lib/review-v2-model.mjs';
import { useUnsavedAnswersLeaveGuard } from '@/lib/use-unsaved-answers-leave-guard';

type Skill = 'listening' | 'reading';
type StoredNote = { body: string; updatedAt: string | null };
type NotesValue =
  | { status: 'off' | 'loading' | 'failed'; notes: Map<number, StoredNote> }
  | { status: 'ready'; notes: Map<number, StoredNote> };
export type ReviewNotesState = NotesValue & { drafts: NoteDrafts };

type NoteEntry = {
  /** What the learner typed since the last save; null = nothing typed. */
  draft: string | null;
  phase: 'idle' | 'saving' | 'saved' | 'deleted' | 'error';
  message: string;
  /** The server's answer to the last save (null = deleted); undefined = no save yet. */
  saved?: StoredNote | null;
};
const UNTOUCHED: NoteEntry = { draft: null, phase: 'idle', message: '' };

const savedBody = (entry: NoteEntry, loaded: StoredNote | undefined) =>
  (entry.saved === undefined ? loaded : entry.saved)?.body ?? '';
const isChanged = (entry: NoteEntry, loaded: StoredNote | undefined) =>
  entry.draft !== null && entry.draft.trim() !== savedBody(entry, loaded);

/** The notes being written for one owner (account + attempt). Another owner
 *  gets another store, so a late answer lands here and is never shown there. */
class NoteDrafts {
  private entries = new Map<number, NoteEntry>();
  private listeners = new Set<() => void>();

  constructor(readonly owner: string | null) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  entry(qNum: number): NoteEntry { return this.entries.get(qNum) ?? UNTOUCHED; }

  /** Some note is typed but not saved, or its save has no answer yet. */
  hasUnsaved(loaded: Map<number, StoredNote>): boolean {
    return [...this.entries].some(([qNum, entry]) => entry.phase === 'saving' || isChanged(entry, loaded.get(qNum)));
  }

  type(qNum: number, draft: string) {
    if (this.entry(qNum).phase === 'saving') return;
    this.update(qNum, { draft, phase: 'idle', message: '' });
  }

  async save(skill: Skill, attemptId: string, qNum: number) {
    const { draft, phase } = this.entry(qNum);
    if (draft === null || phase === 'saving') return;
    this.update(qNum, { phase: 'saving', message: '' });
    try {
      const raw = await patchBrowserJsonAt('/api/review-notes', '/api/review-notes',
        { skill, attempt_id: attemptId, q_num: qNum, body: draft }, { noRedirect: true });
      const result = normalizeSavedNote(raw, qNum);
      this.update(qNum, {
        draft: null,
        phase: result.body === null ? 'deleted' : 'saved',
        saved: result.body === null ? null : { body: result.body, updatedAt: result.updatedAt },
      });
    } catch (error) {
      this.update(qNum, { phase: 'error', message: noteSaveError(error) });
    }
  }

  private update(qNum: number, change: Partial<NoteEntry>) {
    this.entries.set(qNum, { ...this.entry(qNum), ...change });
    this.listeners.forEach((listener) => listener());
  }
}

const EMPTY = new Map<number, StoredNote>();

/** One read per attempt; `enabled` false (old tree, preview, share link) → no request.
 *  `owner` names the signed-in account and its attempt. Null (the session is
 *  being read again) hides what was typed; only another owner drops it. */
export function useReviewNotes(
  skill: Skill, attemptId: string | null, enabled: boolean, owner: string | null,
): ReviewNotesState {
  const key = enabled && attemptId && owner ? `${skill}:${attemptId}:${owner}` : null;
  const [state, setState] = useState<{ key: string; value: NotesValue } | null>(null);

  const [kept, setDrafts] = useState(() => new NoteDrafts(owner));
  let drafts = kept;
  if (owner && kept.owner !== owner) {
    drafts = new NoteDrafts(owner);
    setDrafts(drafts);
  }

  useEffect(() => {
    if (!key || !attemptId) return undefined;
    const abort = new AbortController();
    setState({ key, value: { status: 'loading', notes: EMPTY } });
    getBrowserJson('/api/review-notes', new URLSearchParams({ skill, attempt_id: attemptId }), abort.signal,
      { noRedirect: true }).then(
      (raw) => {
        if (!reviewNotesAvailable(raw)) {
          setState({ key, value: { status: 'off', notes: EMPTY } });
          return;
        }
        setState({ key, value: { status: 'ready', notes: normalizeReviewNotes(raw) } });
      },
      (error) => {
        if (abort.signal.aborted) return;
        (window as any).aver?.reportError?.('review notes: load failed', {
          type: 'review_notes_load_failed',
          detail: error instanceof Error ? error.message : String(error ?? ''),
        });
        setState({ key, value: { status: 'failed', notes: EMPTY } });
      },
    );
    return () => abort.abort();
  }, [attemptId, key, skill]);

  if (!key) return { status: 'off', notes: EMPTY, drafts };
  return { ...(state && state.key === key ? state.value : { status: 'loading', notes: EMPTY }), drafts };
}

/** Cut to the 500 characters the learner sees (code points), so typing stops there. */
function capped(text: string): string {
  const chars = [...text];
  return chars.length > NOTE_MAX_CHARS ? chars.slice(0, NOTE_MAX_CHARS).join('') : text;
}

/** Asks before the page is left while a note is not saved. Its own component,
 *  so the first keystroke does not render the page around it. */
export function ReviewNotesLeaveGuard({ notes }: { notes: ReviewNotesState }) {
  const { drafts, status } = notes;
  const unsaved = useSyncExternalStore(drafts.subscribe, () => drafts.hasUnsaved(notes.notes), () => false);
  // Boxes that are not on the page cannot be saved, so they do not hold it.
  useUnsavedAnswersLeaveGuard(unsaved && (status === 'loading' || status === 'ready'));
  return null;
}

export function ReviewNote({ skill, attemptId, qNum, notes }: {
  skill: Skill;
  attemptId: string;
  qNum: number;
  notes: ReviewNotesState;
}) {
  const id = useId();
  const { drafts } = notes;
  const loading = notes.status === 'loading';
  const entry = useSyncExternalStore(drafts.subscribe, () => drafts.entry(qNum), () => UNTOUCHED);
  const { phase, message } = entry;
  const saved = savedBody(entry, notes.notes.get(qNum));
  const draft = entry.draft ?? saved;
  const changed = isChanged(entry, notes.notes.get(qNum));
  const count = noteLength(draft);

  return (
    <div className="rv-note" data-q={qNum}>
      <label className="rv-note__label" htmlFor={`${id}-body`}>Ghi chú của bạn</label>
      <textarea
        id={`${id}-body`}
        className="rv-note__input"
        value={draft}
        rows={3}
        disabled={loading}
        readOnly={phase === 'saving'}
        aria-busy={phase === 'saving' || undefined}
        placeholder={loading ? 'Đang tải ghi chú…' : 'Ghi lại điều cần nhớ ở câu này, ví dụ từ bạn nghe nhầm.'}
        aria-describedby={`${id}-count ${id}-status`}
        onChange={(event) => drafts.type(qNum, capped(event.target.value))}
      />
      <div className="rv-note__foot">
        <span id={`${id}-count`} className="rv-note__count">{count}/{NOTE_MAX_CHARS} ký tự</span>
        <button type="button" className="rv-note__save" onClick={() => { void drafts.save(skill, attemptId, qNum); }}
          disabled={loading || phase === 'saving' || !changed}>
          {phase === 'saving' ? 'Đang lưu…' : 'Lưu ghi chú'}
        </button>
      </div>
      <p id={`${id}-status`} className={`rv-note__status${phase === 'error' ? ' is-error' : ''}`}
        role={phase === 'error' ? 'alert' : 'status'} aria-live="polite">
        {phase === 'error' ? message
          : phase !== 'saving' && changed ? 'Chưa lưu.'
          : phase === 'saved' ? 'Đã lưu ghi chú.'
          : phase === 'deleted' ? 'Đã xoá ghi chú.'
          : saved && !changed ? 'Lưu ô trống để xoá ghi chú.' : ''}
      </p>
    </div>
  );
}
