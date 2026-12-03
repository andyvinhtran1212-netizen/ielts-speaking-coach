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
type ReloadPrompt = { ctx: string; text: string; lockCreate: boolean; lockNotes: boolean };
type CareNoteChangedOpts = { reloadNotes?: boolean };
type UnverifiedCreate = { ctx: string; confirmedNoteId: string | null };

function isIndeterminateWriteError(caught: unknown): boolean {
  const err = (caught ?? {}) as { status?: unknown; code?: unknown };
  const code = typeof err.code === 'string' ? err.code : '';
  if (code === 'care_note_saved_unreadable') return true;
  if (code === 'care_notes_unavailable') return false;
  const status = typeof err.status === 'number' ? err.status : null;
  return status === null || status >= 500;
}

export function careNotesContext(learnerRef: string, detail: LearnerDetailWire): string {
  return JSON.stringify([learnerRef, detail.canonical_ref ?? detail.ref ?? '', detail.account?.user_id ?? '', detail.student_id ?? '']);
}

export function LearnerCareNotesTab({
  learnerRef,
  detail,
  focusComposeTick = 0,
  reloadKey = 0,
  onChanged,
}: {
  learnerRef: string;
  detail: LearnerDetailWire;
  focusComposeTick?: number;
  reloadKey?: number;
  onChanged: (banner: Banner | null, opts?: CareNoteChangedOpts) => Promise<void> | void;
}) {
  const ctx = careNotesContext(learnerRef, detail);
  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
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
  const [unverifiedCreate, setUnverifiedCreate] = useState<UnverifiedCreate | null>(null);

  const [editing, setEditing] = useState<Editing | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<{ ctx: string; note: CareNoteWire } | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [reloadPrompt, setReloadPrompt] = useState<ReloadPrompt | null>(null);
  const [reloading, setReloading] = useState(false);
  const [busy, setBusy] = useState(false);

  // Reset form and local edit/confirm state when switching learners.
  useEffect(() => {
    setUnverifiedCreate(null);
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
    setReloading(false);
    setBusy(false);
  }, [ctx]);

  useEffect(() => {
    if (focusComposeTick > 0) composeRef.current?.focus();
  }, [focusComposeTick]);

  const loadNotes = useCallback(async (signal?: AbortSignal): Promise<{ ok: true; items: CareNoteWire[] } | { ok: false }> => {
    const capturedCtx = ctxRef.current;
    const seq = ++loadSeq.current;
    setNotesFor((prev) => (prev && prev.ctx === capturedCtx ? { ...prev, error: null } : null));
    try {
      const out = await getCareNotes(learnerRef, signal);
      if (signal?.aborted || !mounted.current || ctxRef.current !== capturedCtx || seq !== loadSeq.current) return { ok: false };
      const nextItems = Array.isArray(out?.items) ? out.items : [];
      setNotesFor({ ctx: capturedCtx, items: nextItems, error: null });
      return { ok: true, items: nextItems };
    } catch (caught) {
      if (signal?.aborted || !mounted.current || ctxRef.current !== capturedCtx || seq !== loadSeq.current) return { ok: false };
      const info = careNoteErrorInfo(caught, 'tải');
      setNotesFor((prev) => ({
        ctx: capturedCtx,
        items: prev && prev.ctx === capturedCtx ? prev.items : null,
        error: info.text,
      }));
      return { ok: false };
    }
  }, [learnerRef]);

  useEffect(() => {
    const ac = new AbortController();
    void loadNotes(ac.signal);
    return () => { ac.abort(); };
  }, [ctx, loadNotes]);

  useEffect(() => {
    if (reloadKey === 0) return;
    const ac = new AbortController();
    void loadNotes(ac.signal);
    return () => { ac.abort(); };
  }, [reloadKey, loadNotes]);

  const reloadAll = async () => {
    if (busy || reloading) return;
    const capturedCtx = ctxRef.current;
    const hadPrompt = Boolean(reloadPrompt && reloadPrompt.ctx === capturedCtx);
    setReloading(true);
    setActionError(null);
    setEditError(null);
    setDeleteError(null);
    try {
      const result = await loadNotes();
      if (!result.ok || !mounted.current || ctxRef.current !== capturedCtx) return;
      const pending = unverifiedCreate && unverifiedCreate.ctx === capturedCtx ? unverifiedCreate : null;
      let verifiedCreated = false;
      if (pending?.confirmedNoteId && result.items.some((note) => note.id === pending.confirmedNoteId)) {
        verifiedCreated = true;
        setUnverifiedCreate(null);
        setBody('');
        setNextAction('');
        setDueOn('');
      }
      setReloadPrompt(null);
      setFormError(null);
      if (hadPrompt) {
        await onChangedRef.current(
          verifiedCreated ? { kind: 'success', text: 'Ghi chú vừa rồi đã được lưu và đã hiển thị trong danh sách.' } : null,
        );
      }
    } finally {
      if (mounted.current && ctxRef.current === capturedCtx) setReloading(false);
    }
  };

  const activePrompt = reloadPrompt && reloadPrompt.ctx === ctx ? reloadPrompt : null;
  const activeReload = activePrompt ? activePrompt.text : null;
  const activeUnverified = unverifiedCreate && unverifiedCreate.ctx === ctx ? unverifiedCreate : null;
  const createLocked = Boolean(activePrompt?.lockCreate || activeUnverified);
  const notesLocked = Boolean(activePrompt?.lockNotes);

  const handleCreate = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || createLocked) return;
    const checked = validateCareNoteInput({ body, nextAction, dueOn });
    if (!checked.ok) {
      setFormError(checked.error);
      return;
    }
    const capturedCtx = ctxRef.current;
    setBusy(true);
    setFormError(null);
    setActionError(null);
    try {
      await createCareNote(learnerRef, checked.payload);
      if (ctxRef.current !== capturedCtx) return;
      setUnverifiedCreate(null);
      if (!mounted.current) {
        await onChangedRef.current(null, { reloadNotes: true });
        return;
      }
      setBody('');
      setNextAction('');
      setDueOn('');
      await loadNotes();
      if (ctxRef.current !== capturedCtx) return;
      await onChangedRef.current(
        mounted.current ? { kind: 'success', text: 'Đã lưu ghi chú chăm sóc.' } : null,
        mounted.current ? undefined : { reloadNotes: true },
      );
    } catch (caught) {
      if (ctxRef.current !== capturedCtx) return;
      const indeterminate = isIndeterminateWriteError(caught);
      const info = careNoteErrorInfo(caught, 'lưu');
      if (!mounted.current) {
        if (info.reloadRecommended || indeterminate) await onChangedRef.current(null, { reloadNotes: true });
        return;
      }
      setFormError(info.text);
      if (info.reloadRecommended || indeterminate) {
        const noteId = typeof (caught as { noteId?: unknown })?.noteId === 'string'
          ? (caught as { noteId: string }).noteId
          : '';
        setUnverifiedCreate({ ctx: capturedCtx, confirmedNoteId: noteId || null });
        setReloadPrompt({
          ctx: capturedCtx,
          text: info.reloadRecommended ? info.text : `${info.text} Hãy tải lại ghi chú để kiểm tra trước khi gửi lại.`,
          lockCreate: true,
          lockNotes: true,
        });
      }
    } finally {
      if (mounted.current && ctxRef.current === capturedCtx) setBusy(false);
    }
  };

  const handleToggleDone = async (note: CareNoteWire) => {
    if (busy || notesLocked || !canToggleDoneNote(note) || !note.id) return;
    const capturedCtx = ctxRef.current;
    const markDone = !note.done_at;
    setBusy(true);
    setActionError(null);
    try {
      await updateCareNote(note.id, { done: markDone });
      if (ctxRef.current !== capturedCtx) return;
      if (!mounted.current) {
        await onChangedRef.current(null, { reloadNotes: true });
        return;
      }
      await loadNotes();
      if (ctxRef.current !== capturedCtx) return;
      await onChangedRef.current(
        mounted.current ? { kind: 'success', text: markDone ? 'Đã đánh dấu xong.' : 'Đã mở lại ghi chú.' } : null,
        mounted.current ? undefined : { reloadNotes: true },
      );
    } catch (caught) {
      if (ctxRef.current !== capturedCtx) return;
      const indeterminate = isIndeterminateWriteError(caught);
      const info = careNoteErrorInfo(caught, 'cập nhật');
      if (!mounted.current) {
        if (info.reloadRecommended || indeterminate) await onChangedRef.current(null, { reloadNotes: true });
        return;
      }
      if (info.reloadRecommended || indeterminate) {
        setReloadPrompt({ ctx: capturedCtx, text: info.text, lockCreate: indeterminate, lockNotes: true });
      } else {
        setActionError(info.text);
      }
    } finally {
      if (mounted.current && ctxRef.current === capturedCtx) setBusy(false);
    }
  };

  const handleSaveEdit = async (event: FormEvent<HTMLFormElement>, original: CareNoteWire) => {
    event.preventDefault();
    if (busy || notesLocked || !editing || editing.ctx !== ctx || !original.id) return;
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
    try {
      await updateCareNote(original.id, checked.payload);
      if (ctxRef.current !== capturedCtx) return;
      if (!mounted.current) {
        await onChangedRef.current(null, { reloadNotes: true });
        return;
      }
      setEditing(null);
      await loadNotes();
      if (ctxRef.current !== capturedCtx) return;
      await onChangedRef.current(
        mounted.current ? { kind: 'success', text: 'Đã cập nhật ghi chú chăm sóc.' } : null,
        mounted.current ? undefined : { reloadNotes: true },
      );
    } catch (caught) {
      if (ctxRef.current !== capturedCtx) return;
      const indeterminate = isIndeterminateWriteError(caught);
      const info = careNoteErrorInfo(caught, 'sửa');
      if (!mounted.current) {
        if (info.reloadRecommended || indeterminate) await onChangedRef.current(null, { reloadNotes: true });
        return;
      }
      if (info.reloadRecommended || indeterminate) {
        // On 503 care_note_saved_unreadable or 409 note_locked / 404, close blind
        // edit submission and surface the reload prompt so changes are not re-sent.
        setEditing(null);
        setReloadPrompt({ ctx: capturedCtx, text: info.text, lockCreate: indeterminate, lockNotes: true });
      } else {
        setEditError(info.text);
      }
    } finally {
      if (mounted.current && ctxRef.current === capturedCtx) setBusy(false);
    }
  };

  const confirmDelete = async () => {
    if (busy || notesLocked || !deleting || deleting.ctx !== ctx || !deleting.note.id) return;
    const capturedCtx = ctxRef.current;
    const noteId = deleting.note.id;
    setBusy(true);
    setDeleteError(null);
    setActionError(null);
    try {
      await deleteCareNote(noteId);
      if (ctxRef.current !== capturedCtx) return;
      if (!mounted.current) {
        await onChangedRef.current(null, { reloadNotes: true });
        return;
      }
      setDeleting(null);
      await loadNotes();
      if (ctxRef.current !== capturedCtx) return;
      await onChangedRef.current(
        mounted.current ? { kind: 'success', text: 'Đã xoá ghi chú chăm sóc.' } : null,
        mounted.current ? undefined : { reloadNotes: true },
      );
    } catch (caught) {
      if (ctxRef.current !== capturedCtx) return;
      const indeterminate = isIndeterminateWriteError(caught);
      const info = careNoteErrorInfo(caught, 'xoá');
      if (!mounted.current) {
        if (info.reloadRecommended || indeterminate) await onChangedRef.current(null, { reloadNotes: true });
        return;
      }
      if (indeterminate) {
        setDeleting(null);
        setReloadPrompt({ ctx: capturedCtx, text: info.text, lockCreate: true, lockNotes: true });
      } else {
        setDeleteError(info.text);
        if (info.reloadRecommended) {
          setReloadPrompt({ ctx: capturedCtx, text: info.text, lockCreate: false, lockNotes: false });
        }
      }
    } finally {
      if (mounted.current && ctxRef.current === capturedCtx) setBusy(false);
    }
  };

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
              disabled={busy || createLocked}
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
                disabled={busy || createLocked}
                placeholder="Ví dụ: Gọi nhắc lịch thi thử"
                onChange={(e) => { setNextAction(e.target.value); if (formError) setFormError(null); }}
              />
            </label>
            <label className="acd-field">
              <span>Ngày hẹn (tuỳ chọn)</span>
              <input
                type="date"
                value={dueOn}
                disabled={busy || createLocked}
                onChange={(e) => { setDueOn(e.target.value); if (formError) setFormError(null); }}
              />
            </label>
          </div>
          {formError ? <p className="la-warning" role="alert">{formError}</p> : null}
          {activeUnverified && !activePrompt ? (
            <div className="la-warning" role="alert">
              <span>
                Chưa xác minh được lần gửi vừa rồi đã lưu trên máy chủ hay chưa. Kiểm tra danh sách bên dưới rồi chọn mở khoá để gửi lại hoặc xoá bản nháp này.
              </span>{' '}
              <button
                type="button"
                className="adm-btn-secondary"
                disabled={busy}
                onClick={() => setUnverifiedCreate(null)}
              >
                Cho phép gửi lại
              </button>{' '}
              <button
                type="button"
                className="adm-btn-secondary"
                disabled={busy}
                onClick={() => {
                  setUnverifiedCreate(null);
                  setBody('');
                  setNextAction('');
                  setDueOn('');
                  setFormError(null);
                }}
              >
                Xoá bản nháp
              </button>
            </div>
          ) : null}
          <div className="lp-note-form__actions">
            <button type="submit" className="adm-btn-primary" disabled={busy || createLocked}>
              {busy ? 'Đang lưu…' : 'Lưu ghi chú'}
            </button>
          </div>
        </form>
      </section>

      <section className="lp-block" aria-labelledby="lp-care-list">
        <h2 id="lp-care-list">Lịch sử ghi chú chăm sóc</h2>
        {activeReload ? (
          <div className="la-warning" role="alert">
            {activeReload}
            {loadError ? ` (${loadError})` : null}{' '}
            <button type="button" className="adm-btn-secondary" disabled={busy || reloading} onClick={() => void reloadAll()}>
              {reloading ? 'Đang tải lại…' : 'Tải lại ghi chú'}
            </button>
          </div>
        ) : null}
        {actionError ? <p className="la-warning" role="alert">{actionError}</p> : null}
        {!activeReload && loadError ? (
          <div className="la-warning" role="alert">
            {loadError}{' '}
            <button type="button" className="adm-btn-secondary" disabled={busy || reloading} onClick={() => void reloadAll()}>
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
                        <button type="submit" className="adm-btn-primary" disabled={busy || notesLocked}>Lưu thay đổi</button>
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
                            <button type="button" className="adm-btn-secondary" disabled={busy || notesLocked} onClick={() => void handleToggleDone(note)}>
                              {note.done_at ? 'Mở lại' : 'Đánh dấu xong'}
                            </button>
                          ) : null}
                          {canMutateContent ? (
                            <>
                              <button
                                type="button"
                                className="adm-btn-secondary"
                                disabled={busy || notesLocked}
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
                                disabled={busy || notesLocked}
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
            <button type="button" className="adm-btn-primary" disabled={busy || notesLocked} onClick={() => void confirmDelete()}>Xoá ghi chú</button>
          </>
        )}
      >
        {activeDelete ? <p className="lp-note-card__body">{activeDelete.body}</p> : null}
        {deleteError ? <p className="la-warning" role="alert">{deleteError}</p> : null}
      </Dialog>
    </div>
  );
}
