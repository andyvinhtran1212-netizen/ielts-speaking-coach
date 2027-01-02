'use client';

// MOCKORG-0086 FR-141…FR-144 (G09-T32): "Tổ chức kỳ thi", three steps and a
// review. Every write goes to the API and the page then reads it back; the
// form keeps unsaved edits on screen when a save fails.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  AdminV2Dialog, AdminV2Header, AdminV2Page, Button, Notice, PageState, TextField, adminV2MessageOf as messageOf,
} from '@/components/admin/v2';
import { EXAM_MINUTES_ERROR, parseExamMinutes, pickerRowDetail, SHORT_PAPER_MINUTES_NOTE } from '@/lib/admin-mock-exams-model.mjs';
import { checkDueDateYear } from '@/lib/due-date-year';
import { getBrowserJsonAt, patchBrowserJsonAt, postBrowserJsonAt } from '@/lib/browser-api';
import {
  MODE_LABELS,
  SETUP_STEPS,
  SKILLS,
  SKILL_NAMES,
  audienceNote,
  audienceSummary,
  buildCreateBody,
  buildPatchBody,
  formFromExam,
  missingCopy,
  LISTENING_BUFFER_SECONDS,
  modeLine,
  newExamCode,
  normalizeAudience,
  normalizeOrgExamList,
  notReadyMissing,
  scheduleMissing,
  setupStep,
  toggleSkill,
  vnDateTime,
  vnLocalToIso,
} from '@/lib/mock-exam-org-model.mjs';
import type { components } from '@/types/api';
import type { ApiPostJson } from '@/lib/openapi-contract';

import { cx } from '@/components/ui/cx';
import styles from './mock-exam-org.module.css';

type OrgExam = import('@/lib/mock-exam-org-model.mjs').OrgExam;
type Form = import('@/lib/mock-exam-org-model.mjs').SetupForm;
type Audience = import('@/lib/mock-exam-org-model.mjs').Audience;
// The server supplies the default for refresh_cohorts when it is omitted.
type AudiencePatch = Partial<components['schemas']['AudiencePatch']>;
type StepId = import('@/lib/mock-exam-org-model.mjs').SetupStepId;
type ApiError = Error & { status?: number; code?: string | null; detail?: unknown };
type PickerKind = 'listening' | 'reading' | 'writing' | 'writing-task1' | 'writing-task2';
type SpeakingTopicRow = {
  id: string;
  title: string;
  part?: number;
  active_question_count?: number;
  required_question_count?: number;
  eligible?: boolean;
};
type PickerRow = { id: string; title?: string; test_id?: string; task_type?: string; test_type?: string | null; passage_count?: number | null; total_questions?: number | null; full_audio_duration_seconds?: number | null };
type Cohort = { id: string; name: string; is_active?: boolean };
type Student = { id: string; full_name: string; student_code?: string; user_id?: string | null };

const STEP_NOTE: Record<StepId, string> = { papers: 'Kỹ năng và đề', audience: 'Ai thi', mode: 'Ngày giờ', review: 'Lên lịch' };
const EXAMS_PATH = '/admin/mock-exams';
const AUDIENCE_PATH = '/admin/mock-exams/{exam_id}/audience';
const SCHEDULE_FIELDS = [
  'skills', 'exam_mode', 'listening_test_id', 'reading_test_id', 'writing_task1_prompt_id',
  'writing_task2_prompt_id', 'speaking_topic_set', 'starts_at', 'open_from', 'open_until',
];

function stepHref(examId: string | null, step: StepId) {
  return examId ? `/admin/mock-tests/${encodeURIComponent(examId)}/setup?step=${step}` : `/admin/mock-tests/new?step=${step}`;
}

function hhmm(date: Date) {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function PaperPicker({ kind, label, value, onChange, onResolved }: { kind: PickerKind; label: string; value: string; onChange: (value: string, row: PickerRow | null) => void; onResolved?: (row: PickerRow | null) => void }) {
  const [query, setQuery] = useState('');
  const [rows, setRows] = useState<PickerRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let dead = false;
    const timer = window.setTimeout(async () => {
      try {
        const params = new URLSearchParams({ kind, q: query.trim(), limit: '25', offset: '0' });
        const page = await window.api.get<{ items?: PickerRow[] }>(`/admin/mock-exams/picker?${params}`);
        if (dead) return;
        if (!page || !Array.isArray(page.items)) throw new Error('Kho đề trả về dữ liệu sai định dạng.');
        const loaded = page.items.filter((row) => row && typeof row.id === 'string');
        setRows(loaded);
        setError(null);
      } catch (caught) {
        if (!dead) setError(messageOf(caught));
      }
    }, query ? 250 : 0);
    return () => { dead = true; window.clearTimeout(timer); };
  }, [kind, query]);
  useEffect(() => {
    if (!onResolved) return;
    const hit = value ? rows.find((row) => row.id === value) || null : null;
    if (!value || hit) onResolved(hit);
  }, [onResolved, rows, value]);
  const known = rows.some((row) => row.id === value);
  return (
    <div className={cx(styles.row, styles.picker)}>
      <label className={styles.field}><span>Tìm đề {label}</span>
        <input type="search" value={query} maxLength={100} onChange={(event) => setQuery(event.target.value)} />
      </label>
      <label className={styles.field}><span>Đề {label} · chỉ hiện đề đã đăng</span>
        <select value={value} onChange={(event) => onChange(event.target.value, rows.find((row) => row.id === event.target.value) || null)}>
          <option value="">Chưa chọn</option>
          {value && !known && <option value={value}>Đề đã chọn</option>}
          {rows.map((row) => <option key={row.id} value={row.id}>{row.title || 'Đề chưa có tên'}{pickerRowDetail(row) ? ` · ${pickerRowDetail(row)}` : ''}</option>)}
        </select>
      </label>
      {error && <span className={styles.help} role="alert">Không tải được kho đề: {error}</span>}
    </div>
  );
}

const SPEAKING_PICKER_PAGE = 100;

/** Every topic of one Part: the server pages, so read until `total`. */
async function loadSpeakingTopics(part: 1 | 2 | 3): Promise<SpeakingTopicRow[]> {
  const rows: SpeakingTopicRow[] = [];
  for (;;) {
    const page = await window.api.get<{ items?: SpeakingTopicRow[]; total?: number }>(
      `/admin/mock-exams/picker?kind=speaking-part${part}&limit=${SPEAKING_PICKER_PAGE}&offset=${rows.length}`,
    );
    if (!page || !Array.isArray(page.items)) throw new Error('Kho chủ đề trả về dữ liệu sai định dạng.');
    rows.push(...page.items);
    if (page.items.length < SPEAKING_PICKER_PAGE || rows.length >= (page.total ?? rows.length)) return rows;
  }
}

function SpeakingPaperPicker({
  form,
  saved,
  hasSaved,
  lockReason,
  onChange,
}: {
  form: Form;
  saved: OrgExam['speakingPaper'];
  hasSaved: boolean;
  lockReason: 'has-sittings' | 'not-draft' | null;
  onChange: (patch: Partial<Pick<Form, 'speakingPart1Ids' | 'speakingPart2Id' | 'speakingPart3Id'>>) => void;
}) {
  const locked = Boolean(lockReason);
  const [p1Rows, setP1Rows] = useState<SpeakingTopicRow[]>([]);
  const [p2Rows, setP2Rows] = useState<SpeakingTopicRow[]>([]);
  const [p3Rows, setP3Rows] = useState<SpeakingTopicRow[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let dead = false;
    const load = async () => {
      try {
        const [r1, r2, r3] = await Promise.all([loadSpeakingTopics(1), loadSpeakingTopics(2), loadSpeakingTopics(3)]);
        if (dead) return;
        setP1Rows(r1);
        setP2Rows(r2);
        setP3Rows(r3);
        setLoaded(true);
        setError(null);
      } catch (caught) {
        if (!dead) setError(messageOf(caught));
      }
    };
    void load();
    return () => { dead = true; };
  }, []);

  const renderOptions = (rows: SpeakingTopicRow[], required: number, excludeIds: Set<string> = new Set()) => (
    rows.map((row) => {
      const count = row.active_question_count ?? 0;
      const req = row.required_question_count ?? required;
      const enough = row.eligible !== false && count >= req;
      const duplicated = excludeIds.has(row.id);
      const label = enough
        ? `${row.title} (${count} câu)`
        : `${row.title} — có ${count} trên ${req} câu`;
      return (
        <option key={row.id} value={row.id} disabled={!enough || duplicated}>
          {label}
        </option>
      );
    })
  );

  // A saved topic may since have been turned off: keep it visible, never as "Chưa chọn".
  const savedTitles = new Map<string, string>([
    ...(saved?.part1Ids ?? []).map((id, i): [string, string] => [id, saved?.part1Titles[i] ?? '']),
    [saved?.part2Id ?? '', saved?.part2Title ?? ''],
    [saved?.part3Id ?? '', saved?.part3Title ?? ''],
  ]);
  const missingOption = (rows: SpeakingTopicRow[], value: string) => (
    value && !rows.some((row) => row.id === value)
      ? <option value={value}>{savedTitles.get(value) || 'Chủ đề đã chọn'}{loaded ? ' (đang tắt trong kho)' : ''}</option>
      : null
  );

  const emptyNotice = (rows: SpeakingTopicRow[], part: 1 | 2 | 3, required: number) => {
    if (!loaded) return null;
    const hasEnough = rows.some((row) => (row.eligible !== false) && (row.active_question_count ?? 0) >= required);
    if (hasEnough) return null;
    return (
      <span className={styles.help}>
        Chưa có chủ đề nào đủ câu cho phần này (cần {required} câu).{' '}
        <a href={`/admin/speaking/topics?part=${part}`}>Mở kho chủ đề Part {part}</a>
      </span>
    );
  };

  const p1Ids = Array.isArray(form.speakingPart1Ids) ? form.speakingPart1Ids : ['', '', ''];
  const handleP2Change = (nextP2Id: string) => {
    const patch: Partial<Pick<Form, 'speakingPart2Id' | 'speakingPart3Id'>> = { speakingPart2Id: nextP2Id };
    const picked = p2Rows.find((r) => r.id === nextP2Id);
    if (picked) {
      const currentP3 = p3Rows.find((r) => r.id === form.speakingPart3Id);
      const prevP2 = p2Rows.find((r) => r.id === form.speakingPart2Id);
      const shouldPrefill = !form.speakingPart3Id || (
        currentP3 && prevP2 && currentP3.title.trim().toLowerCase() === prevP2.title.trim().toLowerCase()
      );
      if (shouldPrefill) {
        const matchingP3 = p3Rows.find(
          (r) => r.title.trim().toLowerCase() === picked.title.trim().toLowerCase()
            && r.eligible !== false
            && (r.active_question_count ?? 0) >= 5,
        );
        if (matchingP3) patch.speakingPart3Id = matchingP3.id;
      }
    }
    onChange(patch);
  };

  return (
    <div className={styles.section} data-speaking-paper-picker="">
      <p className={styles.help}>
        <strong>Speaking</strong> · Chủ đề lấy từ kho luyện chung, học viên có thể đã luyện câu này.
        {lockReason === 'has-sittings'
          ? ' Kỳ thi đã có người thi nên không đổi được đề Speaking ở đây.'
          : lockReason === 'not-draft'
            ? ' Kỳ thi không còn là bản nháp nên không đổi được đề Speaking ở đây.'
            : ''}
      </p>
      {hasSaved && !lockReason && (
        <p className={styles.help}>
          Đề giữ câu hỏi của lần đổi chủ đề gần nhất. Sửa câu trong kho thì đề này chưa đổi. Khi bạn đổi bất kỳ chủ đề nào rồi lưu, cả ba phần sẽ lấy câu mới nhất. Muốn giữ chủ đề cũ, chọn chủ đề khác và lưu, rồi chọn lại và lưu lần nữa.
        </p>
      )}
      {error && <span className={styles.help} role="alert">Không tải được kho chủ đề Speaking: {error}</span>}
      {[0, 1, 2].map((idx) => {
        const otherSelected = new Set(p1Ids.filter((id, i) => i !== idx && Boolean(id)));
        return (
          <label key={idx} className={styles.field}>
            <span>Speaking Part 1 · chủ đề {idx + 1} (cần 3 câu)</span>
            <select
              value={p1Ids[idx] || ''}
              disabled={locked}
              onChange={(event) => {
                const next = [...p1Ids];
                next[idx] = event.target.value;
                onChange({ speakingPart1Ids: next });
              }}
            >
              <option value="">Chưa chọn</option>
              {missingOption(p1Rows, p1Ids[idx] || '')}
              {renderOptions(p1Rows, 3, otherSelected)}
            </select>
          </label>
        );
      })}
      {emptyNotice(p1Rows, 1, 3)}
      <label className={styles.field}>
        <span>Speaking Part 2 (cần 1 câu)</span>
        <select
          value={form.speakingPart2Id || ''}
          disabled={locked}
          onChange={(event) => handleP2Change(event.target.value)}
        >
          <option value="">Chưa chọn</option>
          {missingOption(p2Rows, form.speakingPart2Id)}
          {renderOptions(p2Rows, 1)}
        </select>
      </label>
      {emptyNotice(p2Rows, 2, 1)}
      <label className={styles.field}>
        <span>Speaking Part 3 (cần 5 câu)</span>
        <select
          value={form.speakingPart3Id || ''}
          disabled={locked}
          onChange={(event) => onChange({ speakingPart3Id: event.target.value })}
        >
          <option value="">Chưa chọn</option>
          {missingOption(p3Rows, form.speakingPart3Id)}
          {renderOptions(p3Rows, 5)}
        </select>
      </label>
      {emptyNotice(p3Rows, 3, 5)}
    </div>
  );
}

export function MockExamSetup({ examId: initialId }: { examId: string | null }) {
  const examId = useRef(initialId);
  const [exam, setExam] = useState<OrgExam | null>(null);
  const [form, setForm] = useState<Form>(() => formFromExam(null));
  const [audience, setAudience] = useState<Audience | null>(null);
  // Audio length of a Listening paper picked but not saved yet (FR-143 N).
  const [pickedAudio, setPickedAudio] = useState<{ id: string; seconds: number } | null>(null);
  const [pickedReading, setPickedReading] = useState<PickerRow | null>(null);
  const [step, setStep] = useState<StepId>(() => (typeof window === 'undefined' ? 'papers' : setupStep(new URL(window.location.href).searchParams.get('step')) as StepId));
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'missing' | 'not-draft' | 'error'>(initialId ? 'loading' : 'ready');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [disabled, setDisabled] = useState(false);
  // The last audience read failed: the list on screen (if any) is not current
  // and must never be taken for an empty one (CR #2640).
  const [audienceError, setAudienceError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const saveInProgress = useRef(false);
  const [audienceBusy, setAudienceBusy] = useState(false);
  const audienceInProgress = useRef(false);
  const [saveError, setSaveError] = useState<{ at: string; message: string } | null>(null);
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [serverMissing, setServerMissing] = useState<string[] | null>(null);
  const [scheduling, setScheduling] = useState(false);
  const [dialog, setDialog] = useState<'cohorts' | 'students' | null>(null);
  const request = useRef(0);

  const readExam = useCallback(async (id: string) => {
    const list = normalizeOrgExamList(await window.api.get<unknown>('/admin/mock-exams'));
    if (!list) throw new Error('Danh sách kỳ thi sai định dạng.');
    return list.rows.find((row) => row.id === id) || null;
  }, []);

  /** The stored list, or null when it could not be read (never an empty stand-in). */
  const readAudience = useCallback(async (id: string): Promise<Audience | null> => {
    try {
      const response = await getBrowserJsonAt(AUDIENCE_PATH, `/admin/mock-exams/${encodeURIComponent(id)}/audience`);
      const value = normalizeAudience(response);
      if (!value) throw new Error('Danh sách người thi sai định dạng.');
      setAudience(value);
      setAudienceError(null);
      setDisabled(false);
      return value;
    } catch (caught) {
      const error = caught as ApiError;
      if (error.code === 'audiences_disabled') setDisabled(true);
      else setAudienceError(messageOf(caught));
      return null;
    }
  }, []);

  const reload = useCallback(async (id: string, resetForm: boolean) => {
    const mine = ++request.current;
    try {
      const found = await readExam(id);
      if (mine !== request.current) return;
      if (!found) { setLoadState('missing'); return; }
      if (found.status !== 'draft') { setExam(found); setLoadState('not-draft'); return; }
      setExam(found);
      if (resetForm) setForm(formFromExam(found));
      setLoadState('ready');
      await readAudience(id);
    } catch (caught) {
      if (mine === request.current) { setLoadError(messageOf(caught)); setLoadState('error'); }
    }
  }, [readAudience, readExam]);

  useEffect(() => {
    if (initialId) void reload(initialId, true);
    return () => { request.current += 1; };
  }, [initialId, reload]);

  const goTo = (next: StepId, targetId = examId.current) => {
    setStep(next);
    window.history.replaceState(window.history.state, '', stepHref(targetId, next));
  };

  const listeningSeconds = form.listeningTestId && form.listeningTestId === exam?.listeningTestId
    ? exam.listeningSeconds
    : pickedAudio && pickedAudio.id === form.listeningTestId ? pickedAudio.seconds + LISTENING_BUFFER_SECONDS : null;

  /** Return the stored exam ID, including when nothing needs to be written. */
  const saveExam = async (nextStep: StepId): Promise<string | null> => {
    setActionError(null);
    const at = hhmm(new Date());
    const yearError = checkDueDateYear(form.startsAt) || checkDueDateYear(form.openFrom) || checkDueDateYear(form.openUntil);
    if (yearError) { setSaveError({ at, message: yearError }); return null; }
    if (!examId.current) {
      const built = buildCreateBody(form, newExamCode(), nextStep, listeningSeconds);
      if (!built.ok) { setSaveError({ at, message: built.error }); return null; }
      try {
        let created: ApiPostJson<typeof EXAMS_PATH>;
        try {
          created = await postBrowserJsonAt(EXAMS_PATH, EXAMS_PATH, built.value);
        } catch (caught) {
          // A code collision is the only 409 of create: one retry with a new code.
          if ((caught as ApiError).status !== 409) throw caught;
          created = await postBrowserJsonAt(EXAMS_PATH, EXAMS_PATH, { ...built.value, code: newExamCode() });
        }
        if (!created?.id) throw new Error('Máy chủ không trả mã kỳ thi vừa tạo.');
        examId.current = created.id;
        window.history.replaceState(window.history.state, '', stepHref(created.id, nextStep));
        await reload(created.id, true);
        setSaveError(null);
        setSavedAt(at);
        return created.id;
      } catch (caught) {
        setSaveError({ at, message: messageOf(caught) });
        return null;
      }
    }
    if (!exam) return null;
    const built = buildPatchBody(form, exam, nextStep, listeningSeconds);
    if (!built.ok) { setSaveError({ at, message: built.error }); return null; }
    const windowChanged = form.mode === 'self_paced' && ('open_from' in built.value || 'open_until' in built.value);
    if (!Object.keys(built.value).length) { setSaveError(null); return exam.id; }
    try {
      // Self-paced windows live on each person's row: read the list first and
      // refuse to change the window while it cannot be read (CR #2640).
      let rows = 0;
      if (windowChanged) {
        const current = disabled ? { items: [] } : await readAudience(exam.id);
        if (!current) {
          setSaveError({ at, message: 'Chưa đọc được danh sách người thi nên chưa đổi khoảng mở. Thử lại khi danh sách tải được' });
          return null;
        }
        rows = current.items.length;
      }
      await patchBrowserJsonAt('/admin/mock-exams/{exam_id}', `/admin/mock-exams/${encodeURIComponent(exam.id)}`, built.value);
      const windowError = windowChanged && rows ? await pushWindow(exam.id, form) : null;
      await reload(exam.id, true);
      if (windowError) {
        setSaveError({ at, message: `Đã lưu kỳ thi nhưng chưa cập nhật khoảng mở cho danh sách người thi (${windowError}). Bấm Lưu lại hoặc Lên lịch để gửi lại` });
        return null;
      }
      if (SCHEDULE_FIELDS.some((field) => field in built.value)) setServerMissing(null);
      setSaveError(null);
      setSavedAt(at);
      return exam.id;
    } catch (caught) {
      setSaveError({ at, message: messageOf(caught) });
      return null;
    }
  };

  const save = async (nextStep: StepId): Promise<string | null> => {
    if (saveInProgress.current) return null;
    saveInProgress.current = true;
    setSaving(true);
    try {
      return await saveExam(nextStep);
    } finally {
      saveInProgress.current = false;
      setSaving(false);
    }
  };

  const changeStep = async (next: StepId) => {
    if (next === step || saveInProgress.current) return;
    // Auto-save on every step change; a failed save keeps the edits on the page.
    const savedId = form.title.trim() ? await save(next) : null;
    goTo(next, savedId ?? examId.current);
  };

  const patchAudience = async (body: AudiencePatch) => {
    if (!exam || audienceInProgress.current) return;
    audienceInProgress.current = true;
    setAudienceBusy(true);
    setActionError(null);
    try {
      const response = await patchBrowserJsonAt(AUDIENCE_PATH, `/admin/mock-exams/${encodeURIComponent(exam.id)}/audience`, body);
      const value = normalizeAudience(response);
      if (value?.mirrorFailed) setActionError('Đã lưu danh sách nhưng chưa ghi được lượt giao. Bấm lại thao tác vừa rồi để thử lại.');
      else if (value) setServerMissing(null);
      // Read the stored list back whatever happened (no optimistic rows).
      await readAudience(exam.id);
    } catch (caught) {
      setActionError(messageOf(caught));
      await readAudience(exam.id);
    } finally {
      audienceInProgress.current = false;
      setAudienceBusy(false);
    }
  };

  const schedule = async () => {
    if (!exam) return;
    if (!(await save('review'))) return;
    setScheduling(true);
    setServerMissing(null);
    setActionError(null);
    try {
      // Every selected row must carry the window the schedule checks; re-send it
      // (idempotent) so a refresh-added row or an earlier failed window PATCH
      // cannot leave the page "ready" while the server answers 422 (CR #2640).
      if (form.mode === 'self_paced' && !disabled) {
        const windowError = await pushWindow(exam.id, form);
        if (windowError) {
          setActionError(`Chưa cập nhật được khoảng mở cho danh sách người thi: ${windowError}. Chưa lên lịch.`);
          await readAudience(exam.id);
          return;
        }
      }
      await postBrowserJsonAt('/admin/mock-exams/{exam_id}/schedule', `/admin/mock-exams/${encodeURIComponent(exam.id)}/schedule`);
      window.location.assign('/admin/mock-tests');
    } catch (caught) {
      const missing = notReadyMissing(caught);
      if (missing) setServerMissing(missing);
      else setActionError(messageOf(caught));
      await reload(exam.id, false);
    } finally {
      setScheduling(false);
    }
  };

  const missing = useMemo(() => serverMissing || scheduleMissing(exam, audience), [audience, exam, serverMissing]);
  const summary = useMemo(() => audienceSummary(audience?.items || []), [audience]);
  const dirty = !exam || (() => { const built = buildPatchBody(form, exam, null, listeningSeconds); return !built.ok || Object.keys(built.value).length > 0; })();
  const visibleSavedAt = saveError ? null : savedAt;
  const readingMinutesParsed = parseExamMinutes(form.readingMinutes);
  const writingMinutesParsed = parseExamMinutes(form.writingMinutes);
  const readingMinutesInvalid = form.skills.includes('reading') && readingMinutesParsed === null;
  const writingMinutesInvalid = form.skills.includes('writing') && writingMinutesParsed === null;
  const showShortReadingNote = form.skills.includes('reading') && pickedReading?.id === form.readingTestId && pickedReading?.test_type === 'mini' && readingMinutesParsed === 60;
  const showShortWritingNote = form.skills.includes('writing') && Boolean(form.writingTask1PromptId) !== Boolean(form.writingTask2PromptId) && writingMinutesParsed === 60;
  const onReadingResolved = useCallback((row: PickerRow | null) => setPickedReading(row), []);

  if (loadState === 'loading') return <AdminV2Page className={styles.v2}><PageState kind="loading" title="Đang mở kỳ thi…" /></AdminV2Page>;
  if (loadState === 'error') return <AdminV2Page className={styles.v2}><PageState headingLevel={1} kind="error" title="Chưa mở được kỳ thi" body={loadError} action={<Button variant="secondary" onClick={() => examId.current && void reload(examId.current, true)}>Thử lại</Button>} /></AdminV2Page>;
  if (loadState === 'missing') return <AdminV2Page className={styles.v2}><PageState headingLevel={1} kind="error" title="Không tìm thấy kỳ thi" body="Kỳ thi này không còn trong danh sách." action={<Button href="/admin/mock-tests">Về danh sách kỳ thi</Button>} /></AdminV2Page>;
  if (loadState === 'not-draft') return <AdminV2Page className={styles.v2}><PageState headingLevel={1} kind="locked" label="Không còn ở Nháp" title="Kỳ thi đã lên lịch" body="Trang này chỉ soạn kỳ thi ở Nháp. Kỳ thi đã lên lịch được theo dõi ở trang kỳ thi." action={<Button href={`/admin/mock-tests/${encodeURIComponent(exam?.id || '')}`}>Mở kỳ thi</Button>} /></AdminV2Page>;

  const skillsOn = form.skills;
  const line = modeLine(form, exam, listeningSeconds);
  const examSkills = exam?.skills || skillsOn;

  return (
    <AdminV2Page className={styles.v2}>
      <AdminV2Header
        title={`Tổ chức kỳ thi${form.title.trim() ? ` · ${form.title.trim()}` : ''}`}
        subtitle={`Nháp${visibleSavedAt ? ` · đã lưu lúc ${visibleSavedAt}` : exam ? '' : ' · chưa lưu'}`}
        actions={<>
          <Button variant="secondary" href="/admin/mock-tests">Về danh sách</Button>
          <Button variant="secondary" loading={saving} loadingLabel="Đang lưu…" onClick={() => void save(step)}>Lưu nháp</Button>
        </>}
      />

      {saveError && (
        <Notice kind="warning" title="Lưu nháp không thành công" action={<Button size="sm" variant="secondary" disabled={saving} onClick={() => void save(step)}>Lưu lại</Button>}>
          Chưa lưu được nháp lúc {saveError.at}: {saveError.message.replace(/[.\s]+$/, '')}. Thay đổi vẫn còn trên trang này; đừng đóng tab.
        </Notice>
      )}
      {disabled && <Notice kind="warning" title="Danh sách người thi chưa bật">Hệ thống chưa bật danh sách người thi mới, nên chưa thêm người thi hay lên lịch được ở đây.</Notice>}
      {actionError && <Notice kind="error">{actionError}</Notice>}

      <nav aria-label="Các bước tổ chức kỳ thi">
        <ol className={styles.steps}>
          {SETUP_STEPS.map((s, i) => (
            <li key={s.id}>
              <button type="button" className={styles.stepButton} aria-current={step === s.id ? 'step' : undefined} disabled={saving} onClick={() => void changeStep(s.id)}>
                <strong>{i + 1} · {s.label}</strong>
                <small>{STEP_NOTE[s.id]}</small>
              </button>
            </li>
          ))}
        </ol>
      </nav>

      {step === 'papers' && (
        <section className={styles.section} aria-labelledby="mts-papers">
          <h2 id="mts-papers">Đề</h2>
          <TextField label="Tên kỳ thi" value={form.title} maxLength={200} onChange={(value) => setForm({ ...form, title: value })} />
          <div>
            <p className={styles.help}>Kỹ năng dự thi · mặc định đủ bốn; bỏ bớt được, cần ít nhất một</p>
            <div className={styles.skills} role="group" aria-label="Kỹ năng dự thi">
              {SKILLS.map((skill) => (
                <button key={skill} type="button" className={styles.skill} aria-pressed={skillsOn.includes(skill)} onClick={() => setForm({ ...form, skills: toggleSkill(skillsOn, skill) })}>
                  {SKILL_NAMES[skill]}
                </button>
              ))}
            </div>
          </div>
          {!skillsOn.length && <Notice kind="warning">Chưa chọn kỹ năng nào. Chọn ít nhất một kỹ năng để chọn đề.</Notice>}
          {skillsOn.includes('listening') && <PaperPicker kind="listening" label="Listening" value={form.listeningTestId} onChange={(value, row) => { setForm({ ...form, listeningTestId: value }); setPickedAudio(row?.full_audio_duration_seconds ? { id: value, seconds: row.full_audio_duration_seconds } : null); }} />}
          {skillsOn.includes('reading') && (
            <>
              <PaperPicker kind="reading" label="Reading" value={form.readingTestId} onChange={(value, row) => { setForm({ ...form, readingTestId: value }); setPickedReading(row); }} onResolved={onReadingResolved} />
              <label className={styles.field}>
                <span>Thời gian Đọc (phút)</span>
                <input type="number" inputMode="numeric" value={form.readingMinutes} aria-invalid={readingMinutesInvalid} onChange={(event) => setForm({ ...form, readingMinutes: event.target.value })} />
                {readingMinutesInvalid && <span className={styles.help} role="alert">{EXAM_MINUTES_ERROR}</span>}
                {!readingMinutesInvalid && showShortReadingNote && <span className={styles.help} role="status">{SHORT_PAPER_MINUTES_NOTE}</span>}
              </label>
            </>
          )}
          {skillsOn.includes('writing') && <PaperPicker kind="writing" label="Writing 1" value={form.writingTask1PromptId} onChange={(value) => setForm({ ...form, writingTask1PromptId: value })} />}
          {skillsOn.includes('writing') && <PaperPicker kind="writing" label="Writing 2" value={form.writingTask2PromptId} onChange={(value) => setForm({ ...form, writingTask2PromptId: value })} />}
          {skillsOn.includes('writing') && (
            <label className={styles.field}>
              <span>Thời gian Viết (phút)</span>
              <input type="number" inputMode="numeric" value={form.writingMinutes} aria-invalid={writingMinutesInvalid} onChange={(event) => setForm({ ...form, writingMinutes: event.target.value })} />
              {writingMinutesInvalid && <span className={styles.help} role="alert">{EXAM_MINUTES_ERROR}</span>}
              {!writingMinutesInvalid && showShortWritingNote && <span className={styles.help} role="status">{SHORT_PAPER_MINUTES_NOTE}</span>}
            </label>
          )}
          {skillsOn.includes('speaking') && (
            <SpeakingPaperPicker
              form={form}
              saved={exam?.speakingPaper}
              hasSaved={Boolean(exam?.hasSpeakingPaper)}
              lockReason={exam?.hasSittings ? 'has-sittings' : exam && exam.status !== 'draft' ? 'not-draft' : null}
              onChange={(patch) => setForm({ ...form, ...patch })}
            />
          )}
          <p className={styles.help}>Thứ tự làm bài cố định: Listening → Reading → Writing, Speaking ghi âm sau cùng; kỹ năng không dự thi thì bỏ qua. Đề Listening chỉ lên lịch được khi audio đủ mọi đoạn.</p>
        </section>
      )}

      {step === 'audience' && (
        <section className={styles.section} aria-labelledby="mts-audience">
          <h2 id="mts-audience">Người thi</h2>
          {!exam ? (
            <PageState kind="empty" title="Lưu nháp trước khi thêm người thi" body="Nhập tên kỳ thi ở bước Đề rồi bấm Lưu nháp." action={<Button disabled={saving} onClick={() => void save('audience')}>Lưu nháp</Button>} />
          ) : (
            <>
              <div className={styles.row}>
                <Button variant="secondary" disabled={disabled || audienceBusy} onClick={() => setDialog('cohorts')}>+ Thêm lớp</Button>
                <Button variant="secondary" disabled={disabled} onClick={() => setDialog('students')}>+ Thêm học viên</Button>
                <Button variant="secondary" disabled>Dùng nhóm đã lưu</Button>
                {audience?.items.some((i) => i.sourceKind === 'cohort') && <Button variant="secondary" disabled={disabled || audienceBusy} onClick={() => void patchAudience(audienceAddBody({ refresh_cohorts: true }, form))}>Cập nhật theo lớp</Button>}
              </div>
              <p className={styles.help}>Nhóm đã lưu chưa có trên hệ thống này. Ba nguồn cộng dồn vào một danh sách; học viên có trong hai nguồn chỉ hiện một dòng, cột Nguồn ghi nguồn đầu tiên.</p>
              {audienceError && <Notice kind="error" title="Chưa đọc được danh sách người thi" action={<Button size="sm" variant="secondary" onClick={() => exam && void readAudience(exam.id)}>Tải lại</Button>}>{audienceError}. Danh sách dưới đây có thể chưa mới; chưa đổi được khoảng mở cho tới khi tải lại được.</Notice>}
              {!audienceError && audience && audience.items.length === 0 && <PageState kind="empty" title="Chưa có người thi" body="Thêm lớp hoặc thêm học viên." />}
              {audience && audience.items.length > 0 && (
                <>
                  <p><strong>{summary.selected} người được chọn</strong> <span className={styles.help}>{summary.line}. Bỏ chọn để loại một người khỏi kỳ thi.</span></p>
                  <table className={styles.table}>
                    <thead><tr><th scope="col">Chọn</th><th scope="col">Học viên</th><th scope="col">Lớp / nguồn</th><th scope="col">Kỹ năng dự thi</th><th scope="col" className={styles.hideNarrow}>Ghi chú</th></tr></thead>
                    <tbody>
                      {audience.items.map((item) => (
                        <tr key={item.studentId}>
                          <td><input type="checkbox" aria-label={`Chọn ${item.name}`} checked={item.selected} disabled={!item.userId || disabled || audienceBusy} onChange={(event) => void patchAudience({ set: [{ student_id: item.studentId, selected: event.target.checked }] })} /></td>
                          <td>{item.name}</td>
                          <td>{item.source}</td>
                          <td>
                            <div className={styles.skills} role="group" aria-label={`Kỹ năng của ${item.name}`}>
                              {examSkills.map((skill) => {
                                const on = item.skills.includes(skill);
                                const next = toggleSkill(item.skills, skill);
                                return <button key={skill} type="button" className={styles.skill} aria-pressed={on} disabled={disabled || (on && next.length === 0)} onClick={() => void patchAudience({ set: [{ student_id: item.studentId, skills: next }] })}>{SKILL_NAMES[skill]}</button>;
                              })}
                            </div>
                          </td>
                          <td className={styles.hideNarrow}>{audienceNote(item) || 'Không có'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <p className={styles.help}>Ô kỹ năng tô đậm là kỹ năng người đó dự thi; bấm để bỏ hoặc thêm cho riêng người đó. Kỹ năng bỏ ở bước Đề không hiện ở đây.</p>
                </>
              )}
            </>
          )}
        </section>
      )}

      {step === 'mode' && (
        <section className={styles.section} aria-labelledby="mts-mode">
          <h2 id="mts-mode">Cách thi</h2>
          <div className={styles.modes} role="radiogroup" aria-label="Cách thi">
            <label className={styles.mode}>
              <span><input type="radio" name="mts-mode" checked={form.mode === 'live'} onChange={() => setForm({ ...form, mode: 'live' })} /> <strong>{MODE_LABELS.live}</strong></span>
              <small>Mọi người thi cùng lúc, đồng hồ chung; giám thị mở từng phần và thu bài.</small>
            </label>
            <label className={styles.mode}>
              <span><input type="radio" name="mts-mode" checked={form.mode === 'self_paced'} onChange={() => setForm({ ...form, mode: 'self_paced' })} /> <strong>{MODE_LABELS.self_paced}</strong></span>
              <small>Mỗi người tự bắt đầu trong khoảng mở; đã bắt đầu thì làm liền các phần, không nghỉ giữa các phần.</small>
            </label>
          </div>
          {form.mode === 'live' ? (
            <>
              <label className={styles.field}><span>Ngày giờ bắt đầu (giờ Việt Nam)</span>
                <input type="datetime-local" value={form.startsAt} onChange={(event) => setForm({ ...form, startsAt: event.target.value })} />
              </label>
              <p className={styles.help}>Giám thị bấm &quot;Bắt đầu phần&quot; để mở từng phần cho cả phòng và thu bài khi hết giờ. Người nộp sớm chờ tới khi phần sau được mở.</p>
              <label><input type="checkbox" checked={form.allowEarlyAdvance} onChange={(event) => setForm({ ...form, allowEarlyAdvance: event.target.checked })} /> Cho sang phần sau khi nộp sớm</label>
            </>
          ) : (
            <>
              <div className={styles.row}>
                <label className={styles.field}><span>Mở từ (giờ Việt Nam)</span>
                  <input type="datetime-local" value={form.openFrom} onChange={(event) => setForm({ ...form, openFrom: event.target.value })} />
                </label>
                <label className={styles.field}><span>Đến (giờ Việt Nam)</span>
                  <input type="datetime-local" value={form.openUntil} onChange={(event) => setForm({ ...form, openUntil: event.target.value })} />
                </label>
              </div>
              {line && <p><strong>{line}</strong></p>}
              <p className={styles.help}>Làm liền các phần, không nghỉ giữa các phần. Đã bấm bắt đầu thì các phần chạy liền nhau; phần đang làm dở tự nộp khi hết giờ phần hoặc khi khoảng mở kết thúc.</p>
            </>
          )}
          <p className={styles.help}>Mỗi phần làm một lần. Muốn cho một người làm lại thì dùng &quot;Cho thi bù…&quot; ở trang kỳ thi.</p>
          <p className={styles.help}>Chế độ trả kết quả: Giáo viên công bố. Thí sinh không thấy điểm tới khi giáo viên trả kết quả ở trang kỳ thi.</p>
        </section>
      )}

      {step === 'review' && (
        <section className={styles.section} aria-labelledby="mts-review">
          <h2 id="mts-review">Xem lại</h2>
          <dl className={styles.summary}>
            <div><dt>Kỳ thi</dt><dd>{form.title.trim() || 'Chưa có tên'}</dd><Button size="sm" variant="text" disabled={saving} onClick={() => void changeStep('papers')}>Sửa</Button></div>
            <div><dt>Kỹ năng và đề</dt><dd>{skillsOn.map((s) => SKILL_NAMES[s]).join(', ') || 'Chưa chọn'}{(skillsOn.includes('reading') || skillsOn.includes('writing')) ? ` · ${[skillsOn.includes('reading') && `Reading ${readingMinutesParsed ?? form.readingMinutes} phút`, skillsOn.includes('writing') && `Writing ${writingMinutesParsed ?? form.writingMinutes} phút`].filter(Boolean).join(', ')}` : ''}</dd><Button size="sm" variant="text" disabled={saving} onClick={() => void changeStep('papers')}>Sửa</Button></div>
            <div><dt>Người thi</dt><dd>{audienceError ? 'Chưa đọc được danh sách' : audience ? `${summary.selected} người${summary.unselected ? ` · ${summary.unselected} người không chọn` : ''}` : 'Chưa có'}</dd><Button size="sm" variant="text" disabled={saving} onClick={() => void changeStep('audience')}>Sửa</Button></div>
            <div><dt>Cách thi</dt><dd>{MODE_LABELS[form.mode as keyof typeof MODE_LABELS]} · {form.mode === 'live' ? (vnDateTime(vnLocalToIso(form.startsAt)) || 'chưa có ngày giờ') : `${vnDateTime(vnLocalToIso(form.openFrom)) || 'chưa có giờ mở'} – ${vnDateTime(vnLocalToIso(form.openUntil)) || 'chưa có giờ đóng'}`}</dd><Button size="sm" variant="text" disabled={saving} onClick={() => void changeStep('mode')}>Sửa</Button></div>
            <div><dt>Trả kết quả</dt><dd>Giáo viên công bố</dd><span /></div>
          </dl>
          {dirty && <Notice kind="info">Còn thay đổi chưa lưu; bấm Lên lịch sẽ lưu trước.</Notice>}
          {missing.length > 0 && (
            <Notice kind="warning" title="Chưa lên lịch được">
              <ul className={styles.missing}>{missing.map((code) => <li key={code}>{missingCopy(code)}</li>)}</ul>
              Nháp vẫn được lưu.
            </Notice>
          )}
          <p className={styles.help}>Bấm xong, {summary.selected} người được chọn thấy kỳ thi trong mục Thi thử.</p>
          <div className={styles.actions}>
            <Button loading={scheduling} loadingLabel="Đang lên lịch…" disabled={saving || missing.length > 0 || disabled || !exam || Boolean(audienceError)} onClick={() => void schedule()}>Lên lịch</Button>
          </div>
        </section>
      )}

      <div className={styles.actions}>
        {step !== 'papers' && <Button variant="secondary" disabled={saving} onClick={() => void changeStep(SETUP_STEPS[SETUP_STEPS.findIndex((s) => s.id === step) - 1].id)}>Quay lại</Button>}
        {step !== 'review' && <Button disabled={saving} onClick={() => void changeStep(SETUP_STEPS[SETUP_STEPS.findIndex((s) => s.id === step) + 1].id)}>Tiếp tục</Button>}
        {visibleSavedAt && <span className={styles.saved}>Đã lưu lúc {visibleSavedAt}</span>}
      </div>

      {exam && <CohortDialog open={dialog === 'cohorts'} busy={audienceBusy} onClose={() => setDialog(null)} onAdd={async (ids) => { setDialog(null); await patchAudience(audienceAddBody({ add_cohort_ids: ids }, form)); }} />}
      {exam && <StudentDialog open={dialog === 'students'} busy={audienceBusy} onClose={() => setDialog(null)} present={new Set(audience?.items.map((i) => i.studentId))} onAdd={async (id) => { await patchAudience(audienceAddBody({ add_student_ids: [id] }, form)); }} />}
    </AdminV2Page>
  );
}

/** A self-paced add carries the window so new rows get it too (rows hold the window). */
function windowOf(form: Form) {
  const window: components['schemas']['AudienceWindow'] = {};
  const from = vnLocalToIso(form.openFrom);
  const until = vnLocalToIso(form.openUntil);
  if (from) window.open_from = from;
  if (until) window.open_until = until;
  return window;
}

/** Rows added on a self-paced exam carry its window, refresh included (CR #2640). */
function audienceAddBody(body: AudiencePatch, form: Form): AudiencePatch {
  if (form.mode !== 'self_paced') return body;
  const window = windowOf(form);
  return Object.keys(window).length ? { ...body, window } : body;
}

/** PATCH the window onto every audience row; the error text, or null when stored and mirrored. */
async function pushWindow(examId: string, form: Form): Promise<string | null> {
  const body = windowOf(form);
  if (!Object.keys(body).length) return null;
  try {
    const request: AudiencePatch = { window: body };
    const response = await patchBrowserJsonAt(AUDIENCE_PATH, `/admin/mock-exams/${encodeURIComponent(examId)}/audience`, request);
    const value = normalizeAudience(response);
    if (!value) return 'máy chủ trả danh sách sai định dạng';
    if (value.mirrorFailed) return 'đã lưu danh sách nhưng chưa ghi được lượt giao';
    return null;
  } catch (caught) {
    return messageOf(caught);
  }
}

function CohortDialog({ open, busy = false, onClose, onAdd }: { open: boolean; busy?: boolean; onClose: () => void; onAdd: (ids: string[]) => Promise<void> }) {
  const [cohorts, setCohorts] = useState<Cohort[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  useEffect(() => {
    if (!open) return;
    let dead = false;
    setPicked([]);
    void (async () => {
      try {
        const body = await window.api.get<{ cohorts?: Cohort[] }>('/admin/cohorts?is_active=true');
        if (!dead) setCohorts(Array.isArray(body?.cohorts) ? body.cohorts.filter((c) => c && typeof c.id === 'string') : []);
      } catch (caught) {
        if (!dead) setError(messageOf(caught));
      }
    })();
    return () => { dead = true; };
  }, [open]);
  return (
    <AdminV2Dialog open={open} onClose={onClose} title="Thêm lớp · chọn được nhiều lớp" actions={<><Button disabled={!picked.length || busy} onClick={() => void onAdd(picked)}>Thêm lớp đã chọn</Button><Button variant="secondary" onClick={onClose}>Đóng</Button></>}>
      {error ? <Notice kind="error">Chưa tải được danh sách lớp: {error}</Notice> : cohorts === null ? <p role="status">Đang tải lớp…</p> : cohorts.length === 0 ? <p>Chưa có lớp nào đang mở.</p> : (
        <ul className={styles.missing}>
          {cohorts.map((c) => (
            <li key={c.id}><label><input type="checkbox" checked={picked.includes(c.id)} onChange={(event) => setPicked(event.target.checked ? [...picked, c.id] : picked.filter((id) => id !== c.id))} /> {c.name}</label></li>
          ))}
        </ul>
      )}
      <p className={styles.help}>Thêm lớp chụp danh sách lúc thêm; học viên vào lớp sau đó được thêm bằng &quot;Cập nhật theo lớp&quot;.</p>
    </AdminV2Dialog>
  );
}

function StudentDialog({ open, busy = false, onClose, onAdd, present }: { open: boolean; busy?: boolean; onClose: () => void; onAdd: (id: string) => Promise<void>; present: Set<string> }) {
  const [query, setQuery] = useState('');
  const [rows, setRows] = useState<Student[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open || query.trim().length < 2) { setRows([]); return undefined; }
    let dead = false;
    const timer = window.setTimeout(async () => {
      try {
        const params = new URLSearchParams({ search: query.trim(), limit: '20' });
        const body = await window.api.get<Student[]>(`/admin/students?${params}`);
        if (!dead) { setRows(Array.isArray(body) ? body.filter((s) => s && typeof s.id === 'string') : []); setError(null); }
      } catch (caught) {
        if (!dead) setError(messageOf(caught));
      }
    }, 250);
    return () => { dead = true; window.clearTimeout(timer); };
  }, [open, query]);
  return (
    <AdminV2Dialog open={open} onClose={onClose} title="Thêm học viên · tìm theo tên hoặc mã học viên" actions={<Button variant="secondary" onClick={onClose}>Đóng</Button>}>
      <label className={styles.field}><span>Tìm học viên</span><input type="search" value={query} maxLength={128} onChange={(event) => setQuery(event.target.value)} /></label>
      {error && <Notice kind="error">Chưa tìm được: {error}</Notice>}
      <ul className={styles.missing}>
        {rows.map((s) => (
          <li key={s.id}>
            {s.full_name}{s.student_code ? ` · ${s.student_code}` : ''}{' '}
            {present.has(s.id) ? <span className={styles.help}>Đã có trong danh sách</span> : <Button size="sm" variant="secondary" disabled={busy} onClick={() => void onAdd(s.id)}>Thêm</Button>}
          </li>
        ))}
      </ul>
    </AdminV2Dialog>
  );
}
