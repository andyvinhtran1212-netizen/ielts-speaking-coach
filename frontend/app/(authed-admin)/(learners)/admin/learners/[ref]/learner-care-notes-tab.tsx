'use client';

// Ghi chú chăm sóc tab (ADMINIA-0074 FR-032; mục 425; mig 442).
// Admin-only notes with optional next step and VN due day.
// PII rule: never log or report note bodies or form values.
import { useCallback, useEffect, useRef, useState } from 'react';

import {
  addCareNote,
  deleteCareNote,
  getCareNotes,
  patchCareNote,
} from '@/lib/admin-learners-api';
import {
  CARE_NOTE_ACTION_MAX,
  CARE_NOTE_BODY_MAX,
  classifyCareNoteError,
  normalizeCareNotes,
} from '@/lib/admin-learner-profile-model.mjs';

type CareNoteItem = ReturnType<typeof normalizeCareNotes>['items'][number];

export function LearnerCareNotesTab({
  learnerRef,
  focusSignal = 0,
  onChanged,
}: {
  learnerRef: string;
  focusSignal?: number;
  onChanged?: () => Promise<void> | void;
}) {
  const [items, setItems] = useState<CareNoteItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: 'error' | 'status'; text: string } | null>(null);

  const [body, setBody] = useState('');
  const [nextAction, setNextAction] = useState('');
  const [dueOn, setDueOn] = useState('');
  const [createErrors, setCreateErrors] = useState<Record<string, string>>({});

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editBody, setEditBody] = useState('');
  const [editAction, setEditAction] = useState('');
  const [editDueOn, setEditDueOn] = useState('');
  const [editBaseline, setEditBaseline] = useState<{ body: string; next_action: string | null; due_on: string | null } | null>(null);
  const [editErrors, setEditErrors] = useState<Record<string, string>>({});

  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saveLocked, setSaveLocked] = useState(false);

  const bodyRef = useRef<HTMLTextAreaElement | null>(null);
  const seqRef = useRef(0);
  const refNow = useRef(learnerRef);
  refNow.current = learnerRef;

  const loadNotes = useCallback(async (controller?: AbortController) => {
    const seq = ++seqRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const raw = await getCareNotes(learnerRef, controller?.signal);
      if (seq !== seqRef.current || learnerRef !== refNow.current) return;
      const normalized = normalizeCareNotes(raw);
      setItems(normalized.items);
      setLoadError(null);
    } catch (caught) {
      if (controller?.signal.aborted || seq !== seqRef.current || learnerRef !== refNow.current) return;
      const classified = classifyCareNoteError(caught, 'read');
      setLoadError(classified.text);
      setItems([]);
    } finally {
      if (seq === seqRef.current && learnerRef === refNow.current) {
        setLoading(false);
      }
    }
  }, [learnerRef]);

  useEffect(() => {
    const controller = new AbortController();
    setItems([]);
    setNotice(null);
    setEditingId(null);
    setConfirmDeleteId(null);
    setSaveLocked(false);
    setCreateErrors({});
    setEditErrors({});
    void loadNotes(controller);
    return () => {
      controller.abort();
    };
  }, [learnerRef, loadNotes]);

  useEffect(() => {
    if (focusSignal > 0) {
      bodyRef.current?.focus();
    }
  }, [focusSignal]);

  const handleCreate = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || saveLocked) return;
    const trimmed = body.trim();
    if (!trimmed) {
      setCreateErrors({ body: 'Nhập nội dung ghi chú trước khi lưu.' });
      return;
    }
    setBusy(true);
    setNotice(null);
    setCreateErrors({});
    try {
      await addCareNote(learnerRef, {
        body: trimmed,
        next_action: nextAction.trim() || null,
        due_on: dueOn || null,
      });
      setBody('');
      setNextAction('');
      setDueOn('');
      await loadNotes();
      await onChanged?.();
    } catch (caught) {
      const classified = classifyCareNoteError(caught, 'create');
      if (classified.kind === 'validation') {
        setCreateErrors(classified.fieldErrors);
        if (classified.text) setNotice({ kind: 'error', text: classified.text });
      } else if (classified.kind === 'saved_unreadable') {
        setSaveLocked(true);
        setBody('');
        setNextAction('');
        setDueOn('');
        setNotice({ kind: 'error', text: classified.text });
        await loadNotes();
        await onChanged?.();
      } else if (classified.kind === 'uncertain') {
        setNotice({ kind: 'error', text: classified.text });
        await loadNotes();
        await onChanged?.();
      } else {
        setNotice({ kind: 'error', text: classified.text });
        if (classified.kind === 'reload') {
          await loadNotes();
          await onChanged?.();
        }
      }
    } finally {
      setBusy(false);
    }
  };

  const startEdit = (note: CareNoteItem) => {
    if (!note.id) return;
    setEditingId(note.id);
    setConfirmDeleteId(null);
    setEditBody(note.body);
    setEditAction(note.nextAction || '');
    setEditDueOn(note.dueOn || '');
    setEditBaseline({
      body: note.body.trim(),
      next_action: (note.nextAction || '').trim() || null,
      due_on: note.dueOn || null,
    });
    setEditErrors({});
    setNotice(null);
  };

  const handleSaveEdit = async (event: React.FormEvent, noteId: string) => {
    event.preventDefault();
    if (busy || saveLocked) return;
    const trimmed = editBody.trim();
    if (!trimmed) {
      setEditErrors({ body: 'Nội dung ghi chú không được để trống.' });
      return;
    }
    const normalized = {
      body: trimmed,
      next_action: editAction.trim() || null,
      due_on: editDueOn || null,
    };
    const patch: Record<string, string | null> = {};
    if (!editBaseline || normalized.body !== editBaseline.body) patch.body = normalized.body;
    if (!editBaseline || normalized.next_action !== editBaseline.next_action) patch.next_action = normalized.next_action;
    if (!editBaseline || normalized.due_on !== editBaseline.due_on) patch.due_on = normalized.due_on;
    if (Object.keys(patch).length === 0) {
      setEditingId(null);
      setEditBaseline(null);
      setEditErrors({});
      return;
    }
    setBusy(true);
    setNotice(null);
    setEditErrors({});
    try {
      await patchCareNote(noteId, patch);
      setEditingId(null);
      setEditBaseline(null);
      await loadNotes();
      await onChanged?.();
    } catch (caught) {
      const classified = classifyCareNoteError(caught, 'patch');
      if (classified.kind === 'validation') {
        setEditErrors(classified.fieldErrors);
        if (classified.text) setNotice({ kind: 'error', text: classified.text });
      } else if (classified.kind === 'saved_unreadable') {
        setSaveLocked(true);
        setEditingId(null);
        setNotice({ kind: 'error', text: classified.text });
        await loadNotes();
        await onChanged?.();
      } else if (classified.kind === 'uncertain') {
        setNotice({ kind: 'error', text: classified.text });
        await loadNotes();
        await onChanged?.();
      } else {
        setNotice({ kind: 'error', text: classified.text });
        if (classified.kind === 'reload') {
          setEditingId(null);
          await loadNotes();
          await onChanged?.();
        }
      }
    } finally {
      setBusy(false);
    }
  };

  const handleToggleDone = async (noteId: string, done: boolean) => {
    if (busy || saveLocked) return;
    setBusy(true);
    setNotice(null);
    try {
      await patchCareNote(noteId, { done });
      await loadNotes();
      await onChanged?.();
    } catch (caught) {
      const classified = classifyCareNoteError(caught, 'patch');
      setNotice({ kind: 'error', text: classified.text });
      if (classified.kind === 'saved_unreadable') {
        setSaveLocked(true);
        await loadNotes();
        await onChanged?.();
      } else if (classified.kind === 'uncertain' || classified.kind === 'reload') {
        await loadNotes();
        await onChanged?.();
      }
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmDelete = async (noteId: string) => {
    if (busy || saveLocked) return;
    setBusy(true);
    setNotice(null);
    try {
      await deleteCareNote(noteId);
      setConfirmDeleteId(null);
      if (editingId === noteId) setEditingId(null);
      await loadNotes();
      await onChanged?.();
    } catch (caught) {
      const classified = classifyCareNoteError(caught, 'delete');
      setNotice({ kind: 'error', text: classified.text });
      if (classified.kind === 'saved_unreadable') {
        setSaveLocked(true);
        setConfirmDeleteId(null);
        await loadNotes();
        await onChanged?.();
      } else if (classified.kind === 'uncertain') {
        await loadNotes();
        await onChanged?.();
      } else if (classified.kind === 'reload') {
        setConfirmDeleteId(null);
        await loadNotes();
        await onChanged?.();
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="lp-care" aria-label="Ghi chú chăm sóc">
      <section className="lp-block" aria-label="Thêm ghi chú">
        <h2>Thêm ghi chú</h2>
        <form className="lp-care__form" onSubmit={(e) => void handleCreate(e)} noValidate>
          <label className="lp-care__field">
            <span>Nội dung ghi chú</span>
            <textarea
              ref={bodyRef}
              rows={3}
              maxLength={CARE_NOTE_BODY_MAX}
              required
              disabled={busy || saveLocked}
              aria-invalid={Boolean(createErrors.body)}
              aria-describedby={createErrors.body ? 'cn-create-body-err' : undefined}
              value={body}
              onChange={(e) => setBody(e.target.value)}
            />
            {createErrors.body ? (
              <p id="cn-create-body-err" className="lp-care__field-error" role="alert">
                {createErrors.body}
              </p>
            ) : null}
          </label>
          <div className="lp-care__row">
            <label className="lp-care__field">
              <span>Việc tiếp theo (tuỳ chọn)</span>
              <input
                type="text"
                maxLength={CARE_NOTE_ACTION_MAX}
                disabled={busy || saveLocked}
                aria-invalid={Boolean(createErrors.next_action)}
                aria-describedby={createErrors.next_action ? 'cn-create-action-err' : undefined}
                value={nextAction}
                onChange={(e) => setNextAction(e.target.value)}
              />
              {createErrors.next_action ? (
                <p id="cn-create-action-err" className="lp-care__field-error" role="alert">
                  {createErrors.next_action}
                </p>
              ) : null}
            </label>
            <label className="lp-care__field">
              <span>Ngày hẹn (tuỳ chọn)</span>
              <input
                type="date"
                disabled={busy || saveLocked}
                aria-invalid={Boolean(createErrors.due_on)}
                aria-describedby={createErrors.due_on ? 'cn-create-due-err' : undefined}
                value={dueOn}
                onChange={(e) => setDueOn(e.target.value)}
              />
              {createErrors.due_on ? (
                <p id="cn-create-due-err" className="lp-care__field-error" role="alert">
                  {createErrors.due_on}
                </p>
              ) : null}
            </label>
          </div>
          <div className="lp-care__actions">
            <button
              type="submit"
              className="adm-btn-secondary"
              disabled={busy || saveLocked}
            >
              {busy ? 'Đang lưu…' : 'Lưu'}
            </button>
          </div>
        </form>
      </section>

      {notice ? (
        <p className={notice.kind === 'error' ? 'la-warning' : 'la-note'} role="alert">
          {notice.text}
        </p>
      ) : null}

      <section className="lp-block" aria-label="Danh sách ghi chú chăm sóc">
        <h2>Lịch sử ghi chú</h2>
        {loadError ? (
          <p className="la-warning" role="alert">
            {loadError}{' '}
            <button
              type="button"
              className="adm-btn-secondary"
              disabled={busy}
              onClick={() => void loadNotes()}
            >
              Tải lại
            </button>
          </p>
        ) : loading ? (
          <p className="la-empty" role="status">Đang tải…</p>
        ) : items.length === 0 ? (
          <p className="la-empty">Chưa có ghi chú chăm sóc nào.</p>
        ) : (
          <ul className="lp-care__list">
            {items.map((note) => {
              const isEditing = Boolean(note.id && editingId === note.id);
              const isDeleting = Boolean(note.id && confirmDeleteId === note.id);
              return (
                <li key={note.key} className="lp-care__item">
                  <div className="lp-care__meta">
                    <strong>{note.authorName}</strong>
                    <span>· {note.createdLabel}</span>
                    {note.isInitial ? <span className="la-chip">Ghi chú ban đầu</span> : null}
                    {note.isDue ? <span className="lp-care__due">Đến hạn</span> : null}
                  </div>

                  {isEditing && note.id ? (
                    <form
                      className="lp-care__form"
                      onSubmit={(e) => void handleSaveEdit(e, note.id!)}
                      noValidate
                    >
                      <label className="lp-care__field">
                        <span>Nội dung ghi chú</span>
                        <textarea
                          rows={3}
                          maxLength={CARE_NOTE_BODY_MAX}
                          required
                          disabled={busy || saveLocked}
                          aria-invalid={Boolean(editErrors.body)}
                          value={editBody}
                          onChange={(e) => setEditBody(e.target.value)}
                        />
                        {editErrors.body ? (
                          <p className="lp-care__field-error" role="alert">{editErrors.body}</p>
                        ) : null}
                      </label>
                      <div className="lp-care__row">
                        <label className="lp-care__field">
                          <span>Việc tiếp theo (tuỳ chọn)</span>
                          <input
                            type="text"
                            maxLength={CARE_NOTE_ACTION_MAX}
                            disabled={busy || saveLocked}
                            aria-invalid={Boolean(editErrors.next_action)}
                            value={editAction}
                            onChange={(e) => setEditAction(e.target.value)}
                          />
                          {editErrors.next_action ? (
                            <p className="lp-care__field-error" role="alert">{editErrors.next_action}</p>
                          ) : null}
                        </label>
                        <label className="lp-care__field">
                          <span>Ngày hẹn (tuỳ chọn)</span>
                          <input
                            type="date"
                            disabled={busy || saveLocked}
                            aria-invalid={Boolean(editErrors.due_on)}
                            value={editDueOn}
                            onChange={(e) => setEditDueOn(e.target.value)}
                          />
                          {editErrors.due_on ? (
                            <p className="lp-care__field-error" role="alert">{editErrors.due_on}</p>
                          ) : null}
                        </label>
                      </div>
                      <div className="lp-care__actions">
                        <button type="submit" className="adm-btn-secondary" disabled={busy || saveLocked}>
                          Lưu thay đổi
                        </button>
                        <button
                          type="button"
                          className="adm-btn-secondary"
                          disabled={busy}
                          onClick={() => {
                            setEditingId(null);
                            setEditErrors({});
                          }}
                        >
                          Huỷ
                        </button>
                      </div>
                    </form>
                  ) : (
                    <>
                      <p className="lp-care__body">{note.body}</p>
                      {note.nextAction || note.dueLabel ? (
                        <p className="lp-care__next">
                          {note.nextAction ? <span>Việc tiếp theo: {note.nextAction}</span> : null}
                          {note.dueLabel ? <span>{note.nextAction ? `· hẹn ${note.dueLabel}` : `Hẹn ${note.dueLabel}`}</span> : null}
                        </p>
                      ) : null}
                      {note.doneAt ? (
                        <p className="lp-care__next">Đã xong lúc {note.doneLabel}</p>
                      ) : null}
                      {!note.isInitial && note.id ? (
                        <div className="lp-care__actions">
                          {note.doneAt ? (
                            <button
                              type="button"
                              className="adm-btn-secondary"
                              disabled={busy || saveLocked}
                              onClick={() => void handleToggleDone(note.id!, false)}
                            >
                              Mở lại
                            </button>
                          ) : note.nextAction || note.dueOn ? (
                            <button
                              type="button"
                              className="adm-btn-secondary"
                              disabled={busy || saveLocked}
                              onClick={() => void handleToggleDone(note.id!, true)}
                            >
                              Đánh dấu xong
                            </button>
                          ) : null}
                          {note.editable ? (
                            <>
                              <button
                                type="button"
                                className="adm-btn-secondary"
                                disabled={busy || saveLocked}
                                onClick={() => startEdit(note)}
                              >
                                Sửa
                              </button>
                              <button
                                type="button"
                                className="adm-btn-secondary"
                                disabled={busy || saveLocked}
                                onClick={() => {
                                  setConfirmDeleteId(note.id);
                                  setEditingId(null);
                                }}
                              >
                                Xoá
                              </button>
                            </>
                          ) : null}
                        </div>
                      ) : null}
                      {isDeleting && note.id ? (
                        <div className="lp-confirm" role="alertdialog" aria-label="Xác nhận xoá ghi chú">
                          <p>Xoá ghi chú này?</p>
                          <button
                            type="button"
                            className="adm-btn-secondary"
                            disabled={busy || saveLocked}
                            onClick={() => void handleConfirmDelete(note.id!)}
                          >
                            Xác nhận xoá
                          </button>
                          <button
                            type="button"
                            className="adm-btn-secondary"
                            disabled={busy}
                            onClick={() => setConfirmDeleteId(null)}
                          >
                            Huỷ
                          </button>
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
    </div>
  );
}
