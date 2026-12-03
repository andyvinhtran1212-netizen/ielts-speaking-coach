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
export type EditingCareNote = {
  ctx: string;
  id: string;
  body: string;
  nextAction: string;
  dueOn: string;
  origBody: string;
  origNextAction: string;
  origDueOn: string;
};
type CareNoteChangedOpts = { reloadNotes?: boolean };
export type CareNotesReloadPrompt = { ctx: string; text: string; lockCreate: boolean; lockNotes: boolean };
export type CareNotesPersistedState = {
  ctx: string;
  body: string;
  nextAction: string;
  dueOn: string;
  formError: string | null;
  actionError: string | null;
  unverifiedCreate: boolean;
  acknowledgedCreateId: string | null;
  reloadPrompt: CareNotesReloadPrompt | null;
  busy: boolean;
  editing: EditingCareNote | null;
  editError: string | null;
};

export function emptyCareNotesPersistedState(ctx: string): CareNotesPersistedState {
  return {
    ctx,
    body: '',
    nextAction: '',
    dueOn: '',
    formError: null,
    actionError: null,
    unverifiedCreate: false,
    acknowledgedCreateId: null,
    reloadPrompt: null,
    busy: false,
    editing: null,
    editError: null,
  };
}

function isValidCareNoteRow(item: unknown): item is CareNoteWire {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const row = item as Record<string, unknown>;
  const validId = row.id === null
    ? row.is_initial === true
    : typeof row.id === 'string' && row.id.trim().length > 0;
  if (!validId || typeof row.body !== 'string') return false;
  if (typeof row.is_initial !== 'boolean') return false;
  if (typeof row.editable !== 'boolean') return false;
  for (const key of ['author_name', 'created_at', 'done_at', 'next_action', 'due_on'] as const) {
    if (row[key] !== undefined && row[key] !== null && typeof row[key] !== 'string') return false;
  }
  return true;
}

function isIndeterminateWriteError(caught: unknown): boolean {
  const err = (caught ?? {}) as { status?: unknown; code?: unknown };
  const code = typeof err.code === 'string' ? err.code : '';
  if (code === 'care_note_saved_unreadable') return true;
  const status = typeof err.status === 'number' ? err.status : null;
  return status === null || status >= 500;
}

function reloadPromptText(info: { text: string; reloadRecommended: boolean }, retryVerb = 'thử lại'): string {
  return info.reloadRecommended
    ? info.text
    : `${info.text} Hãy tải lại ghi chú để kiểm tra trước khi ${retryVerb}.`;
}

export function careNotesContext(learnerRef: string, detail: LearnerDetailWire): string {
  return JSON.stringify([learnerRef, detail.canonical_ref ?? detail.ref ?? '', detail.account?.user_id ?? '', detail.student_id ?? '']);
}

export function LearnerCareNotesTab({
  learnerRef,
  detail,
  stateKey,
  focusComposeTick = 0,
  reloadKey = 0,
  persistedState,
  onPersistedStateChange,
  onChanged,
}: {
  learnerRef: string;
  detail: LearnerDetailWire;
  stateKey?: string;
  focusComposeTick?: number;
  reloadKey?: number;
  persistedState?: CareNotesPersistedState;
  onPersistedStateChange?: (targetCtx: string, updater: (prev: CareNotesPersistedState) => CareNotesPersistedState) => void;
  onChanged: (banner: Banner | null, opts?: CareNoteChangedOpts) => Promise<void> | void;
}) {
  const ctx = stateKey || careNotesContext(learnerRef, detail);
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

  const [localPersisted, setLocalPersisted] = useState<CareNotesPersistedState>(() => emptyCareNotesPersistedState(ctx));
  const state = persistedState && persistedState.ctx === ctx
    ? persistedState
    : localPersisted.ctx === ctx
      ? localPersisted
      : emptyCareNotesPersistedState(ctx);
  const {
    body,
    nextAction,
    dueOn,
    formError,
    actionError,
    unverifiedCreate,
    acknowledgedCreateId,
    reloadPrompt,
    busy,
    editing,
    editError,
  } = state;

  const updateState = useCallback((
    targetCtx: string,
    updater: (prev: CareNotesPersistedState) => CareNotesPersistedState,
  ) => {
    if (onPersistedStateChange) {
      onPersistedStateChange(targetCtx, updater);
      return;
    }
    setLocalPersisted((prev) => {
      const base = prev.ctx === targetCtx ? prev : emptyCareNotesPersistedState(targetCtx);
      return updater(base);
    });
  }, [onPersistedStateChange]);

  const setBody = (v: string) => updateState(ctxRef.current, (prev) => ({ ...prev, body: v }));
  const setNextAction = (v: string) => updateState(ctxRef.current, (prev) => ({ ...prev, nextAction: v }));
  const setDueOn = (v: string) => updateState(ctxRef.current, (prev) => ({ ...prev, dueOn: v }));
  const setFormError = (v: string | null) => updateState(ctxRef.current, (prev) => ({ ...prev, formError: v }));
  const setEditing = (v: EditingCareNote | null) => updateState(ctxRef.current, (prev) => ({ ...prev, editing: v }));
  const setEditError = (v: string | null) => updateState(ctxRef.current, (prev) => ({ ...prev, editError: v }));

  const [deleting, setDeleting] = useState<{ ctx: string; note: CareNoteWire } | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);
  const [listLoading, setListLoading] = useState(false);

  // Reset local confirmation/fallback state when switching learners or admins.
  useEffect(() => {
    setLocalPersisted(emptyCareNotesPersistedState(ctx));
    setDeleting(null);
    setDeleteError(null);
    setReloading(false);
    setListLoading(false);
  }, [ctx]);

  useEffect(() => {
    if (focusComposeTick > 0) composeRef.current?.focus();
  }, [focusComposeTick]);

  const loadNotes = useCallback(async (signal?: AbortSignal): Promise<{ ok: true; items: CareNoteWire[] } | { ok: false }> => {
    const capturedCtx = ctxRef.current;
    const seq = ++loadSeq.current;
    setListLoading(true);
    setNotesFor((prev) => (prev && prev.ctx === capturedCtx ? { ...prev, error: null } : null));
    try {
      const out = await getCareNotes(learnerRef, signal);
      if (signal?.aborted || !mounted.current || ctxRef.current !== capturedCtx || seq !== loadSeq.current) return { ok: false };
      if (!out || typeof out !== 'object' || Array.isArray(out) || !Array.isArray(out.items) || !out.items.every(isValidCareNoteRow)) {
        throw new Error('Máy chủ trả về danh sách ghi chú không hợp lệ.');
      }
      const nextItems = out.items;
      setNotesFor({ ctx: capturedCtx, items: nextItems, error: null });
      updateState(capturedCtx, (prev) => {
        if (!prev.acknowledgedCreateId) return prev;
        if (nextItems.some((item) => item.id === prev.acknowledgedCreateId)) {
          return {
            ...prev,
            body: '',
            nextAction: '',
            dueOn: '',
            formError: null,
            unverifiedCreate: false,
            acknowledgedCreateId: null,
            reloadPrompt: prev.reloadPrompt?.ctx === capturedCtx ? null : prev.reloadPrompt,
          };
        }
        return {
          ...prev,
          reloadPrompt: {
            ctx: capturedCtx,
            text: 'Đã lưu ghi chú nhưng danh sách vừa đọc chưa có bản ghi mới. Nhấn Tải lại ghi chú để cập nhật danh sách.',
            lockCreate: true,
            lockNotes: true,
          },
        };
      });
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
    } finally {
      if (mounted.current && ctxRef.current === capturedCtx && seq === loadSeq.current) {
        setListLoading(false);
      }
    }
  }, [learnerRef]);

  const ownerAbortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    const ac = new AbortController();
    ownerAbortRef.current = ac;
    void loadNotes(ac.signal);
    return () => {
      ac.abort();
      if (ownerAbortRef.current === ac) ownerAbortRef.current = null;
    };
  }, [ctx, loadNotes]);

  useEffect(() => {
    if (reloadKey === 0) return;
    const ac = new AbortController();
    void loadNotes(ac.signal);
    return () => { ac.abort(); };
  }, [reloadKey, loadNotes]);

  const activePrompt = reloadPrompt && reloadPrompt.ctx === ctx ? reloadPrompt : null;
  const activeReload = activePrompt ? activePrompt.text : null;
  const createLocked = Boolean(activePrompt?.lockCreate || unverifiedCreate || acknowledgedCreateId);
  const notesLocked = Boolean(activePrompt?.lockNotes);

  const reloadAll = async () => {
    if (busy || reloading) return;
    const capturedCtx = ctxRef.current;
    const hadPrompt = Boolean(activePrompt);
    const ackIdBefore = acknowledgedCreateId;
    setReloading(true);
    updateState(capturedCtx, (prev) => ({ ...prev, actionError: null }));
    setEditError(null);
    setDeleteError(null);
    try {
      const result = await loadNotes(ownerAbortRef.current?.signal);
      if (!result.ok || !mounted.current || ctxRef.current !== capturedCtx) return;
      const confirmedAckCreate = Boolean(ackIdBefore && result.items.some((item) => item.id === ackIdBefore));
      updateState(capturedCtx, (prev) => {
        const currentEditing = prev.editing;
        const keepEditing = currentEditing && currentEditing.ctx === capturedCtx
          ? result.items.some((item) => item.id === currentEditing.id && canEditOrDeleteNote(item))
          : false;
        const confirmedNow = Boolean(prev.acknowledgedCreateId && result.items.some((item) => item.id === prev.acknowledgedCreateId));
        const clearAck = confirmedAckCreate || confirmedNow;
        const stillWaitingAck = (Boolean(prev.acknowledgedCreateId) || Boolean(ackIdBefore)) && !clearAck;
        return {
          ...prev,
          ...(clearAck ? {
            body: '',
            nextAction: '',
            dueOn: '',
            acknowledgedCreateId: null,
            unverifiedCreate: false,
          } : {}),
          reloadPrompt: stillWaitingAck
            ? prev.reloadPrompt ?? {
                ctx: capturedCtx,
                text: 'Đã lưu ghi chú nhưng danh sách vừa đọc chưa có bản ghi mới. Nhấn Tải lại ghi chú để cập nhật danh sách.',
                lockCreate: true,
                lockNotes: true,
              }
            : null,
          formError: null,
          actionError: null,
          editing: keepEditing ? currentEditing : null,
          editError: keepEditing ? prev.editError : null,
        };
      });
      if (confirmedAckCreate) {
        await onChangedRef.current({ kind: 'success', text: 'Đã lưu ghi chú chăm sóc.' });
      } else if (hadPrompt && !ackIdBefore) {
        await onChangedRef.current(null);
      }
    } finally {
      if (mounted.current && ctxRef.current === capturedCtx) setReloading(false);
    }
  };

  const handleCreate = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || createLocked) return;
    const checked = validateCareNoteInput({ body, nextAction, dueOn });
    if (!checked.ok) {
      setFormError(checked.error);
      return;
    }
    const capturedCtx = ctxRef.current;
    updateState(capturedCtx, (prev) => ({ ...prev, busy: true, formError: null, actionError: null }));
    try {
      const created = await createCareNote(learnerRef, checked.payload);
      if (ctxRef.current !== capturedCtx) return;
      updateState(capturedCtx, (prev) => ({
        ...prev,
        formError: null,
        unverifiedCreate: false,
        acknowledgedCreateId: created.id,
      }));
      if (!mounted.current) {
        await onChangedRef.current(null, { reloadNotes: true });
        return;
      }
      const readResult = await loadNotes(ownerAbortRef.current?.signal);
      if (ctxRef.current !== capturedCtx) return;
      const confirmed = readResult.ok && readResult.items.some((item) => item.id === created.id);
      if (!confirmed) {
        const msg = readResult.ok
          ? 'Đã lưu ghi chú nhưng danh sách vừa đọc chưa có bản ghi mới. Nhấn Tải lại ghi chú để cập nhật danh sách.'
          : 'Đã lưu ghi chú, chưa làm mới danh sách. Nhấn Tải lại ghi chú để cập nhật danh sách.';
        updateState(capturedCtx, (prev) => ({
          ...prev,
          formError: null,
          unverifiedCreate: false,
          acknowledgedCreateId: created.id,
          reloadPrompt: {
            ctx: capturedCtx,
            text: msg,
            lockCreate: true,
            lockNotes: true,
          },
        }));
        return;
      }
      await onChangedRef.current(
        mounted.current ? { kind: 'success', text: 'Đã lưu ghi chú chăm sóc.' } : null,
        mounted.current ? undefined : { reloadNotes: true },
      );
    } catch (caught) {
      if (ctxRef.current !== capturedCtx) return;
      const indeterminate = isIndeterminateWriteError(caught);
      const info = careNoteErrorInfo(caught, 'lưu');
      const nextPrompt = info.reloadRecommended || indeterminate
        ? {
          ctx: capturedCtx,
          text: reloadPromptText(info, 'gửi lại'),
          lockCreate: true,
          lockNotes: true,
        }
        : null;
      updateState(capturedCtx, (prev) => ({
        ...prev,
        formError: info.text,
        ...(nextPrompt ? { unverifiedCreate: true, reloadPrompt: nextPrompt } : {}),
      }));
      if (!mounted.current) {
        if (nextPrompt) await onChangedRef.current(null);
        return;
      }
    } finally {
      updateState(capturedCtx, (prev) => (prev.busy ? { ...prev, busy: false } : prev));
    }
  };

  const handleToggleDone = async (note: CareNoteWire) => {
    if (busy || notesLocked || !canToggleDoneNote(note) || !note.id) return;
    const capturedCtx = ctxRef.current;
    const markDone = !note.done_at;
    updateState(capturedCtx, (prev) => ({ ...prev, busy: true, actionError: null }));
    try {
      await updateCareNote(note.id, { done: markDone });
      if (ctxRef.current !== capturedCtx) return;
      if (!mounted.current) {
        await onChangedRef.current(null, { reloadNotes: true });
        return;
      }
      const readResult = await loadNotes(ownerAbortRef.current?.signal);
      if (ctxRef.current !== capturedCtx) return;
      const refreshed = readResult.ok ? readResult.items.find((item) => item.id === note.id) : undefined;
      const confirmed = Boolean(refreshed && Boolean(refreshed.done_at) === markDone);
      if (!confirmed) {
        const msg = readResult.ok
          ? 'Đã cập nhật trạng thái nhưng danh sách vừa đọc chưa phản ánh thay đổi. Nhấn Tải lại ghi chú trước khi thử lại.'
          : 'Đã cập nhật trạng thái nhưng chưa đọc lại được danh sách. Nhấn Tải lại ghi chú trước khi thử lại.';
        updateState(capturedCtx, (prev) => ({
          ...prev,
          actionError: null,
          reloadPrompt: {
            ctx: capturedCtx,
            text: msg,
            lockCreate: false,
            lockNotes: true,
          },
        }));
        return;
      }
      await onChangedRef.current(
        mounted.current ? { kind: 'success', text: markDone ? 'Đã đánh dấu xong.' : 'Đã mở lại ghi chú.' } : null,
        mounted.current ? undefined : { reloadNotes: true },
      );
    } catch (caught) {
      if (ctxRef.current !== capturedCtx) return;
      const indeterminate = isIndeterminateWriteError(caught);
      const info = careNoteErrorInfo(caught, 'cập nhật');
      if (info.reloadRecommended || indeterminate) {
        updateState(capturedCtx, (prev) => ({
          ...prev,
          actionError: null,
          reloadPrompt: {
            ctx: capturedCtx,
            text: indeterminate ? reloadPromptText(info, 'thử lại') : info.text,
            lockCreate: indeterminate,
            lockNotes: true,
          },
        }));
        if (!mounted.current) await onChangedRef.current(null);
      } else {
        updateState(capturedCtx, (prev) => ({ ...prev, actionError: info.text }));
      }
    } finally {
      updateState(capturedCtx, (prev) => (prev.busy ? { ...prev, busy: false } : prev));
    }
  };

  const handleSaveEdit = async (event: FormEvent<HTMLFormElement>, original: CareNoteWire) => {
    event.preventDefault();
    if (busy || notesLocked || !editing || editing.ctx !== ctx || !original.id) return;
    const baseline = {
      body: editing.origBody,
      next_action: editing.origNextAction || null,
      due_on: editing.origDueOn || null,
    };
    const checked = careNotePayloadForPatch(baseline, editing);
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
    updateState(capturedCtx, (prev) => ({ ...prev, busy: true, actionError: null }));
    setEditError(null);
    try {
      await updateCareNote(original.id, checked.payload);
      if (ctxRef.current !== capturedCtx) return;
      if (!mounted.current) {
        updateState(capturedCtx, (prev) => ({ ...prev, editing: null, editError: null }));
        await onChangedRef.current(null, { reloadNotes: true });
        return;
      }
      const readResult = await loadNotes(ownerAbortRef.current?.signal);
      if (ctxRef.current !== capturedCtx) return;
      const refreshed = readResult.ok ? readResult.items.find((item) => item.id === original.id) : undefined;
      const confirmed = Boolean(
        refreshed
        && (checked.payload.body === undefined || refreshed.body === checked.payload.body)
        && (checked.payload.next_action === undefined || (refreshed.next_action ?? null) === checked.payload.next_action)
        && (checked.payload.due_on === undefined || (refreshed.due_on ?? null) === checked.payload.due_on),
      );
      if (!confirmed) {
        const msg = readResult.ok
          ? 'Đã lưu chỉnh sửa nhưng danh sách vừa đọc chưa phản ánh thay đổi. Nhấn Tải lại ghi chú trước khi thử lại.'
          : 'Đã lưu chỉnh sửa nhưng chưa đọc lại được danh sách. Nhấn Tải lại ghi chú trước khi thử lại.';
        updateState(capturedCtx, (prev) => ({
          ...prev,
          editError: null,
          reloadPrompt: {
            ctx: capturedCtx,
            text: msg,
            lockCreate: false,
            lockNotes: true,
          },
        }));
        return;
      }
      setEditing(null);
      await onChangedRef.current(
        mounted.current ? { kind: 'success', text: 'Đã cập nhật ghi chú chăm sóc.' } : null,
        mounted.current ? undefined : { reloadNotes: true },
      );
    } catch (caught) {
      if (ctxRef.current !== capturedCtx) return;
      const indeterminate = isIndeterminateWriteError(caught);
      const info = careNoteErrorInfo(caught, 'sửa');
      if (info.reloadRecommended || indeterminate) {
        updateState(capturedCtx, (prev) => ({
          ...prev,
          editError: null,
          reloadPrompt: {
            ctx: capturedCtx,
            text: indeterminate ? reloadPromptText(info, 'thử lại') : info.text,
            lockCreate: indeterminate,
            lockNotes: true,
          },
        }));
        if (!mounted.current) await onChangedRef.current(null);
      } else {
        updateState(capturedCtx, (prev) => ({ ...prev, editError: info.text }));
      }
    } finally {
      updateState(capturedCtx, (prev) => (prev.busy ? { ...prev, busy: false } : prev));
    }
  };

  const confirmDelete = async () => {
    if (busy || notesLocked || !deleting || deleting.ctx !== ctx || !deleting.note.id) return;
    const capturedCtx = ctxRef.current;
    const noteId = deleting.note.id;
    updateState(capturedCtx, (prev) => ({ ...prev, busy: true, actionError: null }));
    setDeleteError(null);
    try {
      await deleteCareNote(noteId);
      if (ctxRef.current !== capturedCtx) return;
      if (!mounted.current) {
        await onChangedRef.current(null, { reloadNotes: true });
        return;
      }
      const readResult = await loadNotes(ownerAbortRef.current?.signal);
      if (ctxRef.current !== capturedCtx) return;
      const confirmed = readResult.ok && !readResult.items.some((item) => item.id === noteId);
      setDeleting(null);
      if (!confirmed) {
        const msg = readResult.ok
          ? 'Đã xoá ghi chú nhưng danh sách vừa đọc vẫn còn bản ghi cũ. Nhấn Tải lại ghi chú trước khi thử lại.'
          : 'Đã xoá ghi chú nhưng chưa đọc lại được danh sách. Nhấn Tải lại ghi chú trước khi thử lại.';
        updateState(capturedCtx, (prev) => ({
          ...prev,
          actionError: null,
          reloadPrompt: {
            ctx: capturedCtx,
            text: msg,
            lockCreate: false,
            lockNotes: true,
          },
        }));
        return;
      }
      await onChangedRef.current(
        mounted.current ? { kind: 'success', text: 'Đã xoá ghi chú chăm sóc.' } : null,
        mounted.current ? undefined : { reloadNotes: true },
      );
    } catch (caught) {
      if (ctxRef.current !== capturedCtx) return;
      const indeterminate = isIndeterminateWriteError(caught);
      const info = careNoteErrorInfo(caught, 'xoá');
      if (indeterminate) {
        if (mounted.current) setDeleting(null);
        updateState(capturedCtx, (prev) => ({
          ...prev,
          actionError: null,
          reloadPrompt: {
            ctx: capturedCtx,
            text: reloadPromptText(info, 'thử lại'),
            lockCreate: true,
            lockNotes: true,
          },
        }));
        if (!mounted.current) await onChangedRef.current(null);
      } else if (info.reloadRecommended) {
        if (mounted.current) {
          setDeleting(null);
          setDeleteError(null);
        }
        updateState(capturedCtx, (prev) => ({
          ...prev,
          actionError: null,
          reloadPrompt: { ctx: capturedCtx, text: info.text, lockCreate: false, lockNotes: true },
        }));
        if (!mounted.current) await onChangedRef.current(null);
      } else if (mounted.current) {
        setDeleteError(info.text);
      }
    } finally {
      updateState(capturedCtx, (prev) => (prev.busy ? { ...prev, busy: false } : prev));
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
          {unverifiedCreate && !activePrompt ? (
            <div className="la-warning" role="alert">
              <span>
                Chưa xác minh được lần gửi vừa rồi đã lưu trên máy chủ hay chưa. Kiểm tra danh sách bên dưới rồi chọn mở khoá để gửi lại hoặc xoá bản nháp này.
              </span>{' '}
              <button
                type="button"
                className="adm-btn-secondary"
                disabled={busy || reloading || listLoading || items === null || Boolean(loadError)}
                onClick={() => updateState(ctxRef.current, (prev) => ({ ...prev, unverifiedCreate: false }))}
              >
                Cho phép gửi lại
              </button>{' '}
              <button
                type="button"
                className="adm-btn-secondary"
                disabled={busy}
                onClick={() => updateState(ctxRef.current, (prev) => ({
                  ...prev,
                  unverifiedCreate: false,
                  body: '',
                  nextAction: '',
                  dueOn: '',
                  formError: null,
                }))}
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
                  {isEditingThis && activeEditing && canMutateContent ? (
                    <form className="lp-note-form" onSubmit={(e) => void handleSaveEdit(e, note)} noValidate>
                      <label className="acd-field">
                        <span>Sửa nội dung ghi chú</span>
                        <textarea
                          rows={3}
                          maxLength={CARE_NOTE_BODY_MAX}
                          value={activeEditing.body}
                          disabled={busy || notesLocked}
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
                            disabled={busy || notesLocked}
                            onChange={(e) => { setEditing({ ...activeEditing, nextAction: e.target.value }); if (editError) setEditError(null); }}
                          />
                        </label>
                        <label className="acd-field">
                          <span>Ngày hẹn (tuỳ chọn)</span>
                          <input
                            type="date"
                            value={activeEditing.dueOn}
                            disabled={busy || notesLocked}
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
                                  const origBody = note.body;
                                  const origNextAction = note.next_action ?? '';
                                  const origDueOn = note.due_on ?? '';
                                  setEditing({
                                    ctx,
                                    id: note.id,
                                    body: origBody,
                                    nextAction: origNextAction,
                                    dueOn: origDueOn,
                                    origBody,
                                    origNextAction,
                                    origDueOn,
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
