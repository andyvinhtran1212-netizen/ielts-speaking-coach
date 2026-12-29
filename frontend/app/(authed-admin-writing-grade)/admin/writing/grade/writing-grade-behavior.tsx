'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type SetStateAction,
} from 'react';
import { flushSync } from 'react-dom';
import { useSearchParams } from 'next/navigation';

import { useAdminProfile } from '@/components/admin-access-gate';
import { CommentBank } from '@/components/admin/comment-bank';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { registerNavigationGuard } from '@/lib/navigation-guard';
import '@/styles/av2/tokens.css';
import '@/styles/av2/base.css';

import styles from './admin-writing-grade.module.css';
import {
  ADMIN_GRADE_SECTIONS,
  ADMIN_GRADE_TABS,
  ANALYSIS_CARD_SECTIONS,
  CRITERION_BAND_SLOTS,
  REGRADE_LEVELS,
  adminGradeActionState,
  adminGradeRequestKey,
  adminGradeTaskLabel,
  analysisCardFormValues,
  applyAnalysisCardEdit,
  applyCriterionText,
  applyHumanCriterionBands,
  analysisEditorKind,
  analysisFormFields,
  analysisFormValues,
  applyAnalysisFormEdit,
  ANALYSIS_FORM_SECTIONS,
  TRAJECTORY_TEXT_LOCK_MESSAGE,
  TRAJECTORY_DRAFT_DISCARD_WARNING,
  restoreTrajectoryText,
  trajectoryTextEdited,
  trajectoryTextLocked,
  canEditMistakeCards,
  canEditTakeawayLines,
  applyTakeawayLines,
  takeawayLinesEmptied,
  takeawaysToLines,
  classifyInstructorReview,
  collectAnalysisCards,
  computeIeltsOverallFromCriteria,
  createAnalysisCardEntries,
  extractCriterionBands,
  extractCriterionTexts,
  formatReviewMinutesLabel,
  formatReviewTimer,
  isBlindGradingIncomplete,
  parseAdminGradeDraft,
  readAdminGradeQueue,
  selectKeyedAdminState,
  setAnalysisCardRemoved,
  shiftSentenceRewriteAddresses,
  updateMistakeEntry,
  validateAnalysisEntry,
  validateMistakeEntry,
} from '@/lib/admin-writing-grade-model.mjs';
import { liveHref } from '@/lib/admin-todo-model.mjs';
import { adminLearnerProfileHref } from '@/lib/admin-profile-link-model.mjs';
import {
  buildLearnerWritingContextView,
  learnerRefForDetail,
  learnerWritingAttemptsPath,
  learnerWritingProfileHref,
  shouldShowLearnerWritingContext,
  type LearnerWritingContextParsed,
} from '@/lib/admin-writing-learner-context-model.mjs';
import { normalizeWritingNavigation, writingNavigationHref, writingQueueSearch } from '@/lib/admin-writing-navigation-model.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

type MistakeDraftEntry = {
  id: number;
  originalIndex: number;
  removed: boolean;
  data: Record<string, unknown>;
  error?: string;
};
type MistakeCardInlineEdit = {
  id: number;
  original: string;
  suggestion: string;
  explanation: string;
  error: string;
};
type TabKey = 'tongquan' | 'loi' | 'nangcao' | 'baimau';
type InstructorState = ReturnType<typeof classifyInstructorReview>;
type GradeWorkspace = {
  detail: any;
  feedback: Record<string, unknown>;
  instructorNote: string;
  dirty: boolean;
  saveState?: 'pending' | 'refresh-failed';
  staleConflict?: boolean;
  instructor: InstructorState;
  instructorWarning: string | null;
};
type GradeView =
  | { phase: 'loading' }
  | { phase: 'error'; message: string }
  | { phase: 'ready'; workspace: GradeWorkspace };
type KeyedGradeView = { key: string; value: GradeView };
type Notice = { tone: 'success' | 'warn' | 'error'; message: string } | null;
type ConfirmAction =
  | { kind: 'save-before'; operation: 'copy' | 'download' }
  | { kind: 'deliver' }
  | { kind: 'revoke' }
  | { kind: 'instructor-deliver'; note: string }
  | { kind: 'instructor-release' }
  | { kind: 'regrade-dirty' }
  | { kind: 'reload-stale' };

const QUEUE_KEY = 'gradeQueue';
const OPEN_EDIT_PENDING_WARNING = 'Mục đang sửa (ô chữ, thẻ, khung hoặc JSON) còn thay đổi chưa đưa vào draft. Bấm "Lưu vào draft" hoặc "Hủy" ở mục đó trước.';
const NOTE_PENDING_WARNING = 'Note giảng viên chưa lưu. Bấm "Lưu note" hoặc "Hủy" trước.';
const STALE_DELIVER_WARNING = 'Bài viết đã có bản nhận xét mới hơn. Vui lòng tải lại bài trước khi trả bài.';

function messageOf(caught: unknown) {
  return caught instanceof Error ? caught.message : String(caught || 'Có lỗi xảy ra.');
}

function isStaleVersionConflict(caught: unknown): caught is {
  status: number;
  detail: { error_code: 'stale_version'; message?: string; current_version?: number };
} {
  if (!caught || typeof caught !== 'object') return false;
  const err = caught as { status?: unknown; detail?: unknown };
  if (err.status !== 409) return false;
  const detail = err.detail;
  return Boolean(
    detail
    && typeof detail === 'object'
    && (detail as { error_code?: unknown }).error_code === 'stale_version',
  );
}

async function fetchInstructorReviewState(essayId: string, adminId: string): Promise<{ instructor: InstructorState; instructorWarning: string | null }> {
  const statuses = ['queued', 'claimed', 'edited', 'delivered'].map((status) => `status=${status}`).join('&');
  const items = await window.api.get<any[]>(`/admin/instructor/queue?${statuses}&essay_id=${encodeURIComponent(essayId)}`);
  const instructor = classifyInstructorReview(items?.[0]?.review || null, adminId);
  const instructorWarning = instructor.kind === 'missing'
    ? 'Bài hạng giáo viên chữa nhưng chưa có lượt chấm. Có thể cần chấm lại để tạo lại mục trong hàng đợi.'
    : null;
  return { instructor, instructorWarning };
}

async function fetchGradeWorkspace(essayId: string, adminId: string): Promise<GradeWorkspace> {
  const detail = await window.api.get<any>(`/admin/writing/essays/${encodeURIComponent(essayId)}`);
  let instructor: InstructorState = { kind: 'missing' };
  let instructorWarning: string | null = null;
  if (String(detail.grading_tier || 'standard').toLowerCase() === 'instructor') {
    try {
      ({ instructor, instructorWarning } = await fetchInstructorReviewState(essayId, adminId));
    } catch (caught) {
      console.warn('[admin-writing-grade] instructor context failed', caught);
      instructorWarning = `Không tải được trạng thái giáo viên: ${messageOf(caught)}. Bạn vẫn có thể chỉnh sửa bài, nhưng trạng thái hàng đợi chưa được xác minh.`;
    }
  }
  const feedback = { ...((detail.feedback && detail.feedback.feedback_json) || {}) };
  return {
    detail,
    feedback,
    instructorNote: detail.instructor_note || '',
    dirty: false,
    staleConflict: false,
    instructor,
    instructorWarning,
  };
}

function formatDate(value: string | null | undefined) {
  if (!value) return '—';
  try { return new Date(value).toLocaleString('vi-VN'); } catch { return value; }
}

function relativeTime(value: string | null | undefined) {
  if (!value) return '';
  try {
    const hours = (Date.now() - new Date(value).getTime()) / 3_600_000;
    if (hours < 1) return `${Math.max(0, Math.round(hours * 60))} phút trước`;
    if (hours < 24) return `${Math.round(hours)}h trước`;
    return new Date(value).toLocaleDateString('vi-VN');
  } catch { return value; }
}

function notify(tone: 'success' | 'warn' | 'error', message: string) {
  if (typeof window.showToast === 'function') {
    window.showToast(message, tone, tone === 'error' ? { persist: true } : { timeout: 4000 });
  }
}

export function AdminWritingGradeLoading() {
  return <div className={`av2-root ${styles.root} ${styles.stateLoading}`} role="status"><p className={`aw-state-loading__text ${styles.stateLoadingText}`}>Đang tải bài viết…</p></div>;
}

function ErrorState({ message, returnHref }: { message: string; returnHref: string }) {
  return (
    <div className={`av2-root ${styles.root} ${styles.stateError}`} role="alert">
      <h2 className={`aw-state-denied__title ${styles.stateErrorTitle}`}>Không tải được bài viết</h2>
      <p className={`aw-subtitle ${styles.stateErrorCopy}`}>{message}</p>
      <a className="btn" href={returnHref}>← Quay lại Writing</a>
    </div>
  );
}

function ThemeButton() {
  const toggle = () => {
    const current = document.documentElement.getAttribute('data-theme') || 'light';
    const next = current === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try { localStorage.setItem('av-theme', next); } catch { /* storage disabled */ }
  };
  return (
    <button className="av-theme-toggle" type="button" aria-label="Chuyển giao diện sáng/tối" onClick={toggle}>
      <svg className="icon-sun" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" /></svg>
      <svg className="icon-moon" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" /></svg>
    </button>
  );
}

function RenderedFeedback({ sectionKey, value }: { sectionKey: string; value: unknown }) {
  const html = useMemo(() => {
    const renderer = window.WritingRenderers?.SECTION_RENDERERS?.[sectionKey];
    try {
      return renderer
        ? renderer(value, { isStaffViewer: true })
        : window.WritingRenderers?.emptyShape?.('— Renderer chưa sẵn sàng —') || '';
    } catch (caught) {
      console.error('[admin-writing-grade] renderer failed', sectionKey, caught);
      return window.WritingRenderers?.emptyShape?.('— Lỗi hiển thị section —') || '';
    }
  }, [sectionKey, value]);
  return <div className="section-content" id={`content-${sectionKey}`} dangerouslySetInnerHTML={{ __html: html }} />;
}

function CriterionBandPickers({
  criterionBands,
  disabled = false,
  onChange,
}: {
  criterionBands: Record<string, string>;
  disabled?: boolean;
  onChange: (slot: string, value: string) => void;
}) {
  return (
    <div className="blind-grading-panel__grid">
      {CRITERION_BAND_SLOTS.map(([slot, label]) => (
        <label key={slot} className="blind-criterion-field">
          <span>{label}</span>
          <select
            aria-label={`Band ${label}`}
            disabled={disabled}
            value={criterionBands[slot] || ''}
            onChange={(event) => onChange(slot, event.target.value)}
          >
            <option value="">-- Chọn band --</option>
            {[0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((score) => (
              <option key={score} value={String(score)}>Band {score}</option>
            ))}
          </select>
        </label>
      ))}
    </div>
  );
}

/** WR-GRADE-CRITERION-FEEDBACK-1: one comment box per criterion, written to `criteriaFeedback[slot].feedback` only. */
function CriterionTextFields({
  criteriaFeedback,
  disabled,
  onChange,
}: {
  criteriaFeedback: unknown;
  disabled: boolean;
  onChange: (slot: string, value: string) => void;
}) {
  const fields = extractCriterionTexts(criteriaFeedback) as { slot: string; label: string; text: string }[];
  if (!fields.length) return null;
  return (
    <div id="criteria-text-fields" style={{ marginBottom: '0.875rem' }}>
      <details className="aw-subtitle text-xs" style={{ marginBottom: '0.5rem' }}>
        <summary>Giải thích</summary>
        <p style={{ marginTop: '0.375rem' }}>
          Nhận xét ở đây là phần học viên đọc dưới từng tiêu chí. Sửa chữ không đổi band từng tiêu chí hay Overall;
          phần giải thích và tiêu đề của tiêu chí giữ nguyên (cần sửa thì dùng Sửa JSON).
        </p>
      </details>
      <div className="blind-grading-panel__grid">
        {fields.map(({ slot, label, text }) => {
          const empty = !text.trim();
          return (
            <label key={slot} className="blind-criterion-field">
              <span>Nhận xét · {label}</span>
              <textarea
                aria-label={`Nhận xét ${label}`}
                aria-invalid={empty || undefined}
                disabled={disabled}
                rows={4}
                value={text}
                onChange={(event) => onChange(slot, event.target.value)}
              />
              {empty ? (
                <span className="edit-error" role="status">Nhận xét đang trống: học viên sẽ thấy ô trống ở tiêu chí này.</span>
              ) : null}
            </label>
          );
        })}
      </div>
    </div>
  );
}

type AnalysisCardEntry = ReturnType<typeof createAnalysisCardEntries>[number] & { error?: string };
type AnalysisCardField = { key: string; label: string; kind: 'text' | 'lines'; required?: boolean; requiredOnEdit?: boolean };
type AnalysisCardInlineEdit = { id: number; values: Record<string, string>; error: string };

// WR-GRADE-COHERENCE-IDEA-CARDS-1: one card per Coherence / Idea Development
// item with Sửa / Bỏ ý này / Hoàn tác. Separate from the mistakes card block on
// purpose; "Sửa JSON" still opens the raw editor.
function AnalysisCardsEditor({
  sectionKey,
  value,
  onSave,
  onCancel,
  onSwitchJson,
  onDirtyChange,
}: {
  sectionKey: string;
  value: unknown;
  onSave: (next: unknown) => void;
  onCancel: () => void;
  onSwitchJson: (current: unknown) => void;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const config = ANALYSIS_CARD_SECTIONS[sectionKey as keyof typeof ANALYSIS_CARD_SECTIONS];
  const [entries, setEntries] = useState<AnalysisCardEntry[]>(() => createAnalysisCardEntries(value, sectionKey));
  const [cardEdit, setCardEdit] = useState<AnalysisCardInlineEdit | null>(null);
  const [error, setError] = useState('');
  const dirty = cardEdit !== null
    || entries.some((entry) => entry.removed)
    || JSON.stringify(collectAnalysisCards(value, entries, sectionKey)) !== JSON.stringify(value);
  useEffect(() => { onDirtyChange(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);

  const applyInlineEdit = (): AnalysisCardEntry[] | null => {
    if (!cardEdit) return entries;
    const idx = entries.findIndex((entry) => entry.id === cardEdit.id && !entry.removed);
    if (idx < 0) { setCardEdit(null); return entries; }
    const result = applyAnalysisCardEdit(sectionKey, entries[idx].data, cardEdit.values);
    if (!result.ok) {
      setCardEdit({ ...cardEdit, error: result.error });
      setError(result.error);
      return null;
    }
    const updated = entries.map((entry, entryIdx) => (entryIdx === idx ? { ...entry, data: result.item, error: undefined } : entry));
    setEntries(updated);
    setCardEdit(null);
    setError('');
    return updated;
  };
  // Opening another card first commits the open one (same checks as Xong), so
  // typed text is never dropped; an invalid open card stays open with its error.
  const startEdit = (id: number) => {
    const resolved = cardEdit && cardEdit.id !== id ? applyInlineEdit() : entries;
    if (!resolved) return;
    const target = resolved.find((entry) => entry.id === id && !entry.removed);
    if (!target) return;
    setError('');
    setCardEdit({ id, values: analysisCardFormValues(sectionKey, target.data), error: '' });
  };
  const save = () => {
    const resolved = applyInlineEdit();
    if (!resolved) return;
    let firstError = '';
    const checked = resolved.map((entry) => {
      if (entry.removed) return entry;
      const check = validateAnalysisEntry(sectionKey, entry.data);
      if (!check.ok) {
        if (!firstError) firstError = check.error;
        return { ...entry, error: check.error };
      }
      return entry.error ? { ...entry, error: undefined } : entry;
    });
    if (firstError) { setEntries(checked); setError(firstError); return; }
    onSave(collectAnalysisCards(value, checked, sectionKey));
  };
  const switchJson = () => {
    const resolved = applyInlineEdit();
    if (!resolved) return;
    onSwitchJson(collectAnalysisCards(value, resolved, sectionKey));
  };
  const active = entries.filter((entry) => !entry.removed).length;
  const fields = (config?.fields || []) as readonly AnalysisCardField[];
  const noun: string = config?.noun || 'ý';
  return (
    <>
      <div className="mistake-edit-toolbar">
        <span className="mistake-edit-count">Đang giữ {active}/{entries.length} {noun}</span>
        <button type="button" className="mistake-json-link" onClick={switchJson}>Sửa JSON</button>
      </div>
      <div className="mistake-edit-list">
        {entries.map((entry) => {
          const form = analysisCardFormValues(sectionKey, entry.data);
          const headline = String(form.originalIdea || form.issue || form.original || '').trim();
          if (entry.removed) {
            return (
              <div className="mistake-edit-undo" key={entry.id}>
                <span>Đã bỏ {noun}{headline ? `: "${headline}"` : ''}</span>
                <button type="button" className="btn" onClick={() => { setError(''); setEntries((current) => setAnalysisCardRemoved(current, entry.id, false)); }}>Hoàn tác</button>
              </div>
            );
          }
          const isEditing = cardEdit?.id === entry.id;
          const paragraph = entry.data.paragraph;
          return (
            <article className="mistake-card mistake-medium mistake-edit-card analysis-edit-card" key={entry.id} data-analysis-card={entry.originalIndex}>
              <div className="mistake-edit-card__top">
                <div className="mistake-header">
                  {paragraph !== undefined ? <span className="mistake-type-badge">Đoạn {String(paragraph)}</span> : null}
                  {form.location ? <span className="mistake-criterion">{form.location}</span> : null}
                </div>
                {!isEditing ? (
                  <div className="mistake-edit-card__btns">
                    <button type="button" className="btn" onClick={() => startEdit(entry.id)}>Sửa</button>
                    <button
                      type="button"
                      className="btn btn-warn"
                      onClick={() => {
                        setError('');
                        if (cardEdit?.id === entry.id) setCardEdit(null);
                        setEntries((current) => setAnalysisCardRemoved(current, entry.id, true).map((item) => (item.id === entry.id ? { ...item, error: undefined } : item)));
                      }}
                    >
                      Bỏ {noun} này
                    </button>
                  </div>
                ) : null}
              </div>
              {isEditing ? (
                <div className="mistake-edit-fields">
                  {fields.map((field) => (
                    <label className="mistake-edit-field" key={field.key}>
                      <span>{field.label}{field.required || field.requiredOnEdit ? ' *' : ''}</span>
                      <textarea
                        rows={field.kind === 'lines' || field.key === 'explanation' || field.key === 'instruction' ? 3 : 2}
                        value={cardEdit.values[field.key] ?? ''}
                        onChange={(event) => {
                          const next = event.target.value;
                          setCardEdit((current) => (current ? { ...current, values: { ...current.values, [field.key]: next }, error: '' } : current));
                        }}
                      />
                    </label>
                  ))}
                  {cardEdit.error ? <p className="mistake-edit-card-error" role="alert">{cardEdit.error}</p> : null}
                  <div className="mistake-edit-card__btns">
                    <button type="button" className="btn btn-primary" onClick={() => { void applyInlineEdit(); }}>Xong</button>
                    <button type="button" className="btn" onClick={() => { setCardEdit(null); setError(''); }}>Hủy</button>
                  </div>
                </div>
              ) : (
                <>
                  {fields.filter((field) => field.key !== 'location' && form[field.key]).map((field) => (
                    <p className="mistake-explanation" key={field.key}>
                      <strong>{field.kind === 'lines' ? 'Gợi ý' : field.label}:</strong>{' '}
                      {field.kind === 'lines' ? form[field.key].split('\n').join(', ') : form[field.key]}
                    </p>
                  ))}
                  {entry.error ? <p className="mistake-edit-card-error" role="alert">{entry.error}</p> : null}
                </>
              )}
            </article>
          );
        })}
        {active === 0 ? <p className="mistake-edit-empty">Không còn {noun} nào — bấm Lưu vào draft sẽ lưu danh sách rỗng.</p> : null}
      </div>
      <div className="edit-actions">
        <button className="btn btn-primary" type="button" onClick={save}>Lưu vào draft</button>
        <button className="btn" type="button" onClick={onCancel}>Hủy</button>
        <span className="edit-error" role={error ? 'alert' : undefined}>{error}</span>
      </div>
    </>
  );
}

type AnalysisFormField = { key: string; label: string; kind: 'text' | 'list' };
type AnalysisReadOnlyField = { key: string; label: string };
type AnalysisListRow = { id: number; text: string; removed: boolean };

function readOnlyText(value: unknown): string {
  if (value == null) return '—';
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (item && typeof item === 'object') {
        const record = item as Record<string, unknown>;
        const label = String(record.pattern ?? record.title ?? '').trim();
        return record.count != null ? `${label} (${String(record.count)})` : label;
      }
      return String(item);
    }).filter(Boolean).join('; ') || '—';
  }
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

let analysisListRowSeq = 0;
function toListRows(lines: unknown): AnalysisListRow[] {
  return (Array.isArray(lines) ? lines : []).map((text) => ({ id: ++analysisListRowSeq, text: String(text), removed: false }));
}

// WR-GRADE-SENTENCE-STRUCTURE-FORM-1 / WR-GRADE-RECURRING-FORM-1: a section
// that is one object gets a form for its text fields and line lists; computed
// keys are shown read-only and saved back as is.
function AnalysisFormEditor({
  sectionKey,
  value,
  onSave,
  onCancel,
  onSwitchJson,
  onDirtyChange,
  locked = false,
  lockedTexts,
}: {
  sectionKey: string;
  value: unknown;
  onSave: (next: unknown) => void;
  onCancel: () => void;
  onSwitchJson: (current: unknown) => void;
  onDirtyChange: (dirty: boolean) => void;
  locked?: boolean;
  lockedTexts?: Record<string, unknown>;
}) {
  const config = ANALYSIS_FORM_SECTIONS[sectionKey as keyof typeof ANALYSIS_FORM_SECTIONS];
  const fields = analysisFormFields(sectionKey, value) as AnalysisFormField[];
  const initial = useMemo(() => analysisFormValues(sectionKey, value) as Record<string, string | string[]>, [sectionKey, value]);
  const [texts, setTexts] = useState<Record<string, string>>(() => Object.fromEntries(
    fields.filter((field) => field.kind !== 'list').map((field) => [field.key, String(initial[field.key] ?? '')]),
  ));
  const [lists, setLists] = useState<Record<string, AnalysisListRow[]>>(() => Object.fromEntries(
    fields.filter((field) => field.kind === 'list').map((field) => [field.key, toListRows(initial[field.key])]),
  ));
  const [error, setError] = useState('');
  // WR-GRADE-TRAJECTORY-TEXT-1: while locked, the boxes show the server-loaded
  // text (the server rewrites it from the new band on save), take no input and
  // change nothing; "Sửa JSON" is not offered either.
  const sentTexts = locked
    ? Object.fromEntries(Object.keys(texts).map((key) => [key, String(initial[key] ?? '')]))
    : texts;
  const shownTexts = locked
    ? Object.fromEntries(Object.keys(texts).map((key) => [key, String((lockedTexts ?? initial)[key] ?? '')]))
    : texts;
  const patch = (): Record<string, string | string[]> => ({
    ...sentTexts,
    ...Object.fromEntries(Object.entries(lists).map(([key, rows]) => [key, rows.filter((row) => !row.removed).map((row) => row.text)])),
  });
  const dirty = JSON.stringify(patch()) !== JSON.stringify(Object.fromEntries(fields.map((field) => [field.key, initial[field.key]])))
    || Object.values(lists).some((rows) => rows.some((row) => row.removed));
  useEffect(() => { onDirtyChange(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);
  const resolve = () => {
    const result = applyAnalysisFormEdit(sectionKey, value, patch());
    if (!result.ok) { setError(result.error); return null; }
    setError('');
    return { next: result.value };
  };
  const updateRows = (key: string, update: (rows: AnalysisListRow[]) => AnalysisListRow[]) => {
    setError('');
    setLists((current) => ({ ...current, [key]: update(current[key] || []) }));
  };
  const record = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  return (
    <>
      <div className="mistake-edit-toolbar">
        <span className="mistake-edit-count">Sửa từng ô; số liệu chỉ xem</span>
        {locked ? null : <button type="button" className="mistake-json-link" onClick={() => { const resolved = resolve(); if (resolved) onSwitchJson(resolved.next); }}>Sửa JSON</button>}
      </div>
      <div className="mistake-edit-fields analysis-form-fields">
        {locked ? <p className="aw-subtitle text-xs" role="status">{TRAJECTORY_TEXT_LOCK_MESSAGE}</p> : null}
        {fields.map((field) => (field.kind === 'list' ? (
          <fieldset className="mistake-edit-field analysis-form-list" key={field.key}>
            <legend>{field.label}</legend>
            {(lists[field.key] || []).map((row, index) => (row.removed ? (
              <div className="mistake-edit-undo" key={row.id}>
                <span>Đã bỏ dòng{row.text.trim() ? `: "${row.text.trim()}"` : ''}</span>
                <button type="button" className="btn" onClick={() => updateRows(field.key, (rows) => rows.map((item) => (item.id === row.id ? { ...item, removed: false } : item)))}>Hoàn tác</button>
              </div>
            ) : (
              <div className="analysis-form-list__row" key={row.id}>
                <input
                  type="text"
                  aria-label={`${field.label} dòng ${index + 1}`}
                  value={row.text}
                  onChange={(event) => {
                    const next = event.target.value;
                    updateRows(field.key, (rows) => rows.map((item) => (item.id === row.id ? { ...item, text: next } : item)));
                  }}
                />
                <button type="button" className="btn btn-warn" aria-label={`Bỏ dòng ${index + 1}: ${field.label}`} onClick={() => updateRows(field.key, (rows) => rows.map((item) => (item.id === row.id ? { ...item, removed: true } : item)))}>Bỏ</button>
              </div>
            )))}
            <button type="button" className="btn" onClick={() => updateRows(field.key, (rows) => [...rows, { id: ++analysisListRowSeq, text: '', removed: false }])}>+ Thêm dòng: {field.label}</button>
          </fieldset>
        ) : (
          <label className="mistake-edit-field" key={field.key}>
            <span>{field.label}</span>
            <textarea
              rows={3}
              disabled={locked}
              value={shownTexts[field.key] ?? ''}
              onChange={(event) => {
                const next = event.target.value;
                setError('');
                setTexts((current) => ({ ...current, [field.key]: next }));
              }}
            />
          </label>
        )))}
        {((config?.readOnly || []) as readonly AnalysisReadOnlyField[]).filter((field) => record[field.key] !== undefined).map((field) => (
          <p className="mistake-explanation analysis-form-readonly" key={field.key}>
            <strong>{field.label}:</strong> {readOnlyText(record[field.key])}
          </p>
        ))}
      </div>
      <div className="edit-actions">
        <button className="btn btn-primary" type="button" onClick={() => { const resolved = resolve(); if (resolved) onSave(resolved.next); }}>Lưu vào draft</button>
        <button className="btn" type="button" onClick={onCancel}>Hủy</button>
        <span className="edit-error" role={error ? 'alert' : undefined}>{error}</span>
      </div>
    </>
  );
}

type TakeawayLines = { strengths: string; areas: string };
const TAKEAWAY_EMPTY_WARNING = 'Học viên sẽ không thấy ý nào ở mục này';

function FeedbackSection({
  section,
  value,
  editing,
  editRaw,
  editError,
  mistakesMode,
  mistakeEntries,
  mistakeCardEdit,
  criterionBands,
  criteriaFeedback,
  showCriterionText,
  humanOverall,
  criteriaJsonDirty,
  onChangeCriterionBand,
  onChangeCriterionText,
  onOpen,
  onRaw,
  onSave,
  onCancel,
  onSwitchMistakesJson,
  takeawaysMode,
  takeawayLines,
  onChangeTakeawayLines,
  onSaveTakeawayLines,
  onSwitchTakeawaysJson,
  onStartMistakeEdit,
  onChangeMistakeEdit,
  onApplyMistakeEdit,
  onCancelMistakeEdit,
  onRemoveMistake,
  onUndoMistake,
  onSaveMistakeCards,
  analysisMode,
  onSaveAnalysisCards,
  onSwitchAnalysisJson,
  onAnalysisDirtyChange,
  analysisLocked = false,
  analysisLockedTexts,
  trajectoryDraftDiscarded = false,
  onRestoreTrajectory,
}: {
  section: any;
  value: unknown;
  editing: boolean;
  editRaw: string;
  editError: string;
  mistakesMode: 'cards' | 'json';
  mistakeEntries: MistakeDraftEntry[];
  mistakeCardEdit: MistakeCardInlineEdit | null;
  criterionBands: Record<string, string>;
  criteriaFeedback: unknown;
  showCriterionText: boolean;
  humanOverall: number | null;
  criteriaJsonDirty: boolean;
  onChangeCriterionBand: (slot: string, value: string) => void;
  onChangeCriterionText: (slot: string, value: string) => void;
  onOpen: () => void;
  onRaw: (value: string) => void;
  onSave: () => void;
  onCancel: () => void;
  onSwitchMistakesJson: () => void;
  takeawaysMode: 'lines' | 'json';
  takeawayLines: TakeawayLines;
  onChangeTakeawayLines: (patch: Partial<TakeawayLines>) => void;
  onSaveTakeawayLines: () => void;
  onSwitchTakeawaysJson: () => void;
  onStartMistakeEdit: (entry: MistakeDraftEntry) => void;
  onChangeMistakeEdit: (patch: Partial<Pick<MistakeCardInlineEdit, 'original' | 'suggestion' | 'explanation'>>) => void;
  onApplyMistakeEdit: () => void;
  onCancelMistakeEdit: () => void;
  onRemoveMistake: (id: number) => void;
  onUndoMistake: (id: number) => void;
  onSaveMistakeCards: () => void;
  analysisMode: 'cards' | 'json';
  onSaveAnalysisCards: (next: unknown) => void;
  onSwitchAnalysisJson: (current: unknown) => void;
  onAnalysisDirtyChange: (dirty: boolean) => void;
  analysisLocked?: boolean;
  analysisLockedTexts?: Record<string, unknown>;
  trajectoryDraftDiscarded?: boolean;
  onRestoreTrajectory?: () => void;
}) {
  const isCardMistakes = section.key === 'mistakes' && canEditMistakeCards(value);
  const analysisKind = analysisEditorKind(section.key, value);
  const isCardAnalysis = analysisKind !== null;
  const showAnalysisCards = editing && isCardAnalysis && analysisMode === 'cards';
  const isCriteriaSection = section.key === 'criteria';
  const isTakeaways = section.key === 'key-takeaways';
  const isLineTakeaways = isTakeaways && canEditTakeawayLines(value);
  const showTakeawayLines = editing && isTakeaways && takeawaysMode === 'lines';
  const takeawaysEmptied = showTakeawayLines ? takeawayLinesEmptied(value, takeawayLines) : { strengths: false, areas: false };
  const activeMistakeCount = mistakeEntries.filter((entry) => !entry.removed).length;
  return (
    <section id={`section-${section.key}`} className="grade-section" data-section={section.key}>
      <header className="section-header">
        <h2>{section.title}</h2>
        {isCriteriaSection ? (
          <span className="review-timer-pill">Overall dự kiến: {humanOverall != null ? `Band ${humanOverall}` : 'Chưa đủ 4 tiêu chí'}</span>
        ) : (
          <button className="btn-edit" type="button" onClick={onOpen}>✏ {section.string || isCardMistakes || isCardAnalysis || isLineTakeaways ? 'Sửa' : 'Sửa JSON'}</button>
        )}
      </header>
      {isCriteriaSection ? (
        <div id="criteria-band-pickers" style={{ marginBottom: '0.875rem' }}>
          <CriterionBandPickers
            criterionBands={criterionBands}
            disabled={criteriaJsonDirty}
            onChange={onChangeCriterionBand}
          />
          {showCriterionText ? (
            <CriterionTextFields
              criteriaFeedback={criteriaFeedback}
              disabled={criteriaJsonDirty}
              onChange={onChangeCriterionText}
            />
          ) : null}
          {criteriaJsonDirty ? (
            <p className="aw-subtitle text-xs" style={{ marginTop: '0.5rem' }} role="status">Lưu hoặc huỷ phần JSON đang sửa trước</p>
          ) : null}
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '0.625rem' }}>
            <button className="btn-edit" type="button" onClick={onOpen}>✏ Sửa JSON</button>
          </div>
        </div>
      ) : null}
      {trajectoryDraftDiscarded ? (
        <div className="aw-alert aw-alert--warn" role="alert">
          <p>{TRAJECTORY_DRAFT_DISCARD_WARNING}</p>
          <button type="button" className="btn" onClick={onRestoreTrajectory}>Bỏ phần sửa chữ</button>
        </div>
      ) : null}
      {!editing ? <RenderedFeedback sectionKey={section.key} value={value} /> : null}
      {editing ? (
        <div className={(section.key === 'mistakes' && mistakesMode === 'cards') || showAnalysisCards || showTakeawayLines ? 'section-edit mistake-cards-editor' : 'section-edit'} id={`edit-${section.key}`}>
          {showAnalysisCards && analysisKind === 'form' ? (
            <AnalysisFormEditor
              sectionKey={section.key}
              value={value}
              onSave={onSaveAnalysisCards}
              onCancel={onCancel}
              onSwitchJson={onSwitchAnalysisJson}
              onDirtyChange={onAnalysisDirtyChange}
              locked={analysisLocked}
              lockedTexts={analysisLockedTexts}
            />
          ) : showAnalysisCards ? (
            <AnalysisCardsEditor
              sectionKey={section.key}
              value={value}
              onSave={onSaveAnalysisCards}
              onCancel={onCancel}
              onSwitchJson={onSwitchAnalysisJson}
              onDirtyChange={onAnalysisDirtyChange}
            />
          ) : section.key === 'mistakes' && mistakesMode === 'cards' ? (
            <>
              <div className="mistake-edit-toolbar">
                <span className="mistake-edit-count">Đang giữ {activeMistakeCount}/{mistakeEntries.length} lỗi</span>
                <button type="button" className="mistake-json-link" onClick={onSwitchMistakesJson}>Sửa JSON</button>
              </div>
              <div className="mistake-edit-list">
                {mistakeEntries.map((entry) => {
                  if (entry.removed) {
                    const snippet = String(entry.data.original || '').trim();
                    return (
                      <div className="mistake-edit-undo" key={entry.id}>
                        <span>Đã bỏ lỗi{snippet ? `: "${snippet}"` : ''}</span>
                        <button type="button" className="btn" onClick={() => onUndoMistake(entry.id)}>Hoàn tác</button>
                      </div>
                    );
                  }
                  const sevRaw = String(entry.data.severity || 'medium').toLowerCase();
                  const sev = sevRaw === 'high' || sevRaw === 'low' ? sevRaw : 'medium';
                  const isEditingCard = mistakeCardEdit?.id === entry.id;
                  return (
                    <article className={`mistake-card mistake-${sev} mistake-edit-card`} key={entry.id}>
                      <div className="mistake-edit-card__top">
                        <div className="mistake-header">
                          <span className="mistake-type-badge">{String(entry.data.type || entry.data.mistakeType || 'Other')}</span>
                          {entry.data.criterion ? <span className="mistake-criterion">{String(entry.data.criterion)}</span> : null}
                        </div>
                        {!isEditingCard ? (
                          <div className="mistake-edit-card__btns">
                            <button type="button" className="btn" onClick={() => onStartMistakeEdit(entry)}>Sửa</button>
                            <button type="button" className="btn btn-warn" onClick={() => onRemoveMistake(entry.id)}>Bỏ lỗi này</button>
                          </div>
                        ) : null}
                      </div>
                      {isEditingCard ? (
                        <div className="mistake-edit-fields">
                          <label className="mistake-edit-field">
                            <span>Câu gốc</span>
                            <textarea rows={2} value={mistakeCardEdit.original} onChange={(event) => onChangeMistakeEdit({ original: event.target.value })} />
                          </label>
                          <label className="mistake-edit-field">
                            <span>Câu sửa</span>
                            <textarea rows={2} value={mistakeCardEdit.suggestion} onChange={(event) => onChangeMistakeEdit({ suggestion: event.target.value })} />
                          </label>
                          <label className="mistake-edit-field">
                            <span>Giải thích</span>
                            <textarea rows={3} value={mistakeCardEdit.explanation} onChange={(event) => onChangeMistakeEdit({ explanation: event.target.value })} />
                          </label>
                          {mistakeCardEdit.error ? <p className="mistake-edit-card-error" role="alert">{mistakeCardEdit.error}</p> : null}
                          <div className="mistake-edit-card__btns">
                            <button type="button" className="btn btn-primary" onClick={onApplyMistakeEdit}>Xong</button>
                            <button type="button" className="btn" onClick={onCancelMistakeEdit}>Hủy</button>
                          </div>
                        </div>
                      ) : (
                        <>
                          <div className="mistake-diff">
                            <div className="mistake-original"><span className="diff-label">Gốc</span><code>{String(entry.data.original || '')}</code></div>
                            <div className="mistake-suggestion"><span className="diff-label">Sửa</span><code>{String(entry.data.suggestion || '')}</code></div>
                          </div>
                          {entry.data.explanation ? <p className="mistake-explanation">{String(entry.data.explanation)}</p> : null}
                          {entry.error ? <p className="mistake-edit-card-error" role="alert">{entry.error}</p> : null}
                        </>
                      )}
                    </article>
                  );
                })}
                {activeMistakeCount === 0 ? (
                  <p className="mistake-edit-empty">Không còn lỗi nào — bấm Lưu vào draft sẽ lưu danh sách rỗng.</p>
                ) : null}
              </div>
              <div className="edit-actions">
                <button className="btn btn-primary" type="button" onClick={onSaveMistakeCards}>Lưu vào draft</button>
                <button className="btn" type="button" onClick={onCancel}>Hủy</button>
                <span className="edit-error" role={editError ? 'alert' : undefined}>{editError}</span>
              </div>
            </>
          ) : showTakeawayLines ? (
            <>
              <div className="mistake-edit-toolbar">
                <span className="mistake-edit-count" id="hint-takeaway-lines">Mỗi dòng một ý, không cần gõ gạch đầu dòng</span>
                <button type="button" className="mistake-json-link" onClick={onSwitchTakeawaysJson}>Sửa JSON</button>
              </div>
              <div className="mistake-edit-fields">
                <label className="mistake-edit-field">
                  <span>Điểm mạnh (mỗi dòng một ý)</span>
                  <textarea
                    autoFocus
                    rows={5}
                    aria-describedby="hint-takeaway-lines"
                    value={takeawayLines.strengths}
                    onChange={(event) => onChangeTakeawayLines({ strengths: event.target.value })}
                  />
                </label>
                {takeawaysEmptied.strengths ? <p className="aw-subtitle text-xs" role="status">{TAKEAWAY_EMPTY_WARNING}</p> : null}
                <label className="mistake-edit-field">
                  <span>Cần cải thiện (mỗi dòng một ý)</span>
                  <textarea
                    rows={5}
                    aria-describedby="hint-takeaway-lines"
                    value={takeawayLines.areas}
                    onChange={(event) => onChangeTakeawayLines({ areas: event.target.value })}
                  />
                </label>
                {takeawaysEmptied.areas ? <p className="aw-subtitle text-xs" role="status">{TAKEAWAY_EMPTY_WARNING}</p> : null}
              </div>
              <div className="edit-actions">
                <button className="btn btn-primary" type="button" onClick={onSaveTakeawayLines}>Lưu vào draft</button>
                <button className="btn" type="button" onClick={onCancel}>Hủy</button>
                <span className="edit-error" role={editError ? 'alert' : undefined}>{editError}</span>
              </div>
            </>
          ) : (
            <>
              {isTakeaways && !isLineTakeaways ? <p className="aw-subtitle text-xs mb-2">Mục này có dạng dữ liệu khác thường nên chỉ sửa được bằng JSON.</p> : null}
              {section.hint ? <p id={`hint-${section.key}`} className="aw-subtitle text-xs mb-2">{section.hint}</p> : null}
              <textarea
                autoFocus
                aria-label={`${section.string ? 'Sửa' : 'Sửa JSON'}: ${section.title.replace(/^\S+\s/, '')}`}
                aria-describedby={section.hint ? `hint-${section.key}` : undefined}
                className={section.string ? 'text-edit' : 'json-edit'}
                rows={section.rows}
                value={editRaw}
                onChange={(event) => onRaw(event.target.value)}
              />
              <div className="edit-actions">
                <button className="btn btn-primary" type="button" onClick={onSave}>Lưu vào draft</button>
                <button className="btn" type="button" onClick={onCancel}>Hủy</button>
                <span className="edit-error" role={editError ? 'alert' : undefined}>{editError}</span>
              </div>
            </>
          )}
        </div>
      ) : null}
    </section>
  );
}

// onConfirm resolves to the backend's error message, or null once the regrade
// is queued (the parent then closes the dialog). A rejected regrade — e.g. 409
// when the version budget is full — keeps the dialog open with that message.
function RegradeModal({ currentLevel, onCancel, onConfirm }: { currentLevel: number; onCancel: () => void; onConfirm: (level: number) => Promise<string | null> }) {
  const [level, setLevel] = useState(currentLevel >= 1 && currentLevel <= 5 ? currentLevel : 3);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const selectRef = useRef<HTMLSelectElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { selectRef.current?.focus(); }, []);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') { event.preventDefault(); if (!pending) onCancel(); return; }
    if (event.key !== 'Tab') return;
    if (event.shiftKey && document.activeElement === selectRef.current) {
      event.preventDefault(); confirmRef.current?.focus();
    } else if (!event.shiftKey && document.activeElement === confirmRef.current) {
      event.preventDefault(); selectRef.current?.focus();
    }
  };
  const confirm = async () => {
    if (pending) return;
    setPending(true); setError('');
    const failure = await onConfirm(level);
    if (failure) { setError(failure); setPending(false); }
  };
  return (
    <div className={`av2-root ${styles.root} ${styles.modalBackdrop} regrade-modal-backdrop`} onMouseDown={(event) => { if (event.target === event.currentTarget && !pending) onCancel(); }}>
      <div className="regrade-modal" role="dialog" aria-modal="true" aria-labelledby="regrade-modal-title" onKeyDown={onKeyDown}>
        <h2 id="regrade-modal-title" className="regrade-modal__title">Chấm lại bằng AI</h2>
        <p className="regrade-modal__body">Xóa AI feedback hiện tại + chỉnh sửa thủ công của admin, giữ nguyên note giảng viên, tăng regrade_count.</p>
        <label className="regrade-modal__field-label" htmlFor="regrade-level-select">Cấp độ phân tích AI</label>
        <select ref={selectRef} id="regrade-level-select" className="regrade-modal__select" value={level} onChange={(event) => setLevel(Number(event.target.value))}>
          {REGRADE_LEVELS.map((item: any) => <option key={item.value} value={item.value}>{item.label}</option>)}
        </select>
        <p className="regrade-modal__hint">Mặc định = cấp hiện tại của bài (L{currentLevel}). L4–L5 chấm gắt hơn.</p>
        {error ? <p id="regrade-modal-error" className="aw-alert aw-alert--error" role="alert">{error}</p> : null}
        <div className="regrade-modal__actions">
          <button ref={cancelRef} className="btn" type="button" disabled={pending} onClick={onCancel}>{error ? 'Đóng' : 'Hủy'}</button>
          <button ref={confirmRef} className="btn btn-warn" type="button" disabled={pending} onClick={() => void confirm()}>{pending ? 'Đang gửi…' : 'Chấm lại'}</button>
        </div>
      </div>
    </div>
  );
}

function RatingPanel({ detail, onSave }: { detail: any; onSave: (rating: number, note: string) => Promise<void> }) {
  const initial = detail.grade_rating || {};
  const [rating, setRating] = useState(Number(initial.rating) || 0);
  const [note, setNote] = useState(initial.note || '');
  const [status, setStatus] = useState(initial.rated_at ? `Đã đánh giá ${formatDate(initial.rated_at)}` : '');
  const [saving, setSaving] = useState(false);
  if (!detail.feedback) return null;
  const save = async () => {
    if (!rating) { setStatus('Chọn 1–5 sao trước khi lưu.'); return; }
    if (saving) return;
    setSaving(true);
    try { await onSave(rating, note); setStatus(`✓ Đã lưu đánh giá`); }
    catch (caught) { setStatus(`Lỗi lưu: ${messageOf(caught)}`); }
    finally { setSaving(false); }
  };
  return (
    <section id="grade-rating-panel" className="grade-section" data-section="grade-rating">
      <header className="section-header"><h2>⭐ Đánh giá chất lượng chấm</h2></header>
      <div className="section-content">
        {/* The model that actually produced this grade (Claude primary may serve it, or fall back), not the configured one. */}
        <p className="meta-line">Model phụ trách: <span id="gr-model" className="tier-badge">{detail.feedback.model_used || '—'}</span></p>
        <div id="gr-stars" aria-label="Chất lượng chấm (1–5 sao)">
          {[1, 2, 3, 4, 5].map((value) => <button key={value} className="gr-star" type="button" aria-label={`${value} sao`} aria-pressed={rating === value} onClick={() => setRating(value)}>{value <= rating ? '★' : '☆'}</button>)}
        </div>
        <textarea id="gr-note" aria-label="Ghi chú đánh giá" rows={2} maxLength={2000} value={note} onChange={(event) => setNote(event.target.value)} placeholder="Ghi chú ngắn (tuỳ chọn): band lệch, lỗi bỏ sót, nhận xét hay…" />
        <div className="edit-actions"><button id="gr-save" className="btn btn-primary" type="button" disabled={saving} onClick={() => void save()}>💾 Lưu đánh giá</button><span id="gr-status" className="meta-line" role="status">{status}</span></div>
      </div>
    </section>
  );
}

function InstructorPanel({
  accountId,
  state,
  dirty,
  onDeliver,
  onRelease,
  onClaim,
  onRefresh,
  claimNeedsRefresh,
  claimMessage,
}: {
  accountId: string;
  state: InstructorState;
  dirty: boolean;
  onDeliver: (note: string) => Promise<void>;
  onRelease: () => Promise<void>;
  onClaim: () => Promise<void>;
  onRefresh: () => Promise<void>;
  claimNeedsRefresh: boolean;
  claimMessage: { tone: 'success' | 'warn' | 'error'; text: string } | null;
}) {
  const review = (state as any).review;
  const [note, setNote] = useState(review?.instructor_note || '');
  const [busy, setBusy] = useState(false);
  const noteInputRef = useRef<HTMLTextAreaElement | null>(null);
  if (state.kind === 'missing') return null;
  const mine = state.kind === 'mine';
  const delivered = state.kind === 'delivered';
  const locked = state.kind === 'locked';
  const queued = state.kind === 'queued';
  const title = delivered
    ? '✓ Đã giao cho học viên'
    : mine
      ? '🟢 Bạn đã nhận bài này'
      : locked
        ? '🔒 Bài đang được giáo viên khác chữa'
        : '⏳ Đang chờ giáo viên nhận';
  const meta = delivered
    ? `Đã trả ${relativeTime(review?.delivered_at)}`
    : mine
      ? `Đã nhận ${relativeTime(review?.claimed_at)}`
      : locked
        ? 'Không thể lưu cho tới khi giáo viên đang nhận trả lại hoặc giao bài.'
        : 'Nhận bài để bắt đầu chữa và trả cho học viên.';
  const run = async (action: () => Promise<void>) => {
    if (busy) return; setBusy(true); try { await action(); } finally { setBusy(false); }
  };
  return (
    <aside id="instructor-panel" className={`instructor-panel${locked ? ' locked' : ''}${delivered ? ' delivered' : ''}`}>
      <div className="instructor-panel-title" id="instructor-panel-title">{title}</div>
      <div className="instructor-panel-meta" id="instructor-panel-meta">{meta}</div>
      {claimMessage ? <p className={`instructor-panel-hint is-${claimMessage.tone}`} role={claimMessage.tone === 'error' ? 'alert' : 'status'}>{claimMessage.text}</p> : null}
      <textarea ref={noteInputRef} aria-label="Tin nhắn cho học viên (tùy chọn)" id="instructor-note-input" maxLength={1000} disabled={!mine} value={note} onChange={(event) => setNote(event.target.value)} placeholder="Tin nhắn cho học viên…" />
      <CommentBank accountId={accountId} scope="writing-message" value={note} maxLength={1000} disabled={!mine} textareaRef={noteInputRef} onInsert={setNote} />
      {queued ? (
        <div className="instructor-panel-actions">
          <button id="btn-instructor-claim" className="btn btn-primary" type="button" disabled={busy || claimNeedsRefresh} onClick={() => void run(onClaim)}>
            {busy ? 'Đang nhận bài…' : 'Nhận bài để chữa'}
          </button>
          {claimNeedsRefresh ? (
            <button className="btn" type="button" disabled={busy} onClick={() => void run(onRefresh)}>
              Đọc lại trạng thái
            </button>
          ) : null}
        </div>
      ) : null}
      {mine ? <div className="instructor-panel-actions"><button className="btn btn-primary" type="button" disabled={busy || dirty} title={dirty ? 'Lưu & duyệt feedback trước khi trả bài.' : ''} onClick={() => void run(() => onDeliver(note.trim()))}>✓ Trả bài cho học viên</button><button className="btn" type="button" disabled={busy} onClick={() => void run(onRelease)}>↩ Trả lại hàng đợi</button></div> : null}
      <p className="instructor-panel-hint">Lưu các chỉnh sửa bằng nút <strong>💾 Lưu &amp; duyệt</strong> trước khi trả bài.</p>
    </aside>
  );
}

type LearnerContextState =
  | { phase: 'idle' }
  | { phase: 'loading' }
  | { phase: 'error'; message: string }
  | { phase: 'ready'; data: Extract<LearnerWritingContextParsed, { ok: true }> };

function LearnerWritingContextPanel({
  detail,
  resolveLiveHref = liveHref,
  frameV2 = true,
}: {
  detail: any;
  resolveLiveHref?: (href: string | null) => string | null;
  frameV2?: boolean;
}) {
  const [state, setState] = useState<LearnerContextState>({ phase: 'idle' });
  const detailsRef = useRef<HTMLDetailsElement | null>(null);
  const autoOpenedRef = useRef(false);
  const inFlightRef = useRef(false);
  const loadedRef = useRef(false);
  const mountedRef = useRef(true);
  const reqEpochRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const visible = shouldShowLearnerWritingContext(detail);
  const learnerRef = learnerRefForDetail(detail);
  const attemptsPath = learnerWritingAttemptsPath(detail);
  const profileLink = learnerWritingProfileHref(learnerRef, { resolveLiveHref })
    // D-310: the profile page 404s while ADMIN_FRAME_V2 is off; search the old roster instead.
    ?? (frameV2 ? null : adminLearnerProfileHref(
      { code: detail?.student?.student_code, name: detail?.student?.full_name }, { frameV2: false }));

  const fetchContext = useCallback(async (manualRetry = false) => {
    if (!attemptsPath || inFlightRef.current || loadedRef.current) return;
    if (!manualRetry && autoOpenedRef.current) return;
    autoOpenedRef.current = true;
    inFlightRef.current = true;
    const reqId = ++reqEpochRef.current;
    setState({ phase: 'loading' });
    try {
      const payload = await window.api.get<unknown>(attemptsPath);
      if (!mountedRef.current || reqEpochRef.current !== reqId) return;
      const parsed = buildLearnerWritingContextView(payload, {
        currentEssayId: String(detail?.id ?? ''),
        currentSubmittedAt: detail?.created_at ?? detail?.submitted_at ?? null,
        learnerRef,
        resolveLiveHref,
      });
      inFlightRef.current = false;
      if (!parsed.ok) {
        setState({ phase: 'error', message: parsed.errorMessage });
        return;
      }
      loadedRef.current = true;
      setState({ phase: 'ready', data: parsed });
    } catch (caught) {
      if (!mountedRef.current || reqEpochRef.current !== reqId) return;
      inFlightRef.current = false;
      setState({ phase: 'error', message: `Chưa tải được bài trước: ${messageOf(caught)}` });
    }
  }, [attemptsPath, detail?.created_at, detail?.id, detail?.submitted_at, learnerRef, resolveLiveHref]);

  if (!visible) return null;

  const summaryNote =
    state.phase === 'loading'
      ? 'Đang tải…'
      : state.phase === 'error'
        ? 'Chưa tải được'
        : state.phase === 'ready'
          ? state.data.summaryText
          : 'Mở để xem tối đa 3 bài gần nhất và lỗi lặp';

  return (
    <details
      ref={detailsRef}
      id="learner-writing-context"
      className="learner-context-details"
      onToggle={(event) => {
        if (event.currentTarget.open) {
          void fetchContext();
        }
      }}
    >
      <summary
        className="learner-context-summary"
        onClick={() => {
          queueMicrotask(() => {
            if (detailsRef.current?.open) {
              void fetchContext();
            }
          });
        }}
      >
        <span className="learner-context-title">Bài trước của học viên này</span>
        <span className="learner-context-summary-note">{summaryNote}</span>
      </summary>
      <div className="learner-context-body">
        {profileLink ? (
          <div className="learner-context-head">
            <a className="learner-context-profile-link" href={profileLink}>Mở hồ sơ học viên</a>
          </div>
        ) : null}
        {state.phase === 'loading' ? (
          <p className="learner-context-note" role="status">Đang tải bài trước…</p>
        ) : state.phase === 'error' ? (
          <div className="learner-context-error" role="alert">
            <span>{state.message}</span>
            <button className="btn" type="button" onClick={() => void fetchContext(true)}>Thử lại</button>
          </div>
        ) : state.phase === 'ready' ? (
          <>
            {state.data.priorEssays.length === 0 ? (
              <p className="learner-context-empty">{state.data.emptyMessage}</p>
            ) : (
              <>
                <ul className="learner-context-list">
                  {state.data.priorEssays.map((row) => (
                    <li key={row.id} className="learner-context-item">
                      <span className="learner-context-date">{row.dateLabel}</span>
                      <span className="learner-context-task">{row.taskLabel}</span>
                      <span className="pill" data-state={row.state}>{row.stateLabel}</span>
                      {row.bandText ? <strong className="learner-context-band">{row.bandText}</strong> : null}
                      {row.openHref ? (
                        <a
                          className="learner-context-open-link"
                          href={row.openHref}
                          target="_blank"
                          rel="noopener"
                        >
                          Mở bài ↗
                        </a>
                      ) : null}
                    </li>
                  ))}
                </ul>
                {state.data.hasMore ? (
                  <p className="learner-context-note">
                    Đang hiển thị {state.data.priorEssays.length}/{state.data.totalPriorCount}+ bài trước trong 30 bài gần nhất.
                  </p>
                ) : null}
              </>
            )}
            {state.data.repeatedErrors.length > 0 ? (
              <div className="learner-context-repeated">
                <span className="learner-context-repeated-label">Lỗi lặp gần đây:</span>
                <div className="learner-context-repeated-list">
                  {state.data.repeatedErrors.map((err, idx) => (
                    <span key={`${err.mistakeType}:${err.criterion ?? ''}:${idx}`} className="learner-context-repeated-chip">
                      <span className="mistake-type-badge">{err.mistakeType}</span>
                      {err.criterion ? <span className="mistake-criterion">{err.criterion}</span> : null}
                      {err.count != null ? <span className="learner-context-error-count">×{err.count}</span> : null}
                    </span>
                  ))}
                </div>
              </div>
            ) : state.data.repeatedErrorsFailed ? (
              <p className="learner-context-note">Chưa đọc được lỗi lặp gần đây.</p>
            ) : null}
          </>
        ) : null}
      </div>
    </details>
  );
}

/** Confirm text plus, on their own lines, the learner's regrade reason and what delivering tells them. */
function withRegradeNote(text: string, request: any, delivering: boolean) {
  if (!request || typeof request !== 'object') return text;
  return (
    <>
      {text}
      <br />
      {`Yêu cầu chấm lại (${formatDate(request.created_at)}): ${request.reason || ''}`}
      {delivering ? <><br />Trả bài sẽ báo học viên là bài đã được chấm lại theo yêu cầu.</> : null}
    </>
  );
}

export function AdminWritingGradeBehavior({
  resolveLiveHref,
  frameV2 = true,
}: {
  resolveLiveHref?: (href: string | null) => string | null;
  /** ADMIN_FRAME_V2, read on the server (page.tsx) and passed down. */
  frameV2?: boolean;
} = {}) {
  const resolveHref = useMemo(
    () => resolveLiveHref ?? ((href: string | null) => liveHref(href, { frameV2 })),
    [resolveLiveHref, frameV2],
  );
  const admin = useAdminProfile();
  const params = useSearchParams();
  const essayId = params?.get('id') || params?.get('essay_id') || '';
  const requestKey = adminGradeRequestKey(admin.id, essayId);
  const [reloadToken, setReloadToken] = useState(0);
  const [ratingReloadEpoch, setRatingReloadEpoch] = useState(0);
  const [gradeState, setGradeState] = useState<KeyedGradeView>({ key: '', value: { phase: 'loading' } });
  const [tab, setTab] = useState<TabKey>('tongquan');
  const [editing, setEditingState] = useState<string | null>(null);
  const [editRaw, setEditRaw] = useState('');
  const [editInitialRaw, setEditInitialRaw] = useState('');
  const [editError, setEditError] = useState('');
  const [mistakesMode, setMistakesMode] = useState<'cards' | 'json'>('cards');
  const [mistakeEntries, setMistakeEntries] = useState<MistakeDraftEntry[]>([]);
  const [mistakeCardEdit, setMistakeCardEdit] = useState<MistakeCardInlineEdit | null>(null);
  const [analysisMode, setAnalysisMode] = useState<'cards' | 'json'>('cards');
  const [takeawaysMode, setTakeawaysMode] = useState<'lines' | 'json'>('json');
  const [takeawayLines, setTakeawayLines] = useState<TakeawayLines>({ strengths: '', areas: '' });
  const [analysisCardsDirty, setAnalysisCardsDirty] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [lastSaved, setLastSaved] = useState('');
  const [hideScores, setHideScores] = useState(false);
  const [regradeOpen, setRegradeOpen] = useState(false);
  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const instructorNoteEditRef = useRef<HTMLTextAreaElement | null>(null);
  const [reloading, setReloading] = useState(false);
  const [promptImage, setPromptImage] = useState('');
  const [reviewSeconds, setReviewSeconds] = useState(0);
  const mutationRef = useRef(new Set<string>());
  const saveIdentity = `${requestKey}:${reloadToken}`;
  const activeIdentity = useRef<string | null>(saveIdentity);
  activeIdentity.current = saveIdentity;
  useEffect(() => {
    activeIdentity.current = saveIdentity;
    return () => { activeIdentity.current = null; };
  }, [saveIdentity]);

  const setMessage = useCallback((tone: 'success' | 'warn' | 'error', message: string) => {
    setNotice({ tone, message }); notify(tone, message);
  }, []);
  // Text typed into an open section (text box, JSON, cards, form, takeaway
  // lines, instructor note) is not in workspace.feedback until "Lưu vào draft"
  // ("Lưu note" for the note). While there is any, everything that would drop
  // it (opening another section, leaving) or act on the feedback without it
  // (Lưu & duyệt, Lưu & bài kế, trả bài, copy, tải file, chấm lại) is refused
  // with a visible warning, and the open section is brought into view.
  // Updated every render below.
  const openEditGuardRef = useRef<{ editing: string | null; dirty: boolean }>({ editing: null, dirty: false });
  const [revealEdit, setRevealEdit] = useState<{ section: string; openCard?: boolean } | null>(null);
  const blockOnPendingEdit = useCallback(() => {
    const { editing: section, dirty: pending } = openEditGuardRef.current;
    if (!pending || !section) return false;
    setMessage('warn', section === 'instructor-note' ? NOTE_PENDING_WARNING : OPEN_EDIT_PENDING_WARNING);
    const sectionTab = section === 'instructor-note'
      ? 'baimau'
      : ADMIN_GRADE_SECTIONS.find((item: any) => item.key === section)?.tab;
    if (sectionTab) setTab(sectionTab as TabKey);
    setRevealEdit({ section });
    return true;
  }, [setMessage]);
  // Runs after the tab switch is on screen: a hidden panel cannot be focused.
  useEffect(() => {
    if (!revealEdit) return;
    const editor = document.querySelector(`#section-${revealEdit.section} .section-edit`);
    if (revealEdit.openCard) {
      // The open card holds the text; a missing field can be one it has no box for.
      const card = editor?.querySelector('.mistake-edit-fields');
      const empty = Array.from(card?.querySelectorAll('textarea') ?? []).find((box) => !box.value.trim());
      (empty ?? card)?.scrollIntoView?.({ block: 'center' });
      empty?.focus({ preventScroll: true });
      return;
    }
    const field = editor?.querySelector<HTMLElement>('textarea:not(:disabled), input:not(:disabled)')
      ?? editor?.querySelector<HTMLElement>('button:not(:disabled)');
    field?.scrollIntoView?.({ block: 'center' });
    field?.focus({ preventScroll: true });
  }, [revealEdit]);
  const editSwitchBlocked = useCallback((next: string) => {
    const guard = openEditGuardRef.current;
    if (!guard.editing || next === guard.editing) return false;
    return blockOnPendingEdit();
  }, [blockOnPendingEdit]);
  const setEditing = useCallback((next: SetStateAction<string | null>) => {
    if (typeof next === 'string' && editSwitchBlocked(next)) return;
    setEditingState(next);
  }, [editSwitchBlocked]);

  useEffect(() => {
    // The loading and error screens return before the per-render update below.
    openEditGuardRef.current = { editing: null, dirty: false };
    if (!requestKey || !essayId) {
      setGradeState({ key: requestKey, value: { phase: 'error', message: 'Chọn một bài trong hàng chờ Writing để mở workspace chấm bài.' } });
      return;
    }
    let dead = false;
    setGradeState({ key: requestKey, value: { phase: 'loading' } });
    setEditing(null); setEditInitialRaw(''); setNotice(null); setLastSaved(''); setConfirmAction(null); setConfirmBusy(false); setReloading(false); setRegradeOpen(false);
    (async () => {
      const globalsReady = await whenGlobalReady(
        () => typeof window.api?.get === 'function' && Boolean(window.WritingRenderers),
        'window.api + WritingRenderers (admin writing grade)',
      );
      if (dead) return;
      if (!globalsReady) {
        setGradeState({ key: requestKey, value: { phase: 'error', message: 'Không tải được công cụ chấm bài. Vui lòng tải lại trang.' } });
        return;
      }
      try {
        const loaded = await fetchGradeWorkspace(essayId, admin.id);
        if (dead) return;
        const { detail } = loaded;
        const initialImage = detail.task_type === 'task1_academic'
          ? detail.prompt_image_url || detail.prompt_image_url_fallback || ''
          : '';
        setPromptImage(initialImage);
        setHideScores(Boolean(detail.hide_subbands));
        setReviewSeconds(
          typeof detail.review_active_seconds === 'number' ? detail.review_active_seconds : 0,
        );
        if (detail.track_review_timing && detail.status === 'graded') {
          void window.api
            .post(`/admin/writing/essays/${encodeURIComponent(essayId)}/review-start`, {})
            .catch((caught) => console.debug('[admin-writing-grade] review-start skipped', caught));
        }
        setGradeState({
          key: requestKey,
          value: { phase: 'ready', workspace: loaded },
        });
      } catch (caught) {
        if (!dead) setGradeState({ key: requestKey, value: { phase: 'error', message: messageOf(caught) } });
      }
    })();
    return () => { dead = true; };
  }, [admin.id, essayId, reloadToken, requestKey]);

  const view = selectKeyedAdminState(gradeState, requestKey) as GradeView;
  const workspace = view.phase === 'ready' ? view.workspace : null;
  const navigation = normalizeWritingNavigation(params ?? undefined);
  const returnHref = navigation.source === 'direct' ? writingNavigationHref('workspace', navigation) : writingNavigationHref('queue', navigation);

  const trackReviewTimer = Boolean(
    workspace
    && workspace.detail.track_review_timing
    && workspace.detail.status === 'graded',
  );
  useEffect(() => {
    if (!trackReviewTimer) return;
    const id = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') {
        setReviewSeconds((prev) => prev + 1);
      }
    }, 1000);
    return () => window.clearInterval(id);
  }, [trackReviewTimer]);

  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!workspace?.dirty && !openEditGuardRef.current.dirty) return;
      event.preventDefault(); event.returnValue = '';
    };
    return registerNavigationGuard(beforeUnload);
  }, [workspace?.dirty]);

  const updateWorkspace = useCallback((updater: (current: GradeWorkspace) => GradeWorkspace) => {
    setGradeState((current) => {
      if (current.key !== requestKey || current.value.phase !== 'ready') return current;
      return { key: current.key, value: { phase: 'ready', workspace: updater(current.value.workspace) } };
    });
  }, [requestKey]);

  const [claimNeedsRefresh, setClaimNeedsRefresh] = useState(false);
  const [claimMessage, setClaimMessage] = useState<{ tone: 'success' | 'warn' | 'error'; text: string } | null>(null);
  const claimLockRef = useRef(false);
  useEffect(() => {
    setClaimMessage(null);
    setClaimNeedsRefresh(false);
  }, [essayId]);
  const refreshInstructorReview = useCallback(async () => {
    const refreshed = await fetchInstructorReviewState(essayId, admin.id);
    updateWorkspace((current) => ({
      ...current,
      instructor: refreshed.instructor,
      instructorWarning: refreshed.instructorWarning,
    }));
    setClaimNeedsRefresh(false);
    return refreshed.instructor;
  }, [admin.id, essayId, updateWorkspace]);

  const runMutation = useCallback(async <T,>(name: string, action: () => Promise<T>): Promise<T> => {
    if (mutationRef.current.has(name)) throw new Error('Thao tác đang được xử lý.');
    mutationRef.current.add(name);
    try { return await action(); } finally { mutationRef.current.delete(name); }
  }, []);

  const saveAll = useCallback(async () => {
    if (!workspace || workspace.saveState || mutationRef.current.has('save') || mutationRef.current.has('reload')) return false;
    if (blockOnPendingEdit()) return false;
    const loadedFeedback = workspace.detail.feedback?.feedback_json;
    if (trajectoryTextLocked(workspace.feedback, loadedFeedback) && trajectoryTextEdited(workspace.feedback, loadedFeedback)) {
      setMessage('warn', TRAJECTORY_DRAFT_DISCARD_WARNING); return false;
    }
    const reviewKind = workspace.instructor.kind;
    const instructorWritable = reviewKind === 'missing' || reviewKind === 'mine';
    if (!adminGradeActionState(workspace.detail.status).canSave || !instructorWritable) {
      setMessage('error', `Không thể lưu bài ở trạng thái ${workspace.detail.status}.`); return false;
    }
    if (isBlindGradingIncomplete(workspace.detail, workspace.feedback)) {
      setMessage('error', 'Chế độ chấm mù: vui lòng nhập đủ 4 điểm tiêu chí (0–9) trước khi lưu.');
      return false;
    }
    let written = false;
    updateWorkspace((current) => ({ ...current, saveState: 'pending' }));
    try {
      const trackTiming = Boolean(
        workspace.detail.track_review_timing && workspace.detail.status === 'graded',
      );
      const activeSecs = Math.max(0, Math.min(86400, Math.round(reviewSeconds)));
      const feedbackBaseUrl = `/admin/writing/essays/${encodeURIComponent(essayId)}/feedback`;
      const query = new URLSearchParams();
      if (trackTiming) query.set('review_active_seconds', String(activeSecs));
      const rawBaseVersion = workspace.detail.current_version;
      const baseVersion = typeof rawBaseVersion === 'number'
        && Number.isSafeInteger(rawBaseVersion)
        && rawBaseVersion >= 1
        ? rawBaseVersion
        : null;
      if (baseVersion !== null) query.set('base_version', String(baseVersion));
      const rawBaseRevision =
        typeof workspace.detail.current_revision === 'string' && workspace.detail.current_revision.trim()
          ? workspace.detail.current_revision.trim()
          : workspace.detail.feedback?.source === 'composed'
            ? (typeof workspace.detail.feedback?.provenance?.edited_at === 'string' &&
                workspace.detail.feedback.provenance.edited_at.trim()) ||
              (typeof workspace.detail.feedback?.provenance?.mixed_at === 'string' &&
                workspace.detail.feedback.provenance.mixed_at.trim()) ||
              null
            : null;
      if (rawBaseRevision) query.set('base_revision', rawBaseRevision);
      const qs = query.toString();
      const feedbackUrl = qs ? `${feedbackBaseUrl}?${qs}` : feedbackBaseUrl;
      const detail = await runMutation('save', async () => {
        const patchResult = await window.api.patch<any>(feedbackUrl, workspace.feedback);
        written = true;
        const canonical = await window.api.get<any>(`/admin/writing/essays/${encodeURIComponent(essayId)}`);
        if (canonical?.id !== essayId || !canonical.feedback?.feedback_json) {
          throw new Error('Phản hồi tải lại bài không hợp lệ.');
        }
        const rawCanonicalVersion = canonical.current_version;
        const rawPatchVersion = patchResult?.current_version;
        const rawFeedbackVersion = canonical.feedback?.version;
        const nextVersion = typeof rawCanonicalVersion === 'number' && Number.isSafeInteger(rawCanonicalVersion) && rawCanonicalVersion >= 1
          ? rawCanonicalVersion
          : typeof rawPatchVersion === 'number' && Number.isSafeInteger(rawPatchVersion) && rawPatchVersion >= 1
            ? rawPatchVersion
            : rawFeedbackVersion;
        const hasCanonicalRevision = Object.prototype.hasOwnProperty.call(canonical, 'current_revision');
        const rawCanonicalRevision =
          typeof canonical.current_revision === 'string' && canonical.current_revision.trim()
            ? canonical.current_revision.trim()
            : null;
        const rawPatchRevision =
          typeof patchResult?.current_revision === 'string' && patchResult.current_revision.trim()
            ? patchResult.current_revision.trim()
            : null;
        const hasPatchRevision = Boolean(
          patchResult && typeof patchResult === 'object' && Object.prototype.hasOwnProperty.call(patchResult, 'current_revision'),
        );
        let merged = canonical;
        if (typeof nextVersion === 'number' && Number.isSafeInteger(nextVersion) && nextVersion >= 1 && merged.current_version !== nextVersion) {
          merged = { ...merged, current_version: nextVersion };
        }
        if (hasCanonicalRevision) {
          if (merged.current_revision !== rawCanonicalRevision) {
            merged = { ...merged, current_revision: rawCanonicalRevision };
          }
        } else if (hasPatchRevision) {
          merged = { ...merged, current_revision: rawPatchRevision };
        }
        return merged;
      });
      if (activeIdentity.current !== saveIdentity) return false;
      // The save response is an acknowledgement, not the canonical feedback.
      // Read back the derived overall, trajectory and status before proceeding.
      if (typeof detail.review_active_seconds === 'number') {
        setReviewSeconds(detail.review_active_seconds);
      }
      // Rendered at once: Lưu & bài kế leaves right after this, and the leave
      // guard must already see the draft as saved.
      flushSync(() => updateWorkspace((current) => ({ ...current, detail, feedback: { ...detail.feedback.feedback_json }, dirty: false, saveState: undefined, staleConflict: false })));
      setLastSaved(`Lưu lúc ${new Date().toLocaleTimeString()}`);
      setMessage('success', 'Đã lưu chỉnh sửa.'); return true;
    } catch (caught) {
      if (activeIdentity.current !== saveIdentity) return false;
      if (!written && isStaleVersionConflict(caught)) {
        updateWorkspace((current) => ({ ...current, saveState: undefined, staleConflict: true }));
        setMessage(
          'warn',
          caught.detail?.message
            || 'Bài viết đã có bản nhận xét mới hơn ở tab hoặc phiên khác. Vui lòng tải lại bài trước khi lưu.',
        );
        return false;
      }
      updateWorkspace((current) => ({ ...current, saveState: written ? 'refresh-failed' : undefined }));
      setMessage('error', written
        ? `Đã lưu, nhưng chưa tải lại được kết quả. Tải lại kết quả trước khi tiếp tục: ${messageOf(caught)}`
        : `Save failed: ${messageOf(caught)}`);
      return false;
    }
  }, [blockOnPendingEdit, essayId, reviewSeconds, runMutation, saveIdentity, setMessage, updateWorkspace, workspace]);

  const reloadLatestEssay = useCallback(async () => {
    if (!essayId || mutationRef.current.has('reload') || mutationRef.current.has('save')) return;
    setReloading(true);
    try {
      const loaded = await runMutation('reload', async () => {
        const result = await fetchGradeWorkspace(essayId, admin.id);
        if (result.detail?.id !== essayId || !result.detail.feedback?.feedback_json) {
          throw new Error('Phản hồi tải lại bài không hợp lệ.');
        }
        return result;
      });
      if (activeIdentity.current !== saveIdentity) return;
      const nextImage = loaded.detail.task_type === 'task1_academic'
        ? loaded.detail.prompt_image_url || loaded.detail.prompt_image_url_fallback || ''
        : '';
      setPromptImage(nextImage);
      setHideScores(Boolean(loaded.detail.hide_subbands));
      setReviewSeconds(
        typeof loaded.detail.review_active_seconds === 'number' ? loaded.detail.review_active_seconds : 0,
      );
      setEditing(null);
      setEditRaw('');
      setEditInitialRaw('');
      setEditError('');
      setMistakeEntries([]);
      setMistakeCardEdit(null);
      setLastSaved('');
      setRatingReloadEpoch((value) => value + 1);
      setGradeState({ key: requestKey, value: { phase: 'ready', workspace: loaded } });
      setMessage('success', 'Đã tải lại bản nhận xét mới nhất.');
    } catch (caught) {
      if (activeIdentity.current !== saveIdentity) return;
      setMessage('error', `Không tải lại được bài: ${messageOf(caught)}`);
    } finally {
      if (activeIdentity.current === saveIdentity) {
        setReloading(false);
      }
    }
  }, [admin.id, essayId, requestKey, runMutation, saveIdentity, setMessage]);

  if (!requestKey || view.phase === 'loading') return <AdminWritingGradeLoading />;
  if (view.phase === 'error') return <ErrorState message={view.message} returnHref={returnHref} />;

  const { detail, feedback, dirty, instructor, instructorWarning } = view.workspace;
  const baseActions = adminGradeActionState(detail.status);
  const instructorWritable = instructor.kind === 'missing' || instructor.kind === 'mine';
  const saveBlocked = Boolean(view.workspace.saveState) || reloading;
  const actions = { ...baseActions, canSave: baseActions.canSave && instructorWritable && !saveBlocked, canDeliver: baseActions.canDeliver && !saveBlocked };
  const sectionKeyMap = window.WritingRenderers?.SECTION_KEYS || {};
  const queue = navigation.source === 'queue' ? readAdminGradeQueue(sessionStorage.getItem(QUEUE_KEY), essayId, {
    accountId: admin.id, contextKey: writingQueueSearch(navigation.queue),
  }) : null;

  const openEditor = (section: any) => {
    // Re-opening the same section would rebuild it from the workspace and
    // drop the open edits too, so any pending edit blocks here.
    if (blockOnPendingEdit()) return;
    const value = feedback[sectionKeyMap[section.key]];
    setEditing(section.key); setEditError('');
    setMistakeCardEdit(null);
    if (section.key === 'mistakes' && canEditMistakeCards(value)) {
      setMistakesMode('cards');
      setMistakeEntries((value as unknown[]).map((entry, idx) => ({
        id: idx + 1,
        originalIndex: idx,
        removed: false,
        data: entry && typeof entry === 'object' && !Array.isArray(entry)
          ? { ...(entry as Record<string, unknown>) }
          : {},
      })));
      return;
    }
    if (analysisEditorKind(section.key, value) !== null) {
      setAnalysisMode('cards');
      setMistakeEntries([]);
      return;
    }
    setAnalysisMode('json');
    setMistakesMode('json');
    setMistakeEntries([]);
    const initialRaw = section.string ? String(value ?? '') : value == null ? '' : JSON.stringify(value, null, 2);
    setEditInitialRaw(initialRaw);
    setEditRaw(initialRaw);
    // Key takeaways: two line boxes when the value survives the round trip,
    // otherwise the JSON editor above stays as the only way in.
    const lineTakeaways = section.key === 'key-takeaways' && canEditTakeawayLines(value);
    setTakeawaysMode(lineTakeaways ? 'lines' : 'json');
    if (lineTakeaways) setTakeawayLines(takeawaysToLines(value));
  };
  const closeMistakeEditor = () => {
    setEditing(null);
    setEditInitialRaw('');
    setEditError('');
    setMistakeEntries([]);
    setMistakeCardEdit(null);
  };
  const applyActiveMistakeInlineEdit = (): MistakeDraftEntry[] | null => {
    if (!mistakeCardEdit) return mistakeEntries;
    const idx = mistakeEntries.findIndex((entry) => entry.id === mistakeCardEdit.id && !entry.removed);
    if (idx < 0) {
      setMistakeCardEdit(null);
      return mistakeEntries;
    }
    const result = updateMistakeEntry([mistakeEntries[idx].data], 0, {
      original: mistakeCardEdit.original,
      suggestion: mistakeCardEdit.suggestion,
      explanation: mistakeCardEdit.explanation,
    });
    if (!result.ok) {
      setMistakeCardEdit((current) => (current ? { ...current, error: result.error } : current));
      setEditError(result.error);
      return null;
    }
    const updated = mistakeEntries.map((entry, entryIdx) => (
      entryIdx === idx ? { ...entry, data: result.items[0], error: undefined } : entry
    ));
    setMistakeEntries(updated);
    setMistakeCardEdit(null);
    setEditError('');
    return updated;
  };
  const saveMistakeCardsDraft = () => {
    const resolvedEntries = applyActiveMistakeInlineEdit();
    if (!resolvedEntries) return;
    let firstError = '';
    const validatedEntries = resolvedEntries.map((entry) => {
      if (entry.removed) return entry;
      const check = validateMistakeEntry(entry.data);
      if (!check.ok) {
        if (!firstError) firstError = check.error;
        return { ...entry, error: check.error };
      }
      return entry.error ? { ...entry, error: undefined } : entry;
    });
    if (firstError) {
      setMistakeEntries(validatedEntries);
      setEditError(firstError);
      return;
    }
    const nextMistakes = validatedEntries.filter((entry) => !entry.removed).map((entry) => entry.data);
    const removedIndexes = validatedEntries
      .filter((entry) => entry.removed && entry.originalIndex >= 0)
      .map((entry) => entry.originalIndex)
      .sort((a, b) => b - a);
    updateWorkspace((current) => {
      let nextSentenceRewrites = current.feedback.sentenceRewrites;
      if (Array.isArray(nextSentenceRewrites) && removedIndexes.length > 0) {
        for (const removedIdx of removedIndexes) {
          nextSentenceRewrites = shiftSentenceRewriteAddresses(nextSentenceRewrites, removedIdx);
        }
      }
      const nextFeedback: Record<string, unknown> = {
        ...current.feedback,
        [sectionKeyMap.mistakes]: nextMistakes,
      };
      if (Array.isArray(current.feedback.sentenceRewrites)) {
        nextFeedback.sentenceRewrites = nextSentenceRewrites;
      }
      return { ...current, dirty: true, feedback: nextFeedback };
    });
    closeMistakeEditor();
  };
  const switchMistakesToJson = () => {
    const resolvedEntries = applyActiveMistakeInlineEdit();
    if (!resolvedEntries) return;
    const activeItems = resolvedEntries
      .filter((entry) => !entry.removed)
      .map((entry) => entry.data);
    setMistakesMode('json');
    setMistakeCardEdit(null);
    setEditError('');
    // Same baseline rule as switchAnalysisToJson below.
    setEditInitialRaw(JSON.stringify(feedback[sectionKeyMap.mistakes], null, 2));
    setEditRaw(JSON.stringify(activeItems, null, 2));
  };
  const saveAnalysisCardsDraft = (section: any, next: unknown) => {
    updateWorkspace((current) => ({ ...current, dirty: true, feedback: { ...current.feedback, [sectionKeyMap[section.key]]: next } }));
    closeMistakeEditor();
  };
  const switchAnalysisToJson = (next: unknown) => {
    // The baseline is the section as it stands in the workspace, so card
    // edits carried into the textarea count as pending until "Lưu vào draft".
    const current = editing ? feedback[sectionKeyMap[editing]] : undefined;
    setAnalysisMode('json');
    setEditError('');
    setEditInitialRaw(current == null ? '' : JSON.stringify(current, null, 2));
    setEditRaw(JSON.stringify(next, null, 2));
  };
  // Boxes left as opened hand back the very same object (null stays null):
  // blind grading restores the unredacted prose only on an equal value.
  const saveTakeawayLinesDraft = () => {
    updateWorkspace((current) => ({
      ...current,
      dirty: true,
      feedback: {
        ...current.feedback,
        [sectionKeyMap['key-takeaways']]: applyTakeawayLines(current.feedback[sectionKeyMap['key-takeaways']], takeawayLines),
      },
    }));
    closeMistakeEditor();
  };
  const switchTakeawaysToJson = () => {
    const next = applyTakeawayLines(feedback[sectionKeyMap['key-takeaways']], takeawayLines);
    setTakeawaysMode('json');
    setEditError('');
    setEditRaw(next == null ? '' : JSON.stringify(next, null, 2));
  };
  const saveDraft = (section: any) => {
    const parsed = parseAdminGradeDraft(editRaw, Boolean(section.string));
    if (!parsed.ok) { setEditError(parsed.error || 'JSON không hợp lệ.'); return; }
    if (section.key === 'trajectory') {
      // The band-change lock holds in JSON too: new text in trend_explanation /
      // next_target would be rewritten by the server, so it is refused.
      const loadedFeedback = detail.feedback?.feedback_json;
      const nextFeedback = { ...feedback, [sectionKeyMap[section.key]]: parsed.value };
      if (trajectoryTextLocked(nextFeedback, loadedFeedback)
        && trajectoryTextEdited(nextFeedback, feedback)
        && trajectoryTextEdited(nextFeedback, loadedFeedback)) {
        setEditError(`${TRAJECTORY_TEXT_LOCK_MESSAGE} Không đổi được trend_explanation / next_target khi band đã đổi.`);
        return;
      }
    }
    updateWorkspace((current) => ({ ...current, dirty: true, feedback: { ...current.feedback, [sectionKeyMap[section.key]]: parsed.value } }));
    closeMistakeEditor();
  };
  const saveNote = async (note: string) => {
    try {
      await runMutation('note', () => window.api.patch(`/admin/writing/essays/${encodeURIComponent(essayId)}/instructor-note`, { instructor_note: note }));
      updateWorkspace((current) => ({ ...current, instructorNote: note })); setEditing(null); setMessage('success', 'Đã lưu note.');
    } catch (caught) {
      const message = `Lỗi lưu note: ${messageOf(caught)}`;
      setEditError(message);
      setMessage('error', message);
    }
  };
  const executeCopyFeedback = async () => {
    try {
      const data = await runMutation('copy', () => window.api.get<any>(`/admin/writing/essays/${encodeURIComponent(essayId)}/render`));
      if (navigator.clipboard && typeof ClipboardItem !== 'undefined') {
        await navigator.clipboard.write([new ClipboardItem({ 'text/html': new Blob([data.html], { type: 'text/html' }), 'text/plain': new Blob([data.plain_text], { type: 'text/plain' }) })]);
      } else await navigator.clipboard.writeText(data.plain_text);
      setMessage('success', '✓ Đã sao chép feedback.');
    } catch (caught) { setMessage('error', `Copy failed: ${messageOf(caught)}`); }
  };
  const copyFeedback = async () => {
    if (saveBlocked || blockOnPendingEdit()) return;
    if (dirty) { setConfirmAction({ kind: 'save-before', operation: 'copy' }); return; }
    await executeCopyFeedback();
  };
  const executeDownloadDocx = async () => {
    try {
      await runMutation('download', async () => {
        const sb: any = window.getSupabase();
        const sessionResult = await sb.auth.getSession();
        const token = sessionResult?.data?.session?.access_token;
        if (!token) throw new Error('Phiên đăng nhập đã hết hạn.');
        const response = await fetch(`${window.api.base}/admin/writing/essays/${encodeURIComponent(essayId)}/export.docx`, { headers: { Authorization: `Bearer ${token}` } });
        if (!response.ok) { let reason = `HTTP ${response.status}`; try { reason = (await response.json()).detail || reason; } catch {} throw new Error(reason); }
        const match = /filename="([^"]+)"/.exec(response.headers.get('Content-Disposition') || '');
        const url = URL.createObjectURL(await response.blob());
        const link = document.createElement('a'); link.href = url; link.download = match?.[1] || 'feedback.docx'; document.body.appendChild(link); link.click(); link.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      });
    } catch (caught) { setMessage('error', `Download failed: ${messageOf(caught)}`); }
  };
  const downloadDocx = async () => {
    if (saveBlocked || blockOnPendingEdit()) return;
    if (dirty) { setConfirmAction({ kind: 'save-before', operation: 'download' }); return; }
    await executeDownloadDocx();
  };
  const executeDeliver = async () => {
    if (workspace?.staleConflict) {
      setMessage('warn', STALE_DELIVER_WARNING);
      return;
    }
    const pendingReq = workspace?.detail?.pending_regrade_request;
    const regradeRequestId = pendingReq && typeof pendingReq === 'object' && typeof pendingReq.id === 'string' && pendingReq.id.trim() ? pendingReq.id.trim() : null;
    try {
      const payload: Record<string, unknown> = { method: 'google_docs_paste', hide_subbands: hideScores };
      if (regradeRequestId) payload.regrade_request_id = regradeRequestId;
      const result = await runMutation('deliver', () => window.api.post<any>(`/admin/writing/essays/${encodeURIComponent(essayId)}/mark-delivered`, payload));
      updateWorkspace((current) => ({
        ...current,
        detail: {
          ...current.detail,
          status: result.status,
          hide_subbands: hideScores,
          ...(result.regrade_request_closed ? { pending_regrade_request: null } : {}),
        },
      }));
      if (regradeRequestId && !result.regrade_request_closed) setMessage('warn', 'Đã trả bài cho học viên, nhưng yêu cầu chấm lại chưa đóng theo. Bạn kiểm tra ở trang Yêu cầu chấm lại.');
      else setMessage('success', 'Đã trả bài cho học viên.');
    } catch (caught) { setMessage('error', `Trả bài thất bại: ${messageOf(caught)}`); }
  };
  const deliver = () => {
    if (workspace?.staleConflict) {
      setMessage('warn', STALE_DELIVER_WARNING);
      return;
    }
    if (blockOnPendingEdit()) return;
    if (dirty) { setMessage('error', 'Có chỉnh sửa chưa lưu. Bấm Lưu & duyệt trước khi trả bài.'); return; }
    if (!actions.canDeliver) return;
    setConfirmAction({ kind: 'deliver' });
  };
  const executeRevoke = async () => {
    try {
      const result = await runMutation('revoke', () => window.api.post<any>(`/admin/writing/essays/${encodeURIComponent(essayId)}/revoke-delivery`, {}));
      updateWorkspace((current) => ({ ...current, detail: { ...current.detail, status: result.status } })); setMessage('success', 'Đã thu hồi bài.');
    } catch (caught) { setMessage('error', `Thu hồi thất bại: ${messageOf(caught)}`); }
  };
  const revoke = () => {
    if (!actions.canRevoke) return;
    setConfirmAction({ kind: 'revoke' });
  };
  const regrade = async (level: number): Promise<string | null> => {
    try {
      const result = await runMutation('regrade', () => window.api.post<any>(`/admin/writing/essays/${encodeURIComponent(essayId)}/regrade`, { analysis_level: level }));
      setRegradeOpen(false);
      setMessage('success', `Đã queue regrade #${result.regrade_count || ''} (L${result.analysis_level || level}).`);
      setReloadToken((value) => value + 1);
      return null;
    } catch (caught) { return messageOf(caught); }
  };
  const executeInstructorDeliver = async (note: string) => {
    if (view.workspace.staleConflict) {
      setMessage('warn', STALE_DELIVER_WARNING);
      return;
    }
    const review = (instructor as any).review;
    if (!review || dirty || saveBlocked) return;
    const pendingReq = workspace?.detail?.pending_regrade_request;
    const regradeRequestId = pendingReq && typeof pendingReq === 'object' && typeof pendingReq.id === 'string' && pendingReq.id.trim() ? pendingReq.id.trim() : null;
    try {
      const payload: Record<string, unknown> = { instructor_note: note || null };
      if (regradeRequestId) payload.regrade_request_id = regradeRequestId;
      const delivered = await runMutation('instructor-deliver', () => window.api.post<any>(`/admin/instructor/reviews/${encodeURIComponent(review.id)}/deliver`, payload));
      setClaimMessage(null);
      if (regradeRequestId && !delivered.regrade_request_closed) setMessage('warn', 'Đã trả bài, nhưng yêu cầu chấm lại chưa đóng theo. Bạn kiểm tra ở trang Yêu cầu chấm lại.');
      else setMessage('success', 'Đã trả bài. Học viên có thể xem bài.');
      setReloadToken((value) => value + 1);
    } catch (caught) {
      setMessage('error', `Lỗi trả bài: ${messageOf(caught)}`);
    }
  };
  const instructorDeliver = async (note: string) => {
    if (view.workspace.staleConflict) {
      setMessage('warn', STALE_DELIVER_WARNING);
      return;
    }
    const review = (instructor as any).review;
    if (!review || dirty || saveBlocked || blockOnPendingEdit()) return;
    setConfirmAction({ kind: 'instructor-deliver', note });
  };
  const executeInstructorRelease = async () => {
    const review = (instructor as any).review;
    if (!review) return;
    try {
      setClaimMessage(null);
      await runMutation('instructor-release', () => window.api.post(`/admin/instructor/reviews/${encodeURIComponent(review.id)}/release`, {}));
      window.location.href = writingNavigationHref('queue', { ...navigation, from: 'instructor' });
    } catch (caught) {
      setMessage('error', `Lỗi trả lại hàng đợi: ${messageOf(caught)}`);
    }
  };
  const instructorRefresh = async () => {
    if (claimLockRef.current) return;
    claimLockRef.current = true;
    try {
      const next = await refreshInstructorReview();
      if (next.kind === 'locked') {
        const msg = 'Giáo viên khác vừa nhận bài này.';
        setClaimMessage({ tone: 'warn', text: msg });
        setMessage('warn', msg);
      } else if (next.kind === 'mine') {
        const msg = 'Bạn đã nhận bài này.';
        setClaimMessage({ tone: 'success', text: msg });
        setMessage('success', msg);
      } else {
        setClaimMessage(null);
      }
    } catch (caught) {
      const msg = `Chưa đọc lại được trạng thái bài: ${messageOf(caught)}`;
      setClaimNeedsRefresh(true);
      setClaimMessage({ tone: 'error', text: msg });
      setMessage('error', msg);
    } finally {
      claimLockRef.current = false;
    }
  };
  const instructorClaim = async () => {
    const review = (instructor as any).review;
    if (!review || claimLockRef.current) return;
    claimLockRef.current = true;
    setClaimMessage(null);
    let claimError: unknown = null;
    try {
      await window.api.post(`/admin/instructor/reviews/${encodeURIComponent(review.id)}/claim`, {});
    } catch (caught) {
      claimError = caught;
    }
    try {
      const next = await refreshInstructorReview();
      if (claimError) {
        if (next.kind === 'locked') {
          const msg = 'Giáo viên khác vừa nhận bài này.';
          setClaimMessage({ tone: 'warn', text: msg });
          setMessage('warn', msg);
        } else if (next.kind === 'mine') {
          const msg = 'Bạn đã nhận bài này.';
          setClaimMessage({ tone: 'success', text: msg });
          setMessage('success', msg);
        } else if (next.kind === 'delivered') {
          const msg = 'Bài đã được giao cho học viên.';
          setClaimMessage({ tone: 'warn', text: msg });
          setMessage('warn', msg);
        } else {
          const msg = `Lỗi nhận bài: ${messageOf(claimError)}`;
          setClaimMessage({ tone: 'error', text: msg });
          setMessage('error', msg);
        }
      } else if (next.kind === 'mine') {
        const msg = 'Đã nhận bài để chữa.';
        setClaimMessage({ tone: 'success', text: msg });
        setMessage('success', msg);
      } else if (next.kind === 'locked') {
        const msg = 'Giáo viên khác vừa nhận bài này.';
        setClaimMessage({ tone: 'warn', text: msg });
        setMessage('warn', msg);
      }
    } catch (readCaught) {
      setClaimNeedsRefresh(true);
      const msg = claimError
        ? `Lỗi nhận bài (${messageOf(claimError)}) và chưa đọc lại được trạng thái (${messageOf(readCaught)}). Hãy bấm Đọc lại trạng thái trước khi thử lại.`
        : `Đã gửi lệnh nhận bài nhưng chưa đọc lại được trạng thái (${messageOf(readCaught)}). Hãy bấm Đọc lại trạng thái.`;
      setClaimMessage({ tone: 'error', text: msg });
      setMessage('error', msg);
    } finally {
      claimLockRef.current = false;
    }
  };
  const instructorRelease = async () => {
    const review = (instructor as any).review;
    if (!review || blockOnPendingEdit()) return;
    setConfirmAction({ kind: 'instructor-release' });
  };
  const handleConfirmAction = async () => {
    const action = confirmAction;
    if (!action || confirmBusy) return;
    if (action.kind === 'regrade-dirty') {
      setConfirmAction(null);
      setRegradeOpen(true);
      return;
    }
    const confirmIdentity = saveIdentity;
    setConfirmBusy(true);
    try {
      if (action.kind === 'save-before') {
        const saved = await saveAll();
        if (activeIdentity.current !== confirmIdentity) return;
        setConfirmAction(null);
        setConfirmBusy(false);
        if (!saved) return;
        if (action.operation === 'copy') await executeCopyFeedback();
        else await executeDownloadDocx();
        return;
      }
      if (action.kind === 'deliver') await executeDeliver();
      else if (action.kind === 'revoke') await executeRevoke();
      else if (action.kind === 'instructor-deliver') await executeInstructorDeliver(action.note);
      else if (action.kind === 'instructor-release') await executeInstructorRelease();
      else if (action.kind === 'reload-stale') await reloadLatestEssay();
    } finally {
      if (activeIdentity.current === confirmIdentity) {
        setConfirmBusy(false);
        setConfirmAction(null);
      }
    }
  };
  const saveNext = async () => {
    if (!await saveAll()) return;
    window.location.href = queue?.nextId
      ? writingNavigationHref('grade', { ...navigation, essayId: queue.nextId })
      : returnHref;
  };
  const onTabKey = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? ADMIN_GRADE_TABS.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + ADMIN_GRADE_TABS.length) % ADMIN_GRADE_TABS.length;
    setTab(ADMIN_GRADE_TABS[next].key as TabKey);
    document.querySelectorAll<HTMLButtonElement>('.grade-tabs [role="tab"]')[next]?.focus();
  };
  const student = detail.student || {};
  const blindActive = Boolean(detail.blind_grading_active);
  const humanOverall = computeIeltsOverallFromCriteria((feedback as any).criteriaFeedback);
  const criterionBands = extractCriterionBands((feedback as any).criteriaFeedback) as Record<string, string>;
  const band = blindActive ? humanOverall : (detail.feedback?.overall_band_score ?? feedback.overallBandScore);
  const bandLabel = blindActive
    ? (band != null ? `Band ${band} (chấm mù)` : 'Chấm mù — chờ nhập điểm')
    : (band != null ? `Band ${band}` : 'Band —');
  const tier = String(detail.grading_tier || 'standard').toLowerCase();
  const level = Number(detail.analysis_level) >= 1 && Number(detail.analysis_level) <= 5 ? Number(detail.analysis_level) : 3;

  const criteriaJsonDirty = editing === 'criteria' && editRaw !== editInitialRaw;
  const openMistakeData = mistakeEntries.find((entry) => entry.id === mistakeCardEdit?.id)?.data;
  const openMistakeCardChanged = mistakeCardEdit !== null && (['original', 'suggestion', 'explanation'] as const)
    .some((field) => mistakeCardEdit[field] !== String(openMistakeData?.[field] ?? ''));
  const hasOpenMistakeCardChanges =
    editing === 'mistakes'
    && mistakesMode === 'cards'
    && (
      openMistakeCardChanged
      || mistakeEntries.some((entry) => entry.removed)
      || JSON.stringify(mistakeEntries.map((entry) => entry.data))
        !== JSON.stringify(
          Array.isArray(feedback[sectionKeyMap.mistakes])
            ? feedback[sectionKeyMap.mistakes]
            : [],
        )
    );
  const analysisCardsOpen =
    editing !== null
    && analysisMode === 'cards'
    && analysisEditorKind(editing, feedback[sectionKeyMap[editing]]) !== null;
  // Pending edits of a card/form section in either mode: cards or form not
  // yet in the draft, or a JSON textarea that differs from the workspace section.
  const hasOpenAnalysisCardChanges = analysisCardsOpen
    ? analysisCardsDirty
    : editing !== null
      && (editing in ANALYSIS_CARD_SECTIONS || editing in ANALYSIS_FORM_SECTIONS)
      && editRaw !== editInitialRaw;
  const trajectoryLocked = trajectoryTextLocked(feedback, detail.feedback?.feedback_json);
  const trajectoryDraftDiscarded = trajectoryLocked && trajectoryTextEdited(feedback, detail.feedback?.feedback_json);
  const loadedTrajectory = (detail.feedback?.feedback_json as any)?.bandTrajectoryAnalysis;
  const takeawayLinesOpen = editing === 'key-takeaways' && takeawaysMode === 'lines';
  const hasOpenTakeawayLineChanges = takeawayLinesOpen
    && applyTakeawayLines(feedback[sectionKeyMap['key-takeaways']], takeawayLines) !== feedback[sectionKeyMap['key-takeaways']];
  const hasOpenTextEdit =
    editing !== null
    && !(editing === 'mistakes' && mistakesMode === 'cards')
    && !analysisCardsOpen
    && !takeawayLinesOpen
    && editRaw !== (editing === 'instructor-note' ? view.workspace.instructorNote : editInitialRaw);
  const hasPendingOpenEdit = hasOpenTextEdit || hasOpenMistakeCardChanges || hasOpenAnalysisCardChanges || hasOpenTakeawayLineChanges;
  const hasUncommittedEdits = dirty || hasPendingOpenEdit;
  // Opening another card first commits the open one (same checks as Xong), so
  // typed text is never dropped. A card opened only to look at is just closed:
  // an old card with a missing field must not hold the grader there.
  const startMistakeEdit = ({ id }: MistakeDraftEntry) => {
    const entries = openMistakeCardChanged ? applyActiveMistakeInlineEdit() : mistakeEntries;
    if (!entries) { setRevealEdit({ section: 'mistakes', openCard: true }); return; }
    const target = entries.find((entry) => entry.id === id);
    if (!target) return;
    setEditError('');
    setMistakeCardEdit({
      id,
      original: String(target.data.original ?? ''),
      suggestion: String(target.data.suggestion ?? ''),
      explanation: String(target.data.explanation ?? ''),
      error: '',
    });
  };
  openEditGuardRef.current = { editing, dirty: hasPendingOpenEdit };
  const setCriterionBand = (slot: string, value: string) => {
    if (!blindActive && criteriaJsonDirty) return;
    setEditing((current) => (current === 'criteria' ? null : current));
    updateWorkspace((current) => ({
      ...current,
      dirty: true,
      feedback: applyHumanCriterionBands(
        current.feedback,
        {
          ...extractCriterionBands((current.feedback as any).criteriaFeedback),
          [slot]: value,
        },
        { preserveOverall: !blindActive },
      ),
    }));
  };

  const setCriterionText = (slot: string, value: string) => {
    if (blindActive || criteriaJsonDirty) return;
    setEditing((current) => (current === 'criteria' ? null : current));
    updateWorkspace((current) => ({
      ...current,
      dirty: true,
      feedback: applyCriterionText(current.feedback, slot, value),
    }));
  };

  return (
    <div id="state-ready" className={`av2-root ${styles.root}`}>
      {notice ? <div id="alert-area" className={`aw-alert aw-alert--${notice.tone}`} role={notice.tone === 'error' ? 'alert' : 'status'}>{notice.message}</div> : null}
      {view.workspace.saveState === 'refresh-failed' ? <button className="btn" type="button" onClick={() => setReloadToken((value) => value + 1)}>Tải lại kết quả</button> : null}
      {view.workspace.staleConflict ? (
        <button
          id="btn-reload-stale"
          className="btn btn-warn"
          type="button"
          disabled={reloading}
          onClick={() => {
            if (hasUncommittedEdits) setConfirmAction({ kind: 'reload-stale' });
            else void reloadLatestEssay();
          }}
        >
          Tải lại bài
        </button>
      ) : null}
      <fieldset disabled={saveBlocked} className="grade-fieldset" style={{ border: 0, padding: 0, margin: 0, minWidth: 0, width: '100%', maxWidth: '100%' }} aria-busy={view.workspace.saveState === 'pending' || reloading}>
      <header className="grade-header">
        <div className="header-left"><a href="/admin/writing" className="back-link" target={navigation.embed ? '_top' : undefined}>← Writing Coach</a><div className="essay-meta min-w-0"><h1 id="header-student">{student.student_code ? `${student.student_code} — ` : ''}{student.full_name || ''}</h1><p className="meta-line"><span>{adminGradeTaskLabel(detail.task_type)} · {formatDate(detail.created_at)}</span><span className="separator">·</span><span id="status-pill" className="pill" data-status={detail.status}>{detail.status || '—'}</span><span className="separator">·</span><span id="band-score" className="band-score">{bandLabel}</span>{detail.is_manually_edited ? <><span className="separator">·</span><span className="badge-manual">✏ Đã sửa</span></> : null}{detail.regrade_count ? <><span className="separator">·</span><span className="badge-regraded">🔄 Đã chấm lại{detail.regrade_count > 1 ? ` (×${detail.regrade_count})` : ''}</span></> : null}{tier !== 'standard' ? <><span className="separator">·</span><span className={`tier-badge tier-${tier}`}>{tier[0].toUpperCase() + tier.slice(1)}</span></> : null}{detail.analysis_level ? <><span className="separator">·</span><span className="tier-badge">L{detail.analysis_level}</span></> : null}{trackReviewTimer || detail.review_minutes != null ? <><span className="separator">·</span><span id="review-duration-badge" className="review-timer-pill" title="Thời gian chấm bài">⏱ {trackReviewTimer ? formatReviewTimer(reviewSeconds) : formatReviewMinutesLabel(detail.review_active_seconds ?? Math.round(detail.review_minutes * 60))}</span></> : null}</p></div></div>
        <div className="header-actions">
          {navigation.source !== 'direct' ? <a id="btn-back-queue" className="btn" href={returnHref}>{navigation.source === 'instructor' ? '← Hàng chờ giảng viên' : '← Quay lại queue'}</a> : null}
          <button id="btn-save" className={`btn ${dirty ? 'btn-dirty' : 'btn-primary'}`} type="button" disabled={!actions.canSave} onClick={() => void saveAll()}>💾 Lưu &amp; duyệt{dirty ? ' *' : ''}</button>
          {navigation.source === 'queue' ? <button id="btn-save-next" className="btn btn-primary" type="button" disabled={!actions.canSave} onClick={() => void saveNext()}>💾 {queue?.nextId ? 'Lưu & bài kế' : 'Lưu & về queue'}</button> : null}
          <button
            id="btn-copy"
            className="btn"
            type="button"
            disabled={blindActive}
            title={blindActive ? 'Chế độ chấm mù: nhập đủ 4 điểm tiêu chí và lưu trước khi sao chép.' : undefined}
            onClick={() => void copyFeedback()}
          >📋 Sao chép</button>
          <button
            id="btn-download"
            className="btn"
            type="button"
            disabled={blindActive}
            title={blindActive ? 'Chế độ chấm mù: nhập đủ 4 điểm tiêu chí và lưu trước khi tải .docx.' : undefined}
            onClick={() => void downloadDocx()}
          >⬇ Tải .docx</button>
          <button id="btn-regrade" className="btn btn-warn" type="button" onClick={() => { if (blockOnPendingEdit()) return; if (dirty) setConfirmAction({ kind: 'regrade-dirty' }); else setRegradeOpen(true); }}>🔄 Chấm lại</button>
          <label id="hide-subbands-wrap" className="hide-subbands-toggle"><input type="checkbox" checked={hideScores} onChange={(event) => setHideScores(event.target.checked)} /> Ẩn điểm</label>
          {tier !== 'instructor' ? <button id="btn-deliver" className="btn btn-success" type="button" disabled={!actions.canDeliver} onClick={deliver}>✓ Trả bài cho học viên</button> : null}
          {actions.canRevoke ? <button id="btn-revoke" className="btn btn-warn" type="button" onClick={revoke}>↩ Thu hồi bài</button> : null}
          <span id="last-saved">{lastSaved}</span><span id="header-email" className="aw-header__email text-xs">{admin.email || ''}</span><ThemeButton />
        </div>
      </header>

      {instructorWarning ? <div id="instructor-context-warning" className="aw-alert aw-alert--warn" role="status">{instructorWarning}</div> : null}
      {detail.pending_regrade_request && typeof detail.pending_regrade_request === 'object' ? (
        <div id="pending-regrade-banner" className="aw-alert aw-alert--warn" role="status">
          <strong>Học viên yêu cầu chấm lại ({formatDate(detail.pending_regrade_request.created_at)}):</strong> {detail.pending_regrade_request.reason || ''}
        </div>
      ) : detail.pending_regrade_request_error === true ? (
        <div id="pending-regrade-error-banner" className="aw-alert aw-alert--warn" role="status">
          Chưa đọc được yêu cầu chấm lại. Bạn vẫn có thể chấm và trả bài bình thường.
        </div>
      ) : null}
      {blindActive ? (
        <section id="blind-grading-panel" className="blind-grading-panel" aria-label="Chế độ chấm mù bài thi thử">
          <div className="blind-grading-panel__head">
            <p><strong>Chế độ chấm mù (thi thử):</strong> Điểm máy đang ẩn cho tới khi bạn nhập đủ 4 tiêu chí và bấm Lưu &amp; duyệt.</p>
            <span className="review-timer-pill">Overall dự kiến: {humanOverall != null ? `Band ${humanOverall}` : 'Chưa đủ 4 tiêu chí'}</span>
          </div>
          <CriterionBandPickers
            criterionBands={criterionBands}
            onChange={setCriterionBand}
          />
        </section>
      ) : detail.sitting_id && detail.ai_original_bands ? (
        <details id="ai-original-compare" className="ai-compare-details">
          <summary>So sánh điểm AI gốc (chỉ xem sau khi đã lưu)</summary>
          <p>
            Overall AI: <strong>Band {detail.ai_original_bands.overall_band_score ?? '—'}</strong>
            {' · '}TR/TA: {detail.ai_original_bands.band_main_criterion ?? '—'}
            {' · '}CC: {detail.ai_original_bands.band_coherence_cohesion ?? '—'}
            {' · '}LR: {detail.ai_original_bands.band_lexical_resource ?? '—'}
            {' · '}GRA: {detail.ai_original_bands.band_grammatical_range ?? '—'}
          </p>
        </details>
      ) : null}

      <RatingPanel key={`rating:${detail.id}:${detail.current_version ?? detail.feedback?.version ?? ''}:${reloadToken}:${ratingReloadEpoch}`} detail={detail} onSave={async (rating, note) => { await runMutation('rating', () => window.api.post(`/admin/writing/essays/${encodeURIComponent(essayId)}/grade-rating`, { rating, note })); }} />
      <InstructorPanel
        key={`instructor:${(instructor as any).review?.id || detail.id}`}
        accountId={admin.id}
        state={instructor}
        dirty={dirty || saveBlocked}
        onDeliver={instructorDeliver}
        onRelease={instructorRelease}
        onClaim={instructorClaim}
        onRefresh={instructorRefresh}
        claimNeedsRefresh={claimNeedsRefresh}
        claimMessage={claimMessage}
      />
      <LearnerWritingContextPanel key={`learner-context:${detail.id}:${detail.student?.id ?? ''}`} detail={detail} resolveLiveHref={resolveHref} frameV2={frameV2} />

      <div className="grade-body">
        {!blindActive ? (
          <nav className="grade-tabs" role="tablist" aria-label="Section tabs">
            {ADMIN_GRADE_TABS.map((item: any, index: number) => <button key={item.key} id={`tab-${item.key}`} className={`tab-btn${tab === item.key ? ' is-active' : ''}`} role="tab" aria-selected={tab === item.key} aria-controls={`panel-${item.key}`} aria-label={item.label} type="button" onClick={() => setTab(item.key)} onKeyDown={(event) => onTabKey(event, index)}><span className="tab-icon">{item.icon}</span><span className="tab-label">{item.label}</span></button>)}
          </nav>
        ) : null}
        <main className="grade-content">
          <section id="section-essay" className="grade-section essay-section"><header className="section-header"><h2>📄 Bài viết gốc</h2></header><div id="prompt-box" className="aw-subtitle text-xs mb-2">{detail.prompt_text ? `📝 ${detail.prompt_text}` : ''}</div>{promptImage ? <img id="prompt-image" className="prompt-chart-img" role="button" tabIndex={0} src={promptImage} alt={`Hình đề Task 1: ${(detail.prompt_text || '').slice(0, 60)}`} aria-label="Xem ảnh đề bài Task 1 (phóng to)" onError={() => { const fallback = detail.prompt_image_url_fallback || ''; if (promptImage !== fallback) setPromptImage(fallback); else setPromptImage(''); }} onClick={() => window.AvImageLightbox?.open(promptImage, 'Hình đề Task 1')} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); window.AvImageLightbox?.open(promptImage, 'Hình đề Task 1'); } }} /> : detail.task_type === 'task1_academic' && detail.prompt_image_lookup_failed ? <p className="prompt-chart-failed" role="status">⚠ Không tải được hình đề Task 1 (lỗi ký URL). Tải lại trang để thử lại.</p> : null}<pre id="essay-text" className="essay-original">{detail.essay_text || '—'}</pre></section>

          {!blindActive ? ADMIN_GRADE_TABS.map((tabItem: any) => <div key={tabItem.key} id={`panel-${tabItem.key}`} className={`tab-panel${tab === tabItem.key ? ' is-active' : ''}`} role="tabpanel" aria-labelledby={`tab-${tabItem.key}`} hidden={tab !== tabItem.key}>
            {tabItem.key === 'baimau' ? <section id="section-instructor-note" className="grade-section" data-section="instructor-note"><header className="section-header"><h2>📝 Note giảng viên</h2><button className="btn-edit" type="button" onClick={() => { if (blockOnPendingEdit()) return; setEditing('instructor-note'); setEditRaw(view.workspace.instructorNote); setEditError(''); }}>✏ Sửa</button></header>{editing !== 'instructor-note' ? <div className="section-content" dangerouslySetInnerHTML={{ __html: window.WritingRenderers?.renderInstructorNote(view.workspace.instructorNote) || '' }} /> : <div className="section-edit"><textarea ref={instructorNoteEditRef} autoFocus aria-label="Sửa: Note giảng viên" className="text-edit" rows={6} maxLength={5000} value={editRaw} onChange={(event) => setEditRaw(event.target.value)} /><CommentBank accountId={admin.id} scope="writing-note" value={editRaw} maxLength={5000} disabled={saveBlocked} textareaRef={instructorNoteEditRef} onInsert={setEditRaw} /><div className="edit-actions"><button className="btn btn-primary" type="button" onClick={() => void saveNote(editRaw)}>Lưu note</button><button className="btn" type="button" onClick={() => setEditing(null)}>Hủy</button><span className="edit-error" role={editError ? 'alert' : undefined}>{editError}</span></div></div>}</section> : null}
            {ADMIN_GRADE_SECTIONS.filter((section: any) => section.tab === tabItem.key && !(section.key === 'counterargument' && (feedback.counterargumentAnalysis == null || (typeof feedback.counterargumentAnalysis === 'object' && Object.keys(feedback.counterargumentAnalysis as object).length === 0)))).map((section: any) => (
              <FeedbackSection
                key={section.key}
                section={section}
                value={feedback[sectionKeyMap[section.key]]}
                editing={editing === section.key}
                editRaw={editRaw}
                editError={editing === section.key ? editError : ''}
                mistakesMode={mistakesMode}
                mistakeEntries={mistakeEntries}
                mistakeCardEdit={mistakeCardEdit}
                criterionBands={criterionBands}
                criteriaFeedback={(feedback as any).criteriaFeedback}
                showCriterionText={!blindActive}
                humanOverall={humanOverall}
                criteriaJsonDirty={criteriaJsonDirty}
                onChangeCriterionBand={setCriterionBand}
                onChangeCriterionText={setCriterionText}
                onOpen={() => openEditor(section)}
                onRaw={setEditRaw}
                onSave={() => saveDraft(section)}
                onCancel={closeMistakeEditor}
                onSwitchMistakesJson={switchMistakesToJson}
                takeawaysMode={takeawaysMode}
                takeawayLines={takeawayLines}
                onChangeTakeawayLines={(patch) => setTakeawayLines((current) => ({ ...current, ...patch }))}
                onSaveTakeawayLines={saveTakeawayLinesDraft}
                onSwitchTakeawaysJson={switchTakeawaysToJson}
                onStartMistakeEdit={startMistakeEdit}
                onChangeMistakeEdit={(patch) => setMistakeCardEdit((current) => (current ? { ...current, ...patch, error: '' } : current))}
                onApplyMistakeEdit={() => { void applyActiveMistakeInlineEdit(); }}
                onCancelMistakeEdit={() => { setMistakeCardEdit(null); setEditError(''); }}
                onRemoveMistake={(id) => {
                  if (mistakeCardEdit?.id === id) setMistakeCardEdit(null);
                  setEditError('');
                  setMistakeEntries((current) => current.map((entry) => (entry.id === id ? { ...entry, removed: true, error: undefined } : entry)));
                }}
                onUndoMistake={(id) => {
                  setEditError('');
                  setMistakeEntries((current) => current.map((entry) => (entry.id === id ? { ...entry, removed: false, error: undefined } : entry)));
                }}
                onSaveMistakeCards={saveMistakeCardsDraft}
                analysisMode={analysisMode}
                onSaveAnalysisCards={(next) => saveAnalysisCardsDraft(section, next)}
                onSwitchAnalysisJson={switchAnalysisToJson}
                onAnalysisDirtyChange={setAnalysisCardsDirty}
                analysisLocked={section.key === 'trajectory' && trajectoryLocked}
                analysisLockedTexts={section.key === 'trajectory' && loadedTrajectory && typeof loadedTrajectory === 'object' ? loadedTrajectory : {}}
                trajectoryDraftDiscarded={section.key === 'trajectory' && trajectoryDraftDiscarded}
                onRestoreTrajectory={() => updateWorkspace((current) => ({
                  ...current,
                  feedback: restoreTrajectoryText(current.feedback, current.detail.feedback?.feedback_json) as typeof current.feedback,
                }))}
              />
            ))}
          </div>) : (
            <section id="blind-feedback-hidden-notice" className="grade-section" role="status">
              <p className="aw-subtitle text-xs">Nhận xét chi tiết và điểm AI đang được ẩn trong chế độ chấm mù. Sau khi nhập đủ 4 điểm tiêu chí và bấm Lưu &amp; duyệt, toàn bộ nhận xét sẽ mở lại.</p>
            </section>
          )}
        </main>
      </div>
      {regradeOpen ? <RegradeModal currentLevel={level} onCancel={() => setRegradeOpen(false)} onConfirm={regrade} /> : null}
      </fieldset>
      <ConfirmDialog
        open={confirmAction !== null}
        tone={confirmAction && (confirmAction.kind === 'revoke' || confirmAction.kind === 'instructor-release' || confirmAction.kind === 'regrade-dirty' || confirmAction.kind === 'reload-stale') ? 'warning' : 'default'}
        title={
          confirmAction?.kind === 'save-before'
            ? `Lưu thay đổi trước khi ${confirmAction.operation === 'copy' ? 'sao chép' : 'tải file'}?`
            : confirmAction?.kind === 'deliver'
              ? `Trả bài cho ${student.full_name || student.student_code || 'học viên'}?`
              : confirmAction?.kind === 'revoke'
                ? 'Thu hồi bài này khỏi học viên?'
                : confirmAction?.kind === 'instructor-deliver'
                  ? `Trả bài cho ${student.full_name || student.student_code || 'học viên'}?`
                  : confirmAction?.kind === 'instructor-release'
                    ? 'Trả bài này lại hàng đợi?'
                    : confirmAction?.kind === 'reload-stale'
                      ? 'Tải lại bản nhận xét mới nhất?'
                      : 'Tiếp tục chấm lại khi còn chỉnh sửa chưa lưu?'
        }
        body={
          confirmAction?.kind === 'save-before'
            ? 'Bạn có thay đổi chưa lưu. Hệ thống sẽ lưu & duyệt trước khi tiếp tục.'
            : confirmAction?.kind === 'deliver'
              ? withRegradeNote(`Học viên sẽ xem được kết quả bài viết này${hideScores ? ' (đang bật Ẩn điểm thành phần)' : ''}.`, detail.pending_regrade_request, true)
              : confirmAction?.kind === 'revoke'
                ? withRegradeNote('Học viên sẽ không còn thấy bài đã giao; feedback hiện tại được giữ nguyên.', detail.pending_regrade_request, false)
                : confirmAction?.kind === 'instructor-deliver'
                  ? withRegradeNote(confirmAction.note ? `Ghi chú gửi học viên: "${confirmAction.note}"` : 'Học viên sẽ xem được bài chấm này ngay sau khi trả bài.', detail.pending_regrade_request, true)
                  : confirmAction?.kind === 'instructor-release'
                    ? 'Chỉnh sửa chưa lưu sẽ mất và bài quay lại hàng chờ.'
                    : confirmAction?.kind === 'reload-stale'
                      ? 'Tải lại sẽ bỏ các chỉnh sửa chưa lưu ở tab hiện tại.'
                      : 'Regrade sẽ XÓA chỉnh sửa chưa lưu.'
        }
        confirmLabel={
          confirmAction?.kind === 'save-before'
            ? (confirmAction.operation === 'copy' ? 'Lưu & sao chép' : 'Lưu & tải file')
            : confirmAction?.kind === 'deliver'
              ? 'Trả bài'
              : confirmAction?.kind === 'revoke'
                ? 'Thu hồi bài'
                : confirmAction?.kind === 'instructor-deliver'
                  ? 'Trả bài cho học viên'
                  : confirmAction?.kind === 'instructor-release'
                    ? 'Trả lại hàng đợi'
                    : confirmAction?.kind === 'reload-stale'
                      ? 'Tải lại bài'
                      : 'Tiếp tục chấm lại'
        }
        busy={confirmBusy}
        onConfirm={() => void handleConfirmAction()}
        onCancel={() => { if (!confirmBusy) setConfirmAction(null); }}
      />
    </div>
  );
}
