'use client';

// Thẻ Ghi chú chăm sóc (ADMINIA-0074 FR-032; G09-T11 / G09-T35): reads and writes
// /admin/learners/{ref}/care-notes and /admin/care-notes/{note_id}.
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';

import { Dialog } from '@/components/admin-directory-ui';
import {
  createCareNote,
  deleteCareNote,
  getCareNotes,
  updateCareNote,
  type CareNoteWire,
  type LearnerDetailWire,
} from '@/lib/admin-learners-api';
import {
  CARE_NOTE_BODY_MAX,
  CARE_NOTE_NEXT_ACTION_MAX,
  canEditOrDeleteNote,
  canToggleDoneNote,
  careNoteErrorInfo,
  careNoteMetaLine,
  careNotePayloadForPatch,
  careNoteStatusText,
  validateCareNoteInput,
} from '@/lib/admin-learner-profile-model.mjs';

type Banner = { kind: 'success' | 'error'; text: string };
type Editing = { ctx: string; id: string; body: string; nextAction: string; dueOn: string };

export function careNotesContext(learnerRef: string, detail: LearnerDetailWire): string {
  return JSON.stringify([learnerRef, detail.canonical_ref ?? detail.ref ?? '', detail.account?.user_id ?? '', detail.student_id ?? '']);
}

export function LearnerCareNotesTab({
  learnerRef,
  detail,
  focusComposeTick = 0,
  onChanged,
}: {
  learnerRef: string;
  detail: LearnerDetailWire;
  focusComposeTick?: number;
  onChanged: (banner: Banner | null) => Promise<void> | void;
}) {
  const ctx = careNotesContext(learnerRef, detail);
  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const loadSeq = useRef(0);
  const composeRef = useRef<HTMLTextAreaElement>(null);

  const [notesFor, setNotesFor] = useState<{ ctx: string; items: CareNoteWire[] | null; error: string | null } | null>(null);
  const items = notesFor && notesFor.ctx === ctx ? notesFor.items : null;
  const loadError = notesFor && notesFor.ctx === ctx ? notesFor.error : null;

  const [body, setBody] = useState('');
  const [nextAction, setNextAction] = useState('');
  const [dueOn, setDueOn] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  const [editing, setEditing] = useState<Editing | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<{ ctx: string; note: CareNoteWire } | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [reloadPrompt, setReloadPrompt] = useState<{ ctx: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  // Reset form and local edit/confirm state when switching learners.
  useEffect(() => {
    setBody('');
    setNextAction('');
    setDueOn('');
    setFormError(null);
    setEditing(null);
    setEditError(null);
    setDeleting(null);
    setDeleteError(null);
    setActionError(null);
    setReloadPrompt(null);
    setBusy(false);
  }, [ctx]);

  useEffect(() => {
    if (focusComposeTick > 0) composeRef.current?.focus();
  }, [focusComposeTick]);

  const loadNotes = useCallback(async (signal?: AbortSignal) => {
    const capturedCtx = ctxRef.current;
    const seq = ++loadSeq.current;
    setNotesFor((prev) => (prev && prev.ctx === capturedCtx ? { ...prev, error: null } : null));
    try {
      const out = await getCareNotes(learnerRef, signal);
      if (signal?.aborted || !mounted.current || ctxRef.current !== capturedCtx || seq !== loadSeq.current) return;
      setNotesFor({ ctx: capturedCtx, items: Array.isArray(out?.items) ? out.items : [], error: null });
    } catch (caught) {
      if (signal?.aborted || !mounted.current || ctxRef.current !== capturedCtx || seq !== loadSeq.current) return;
      const info = careNoteErrorInfo(caught, 'tải');
      setNotesFor({ ctx: capturedCtx, items: null, error: info.text });
    }
  }, [learnerRef]);

  useEffect(() => {
    const ac = new AbortController();
    void loadNotes(ac.signal);
    return () => { ac.abort(); };
  }, [ctx, loadNotes]);

  const reloadAll = async () => {
    setReloadPrompt(null);
    setActionError(null);
    setEditError(null);
    await loadNotes();
  };

  const handleCreate = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const checked = validateCareNoteInput({ body, nextAction, dueOn });
    if (!checked.ok) {
      setFormError(checked.error);
      return;
    }
    const capturedCtx = ctxRef.current;
    setBusy(true);
    setFormError(null);
    setActionError(null);
    setReloadPrompt(null);
    try {
      await createCareNote(learnerRef, checked.payload);
      if (!mounted.current || ctxRef.current !== capturedCtx) return;
      setBody('');
      setNextAction('');
      setDueOn('');
      await loadNotes();
      if (!mounted.current || ctxRef.current !== capturedCtx) return;
      await onChanged({ kind: 'success', text: 'Đã lưu ghi chú chăm sóc.' });
    } catch (caught) {
      if (!mounted.current || ctxRef.current !== capturedCtx) return;
      const info = careNoteErrorInfo(caught, 'lưu');
      setFormError(info.text);
      if (info.reloadRecommended) setReloadPrompt({ ctx: capturedCtx, text: info.text });
    } finally {
      if (mounted.current && ctxRef.current === capturedCtx) setBusy(false);
    }
  };

  const handleToggleDone = async (note: CareNoteWire) => {
    if (!canToggleDoneNote(note) || !note.id) return;
    const capturedCtx = ctxRef.current;
    const markDone = !note.done_at;
    setBusy(true);
    setActionError(null);
    setReloadPrompt(null);
    try {
      await updateCareNote(note.id, { done: markDone });
      if (!mounted.current || ctxRef.current !== capturedCtx) return;
      await loadNotes();
      if (!mounted.current || ctxRef.current !== capturedCtx) return;
      await onChanged({ kind: 'success', text: markDone ? 'Đã đánh dấu xong.' : 'Đã mở lại ghi chú.' });
    } catch (caught) {
      if (!mounted.current || ctxRef.current !== capturedCtx) return;
      const info = careNoteErrorInfo(caught, 'cập nhật');
      if (info.reloadRecommended) setReloadPrompt({ ctx: capturedCtx, text: info.text });
      else setActionError(info.text);
    } finally {
      if (mounted.current && ctxRef.current === capturedCtx) setBusy(false);
    }
  };

  const handleSaveEdit = async (event: FormEvent<HTMLFormElement>, original: CareNoteWire) => {
    event.preventDefault();
    if (!editing || editing.ctx !== ctx || !original.id) return;
    const checked = careNotePayloadForPatch(original, editing);
    if (!checked.ok) {
      setEditError(checked.error);
      return;
    }
    if (!checked.changed) {
      setEditing(null);
      setEditError(null);
      return;
    }
    const capturedCtx = ctxRef.current;
    setBusy(true);
    setEditError(null);
    setActionError(null);
    setReloadPrompt(null);
    try {
      await updateCareNote(original.id, checked.payload);
      if (!mounted.current || ctxRef.current !== capturedCtx) return;
      setEditing(null);
      await loadNotes();
      if (!mounted.current || ctxRef.current !== capturedCtx) return;
      await onChanged({ kind: 'success', text: 'Đã cập nhật ghi chú chăm sóc.' });
    } catch (caught) {
      if (!mounted.current || ctxRef.current !== capturedCtx) return;
      const info = careNoteErrorInfo(caught, 'sửa');
      if (info.reloadRecommended) {
        // On 503 care_note_saved_unreadable or 409 note_locked / 404, close blind
        // edit submission and surface the reload prompt so changes are not re-sent.
        setEditing(null);
        setReloadPrompt({ ctx: capturedCtx, text: info.text });
      } else {
        setEditError(info.text);
      }
    } finally {
      if (mounted.current && ctxRef.current === capturedCtx) setBusy(false);
    }
  };

  const confirmDelete = async () => {
    if (!deleting || deleting.ctx !== ctx || !deleting.note.id) return;
    const capturedCtx = ctxRef.current;
    const noteId = deleting.note.id;
    setBusy(true);
    setDeleteError(null);
    setActionError(null);
    try {
      await deleteCareNote(noteId);
      if (!mounted.current || ctxRef.current !== capturedCtx) return;
      setDeleting(null);
      await loadNotes();
      if (!mounted.current || ctxRef.current !== capturedCtx) return;
      await onChanged({ kind: 'success', text: 'Đã xoá ghi chú chăm sóc.' });
    } catch (caught) {
      if (!mounted.current || ctxRef.current !== capturedCtx) return;
      const info = careNoteErrorInfo(caught, 'xoá');
      setDeleteError(info.text);
      if (info.reloadRecommended) setReloadPrompt({ ctx: capturedCtx, text: info.text });
    } finally {
      if (mounted.current && ctxRef.current === capturedCtx) setBusy(false);
    }
  };

  const activeReload = reloadPrompt && reloadPrompt.ctx === ctx ? reloadPrompt.text : null;
  const activeEditing = editing && editing.ctx === ctx ? editing : null;
  const activeDelete = deleting && deleting.ctx === ctx ? deleting.note : null;

  return (
    <div className="lp-notes-tab">
      <section className="lp-block" aria-labelledby="lp-care-compose">
        <h2 id="lp-care-compose">Thêm ghi chú chăm sóc</h2>
        <form className="lp-note-form" onSubmit={(e) => void handleCreate(e)} noValidate>
          <label className="acd-field">
            <span>Nội dung ghi chú</span>
            <textarea
              ref={composeRef}
              rows={3}
              maxLength={CARE_NOTE_BODY_MAX}
              value={body}
              disabled={busy}
              placeholder="Ghi lại trao đổi với học viên, khó khăn đang gặp hoặc lưu ý tiếp theo…"
              onChange={(e) => { setBody(e.target.value); if (formError) setFormError(null); }}
            />
          </label>
          <div className="lp-note-form__row">
            <label className="acd-field">
              <span>Việc tiếp theo (tuỳ chọn)</span>
              <input
                type="text"
                maxLength={CARE_NOTE_NEXT_ACTION_MAX}
                value={nextAction}
                disabled={busy}
                placeholder="Ví dụ: Gọi nhắc lịch thi thử"
                onChange={(e) => { setNextAction(e.target.value); if (formError) setFormError(null); }}
              />
            </label>
            <label className="acd-field">
              <span>Ngày hẹn (tuỳ chọn)</span>
              <input
                type="date"
                value={dueOn}
                disabled={busy}
                onChange={(e) => { setDueOn(e.target.value); if (formError) setFormError(null); }}
              />
            </label>
          </div>
          {formError ? <p className="la-warning" role="alert">{formError}</p> : null}
          <div className="lp-note-form__actions">
            <button type="submit" className="adm-btn-primary" disabled={busy}>
              {busy ? 'Đang lưu…' : 'Lưu ghi chú'}
            </button>
          </div>
        </form>
      </section>

      <section className="lp-block" aria-labelledby="lp-care-list">
        <h2 id="lp-care-list">Lịch sử ghi chú chăm sóc</h2>
        {activeReload ? (
          <div className="la-warning" role="alert">
            {activeReload}{' '}
            <button type="button" className="adm-btn-secondary" disabled={busy} onClick={() => void reloadAll()}>
              Tải lại ghi chú
            </button>
          </div>
        ) : null}
        {actionError ? <p className="la-warning" role="alert">{actionError}</p> : null}
        {loadError ? (
          <div className="la-warning" role="alert">
            {loadError}{' '}
            <button type="button" className="adm-btn-secondary" disabled={busy} onClick={() => void loadNotes()}>
              Tải lại
            </button>
          </div>
        ) : items === null ? (
          <p className="la-empty" role="status">Đang tải ghi chú…</p>
        ) : !items.length ? (
          <p className="la-empty">Chưa có ghi chú chăm sóc nào.</p>
        ) : (
          <ul className="lp-notes-list">
            {items.map((note, idx) => {
              const key = note.id ?? `initial-${idx}`;
              const statusText = careNoteStatusText(note);
              const isEditingThis = Boolean(activeEditing && note.id && activeEditing.id === note.id);
              const canMutateContent = canEditOrDeleteNote(note);
              const canMarkDone = canToggleDoneNote(note);
              return (
                <li key={key} className={`lp-note-card${note.done_at ? ' is-done' : ''}`}>
                  <div className="lp-note-card__head">
                    <span>
                      {note.is_initial ? <span className="la-chip">Ghi chú ban đầu</span> : null}
                      {careNoteMetaLine(note)}
                    </span>
                    {statusText ? <span>{statusText}</span> : null}
                  </div>
                  {isEditingThis && activeEditing ? (
                    <form className="lp-note-form" onSubmit={(e) => void handleSaveEdit(e, note)} noValidate>
                      <label className="acd-field">
                        <span>Sửa nội dung ghi chú</span>
                        <textarea
                          rows={3}
                          maxLength={CARE_NOTE_BODY_MAX}
                          value={activeEditing.body}
                          disabled={busy}
                          onChange={(e) => { setEditing({ ...activeEditing, body: e.target.value }); if (editError) setEditError(null); }}
                        />
                      </label>
                      <div className="lp-note-form__row">
                        <label className="acd-field">
                          <span>Việc tiếp theo (tuỳ chọn)</span>
                          <input
                            type="text"
                            maxLength={CARE_NOTE_NEXT_ACTION_MAX}
                            value={activeEditing.nextAction}
                            disabled={busy}
                            onChange={(e) => { setEditing({ ...activeEditing, nextAction: e.target.value }); if (editError) setEditError(null); }}
                          />
                        </label>
                        <label className="acd-field">
                          <span>Ngày hẹn (tuỳ chọn)</span>
                          <input
                            type="date"
                            value={activeEditing.dueOn}
                            disabled={busy}
                            onChange={(e) => { setEditing({ ...activeEditing, dueOn: e.target.value }); if (editError) setEditError(null); }}
                          />
                        </label>
                      </div>
                      {editError ? <p className="la-warning" role="alert">{editError}</p> : null}
                      <div className="lp-note-form__actions">
                        <button type="submit" className="adm-btn-primary" disabled={busy}>Lưu thay đổi</button>
                        <button type="button" className="adm-btn-secondary" disabled={busy} onClick={() => { setEditing(null); setEditError(null); }}>Huỷ</button>
                      </div>
                    </form>
                  ) : (
                    <>
                      <p className="lp-note-card__body">{note.body}</p>
                      {note.next_action ? (
                        <p className="lp-note-card__next"><strong>Việc tiếp theo:</strong> {note.next_action}</p>
                      ) : null}
                      {canMarkDone || canMutateContent ? (
                        <div className="lp-note-card__actions">
                          {canMarkDone ? (
                            <button type="button" className="adm-btn-secondary" disabled={busy} onClick={() => void handleToggleDone(note)}>
                              {note.done_at ? 'Mở lại' : 'Đánh dấu xong'}
                            </button>
                          ) : null}
                          {canMutateContent ? (
                            <>
                              <button
                                type="button"
                                className="adm-btn-secondary"
                                disabled={busy}
                                onClick={() => {
                                  if (!note.id) return;
                                  setEditError(null);
                                  setEditing({
                                    ctx,
                                    id: note.id,
                                    body: note.body,
                                    nextAction: note.next_action ?? '',
                                    dueOn: note.due_on ?? '',
                                  });
                                }}
                              >
                                Sửa
                              </button>
                              <button
                                type="button"
                                className="adm-btn-secondary"
                                disabled={busy}
                                onClick={() => { setDeleteError(null); setDeleting({ ctx, note }); }}
                              >
                                Xoá
                              </button>
                            </>
                          ) : null}
                        </div>
                      ) : null}
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <Dialog
        open={activeDelete !== null}
        title="Xoá ghi chú chăm sóc?"
        description="Ghi chú bị xoá sẽ không còn hiện trong danh sách và việc đã hẹn."
        onClose={() => { if (!busy) { setDeleting(null); setDeleteError(null); } }}
        busy={busy}
        actions={(
          <>
            <button type="button" className="adm-btn-secondary" disabled={busy} onClick={() => { setDeleting(null); setDeleteError(null); }}>Huỷ</button>
            <button type="button" className="adm-btn-primary" disabled={busy} onClick={() => void confirmDelete()}>Xoá ghi chú</button>
          </>
        )}
      >
        {activeDelete ? <p className="lp-note-card__body">{activeDelete.body}</p> : null}
        {deleteError ? <p className="la-warning" role="alert">{deleteError}</p> : null}
      </Dialog>
    </div>
  );
}
