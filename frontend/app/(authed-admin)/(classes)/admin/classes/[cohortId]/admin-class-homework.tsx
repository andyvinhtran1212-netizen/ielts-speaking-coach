'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';

import { Dialog, Field, messageOf, StatusBanner } from '@/components/admin-directory-ui';
import { ExerciseBookAdminEntry } from '@/components/exercise-book/exercise-book-entry';
import { getAdminCohorts } from '@/lib/admin-cohorts-api';
import { checkDueDateYear } from '@/lib/due-date-year';
import { normalizeCohortsPayload } from '@/lib/admin-classes-model.mjs';
import type { ApiGetJson } from '@/lib/openapi-contract';
import { assignmentHref } from '@/lib/admin-writing-assignments-model.mjs';
import {
  EXPLANATION_NONE_MESSAGE,
  assignmentSummary,
  buildOtherClassGive,
  clearHomeworkContent,
  dueParts,
  homeworkDraft,
  isOverdueAssignment,
  nextHomeworkDraft,
  normalizeActionLog,
  normalizeAssignmentsPayload,
  normalizeCatalog,
  normalizeQuestions,
  openDuplicateOf,
  pickHomeworkContent,
  selectAssignments,
  validateHomeworkDraft,
  vietnamDateLabel,
} from '@/lib/admin-class-homework-model.mjs';

import { AdminClassDueShiftDialog } from './admin-class-due-shift-dialog';
import type { Banner, Member } from './admin-class-detail-types';
import type {
  ActionLogPayload,
  CatalogOption,
  ClassAssignment,
  CourseBankPreview,
  CourseBankPreviewQuestion,
  DueDraft,
  HomeworkDraft,
  QuestionOption,
} from './admin-class-homework-types';

type ConfirmState =
  | { kind: 'delete'; assignment: ClassAssignment }
  | { kind: 'release-explanations'; assignment: ClassAssignment }
  | null;
type BackfillState = { assignment: ClassAssignment; studentIds: string[]; error: string } | null;
type OtherClassCohortOption = {
  id: string;
  name: string;
  code_prefix: string | null;
  course_id: string | null;
  is_active: boolean;
};
type OtherClassResult =
  | { status: 'sending' }
  | { status: 'success'; studentCount: number; unactivatedCount: number }
  | { status: 'already'; message: string }
  | { status: 'error'; message: string };
type OtherClassModalState = {
  loading: boolean;
  loadError: string;
  cohorts: OtherClassCohortOption[];
  selectedIds: string[];
  submitting: boolean;
  results: Record<string, OtherClassResult>;
};

const SKILL_LABEL = { speaking: 'Speaking', reading: 'Reading', listening: 'Listening', course: 'Bài tập theo buổi', grammar: 'Grammar Diagnostic' };
const OPTION_KEYS = ['A', 'B', 'C', 'D', 'E'];

function previewOptionIsCorrect(question: CourseBankPreviewQuestion, option: string, index: number) {
  const answers = Array.isArray(question.answer) ? question.answer : [question.answer];
  return answers.some((answer) => answer === index || answer === option || answer === OPTION_KEYS[index]);
}

function previewAnswer(question: CourseBankPreviewQuestion) {
  const answers = Array.isArray(question.answer) ? question.answer : [question.answer];
  const options = question.options || [];
  return answers.filter((answer) => answer != null).map((answer) => {
    if (typeof answer === 'number' && options[answer] != null) {
      return `${OPTION_KEYS[answer] || answer + 1}. ${options[answer]}`;
    }
    return String(answer);
  }).join(' · ') || 'Chưa có đáp án chuẩn';
}

const LOST_REPLY_MESSAGE = 'Chưa nhận được trả lời, có thể bài đã giao rồi. Bấm Giao lần nữa mà không đổi nội dung thì hệ thống sẽ không giao hai lần.';

function tracksGiveRequestId(skill: HomeworkDraft['skill']) {
  return skill !== 'grammar';
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function giveIntentKey(targetCohortId: string, body: Record<string, unknown>) {
  const canonical: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    if (key === 'give_request_id') continue;
    canonical[key] = value;
  }
  return stableJson([targetCohortId, canonical]);
}

function httpStatusOf(caught: unknown): number | null {
  if (!caught || typeof caught !== 'object') return null;
  const status = (caught as { status?: unknown }).status;
  return typeof status === 'number' && Number.isFinite(status) ? status : null;
}

function isClientErrorStatus(status: number | null) {
  return status !== null && status >= 400 && status < 500;
}

function formatDue(value: string | null) {
  if (!value) return 'Không hạn';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Hạn không đọc được';
  return new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh', dateStyle: 'short', timeStyle: 'short',
  }).format(date);
}

function formatLogWhen(value: string | null) {
  if (!value) return 'Không rõ lúc';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Không rõ lúc';
  return new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', dateStyle: 'short', timeStyle: 'short' }).format(date);
}

function statusOf(row: ClassAssignment, now = Date.now()) {
  if (row.status === 'archived') return { label: 'Đã đóng', tone: 'is-archived' };
  if (isOverdueAssignment(row, now)) return { label: 'Hết hạn', tone: 'is-archived' };
  const due = row.due_at ? Date.parse(row.due_at) : Number.NaN;
  if (Number.isFinite(due) && due <= now + 48 * 60 * 60 * 1000) return { label: 'Sắp đến hạn', tone: 'is-warning' };
  return { label: 'Đang mở', tone: 'is-active' };
}

function assignmentSub(row: ClassAssignment) {
  const config = row.content_config || {};
  if (row.skill === 'grammar' && config.assignment_type === 'grammar_lesson') {
    return `Grammar lesson · ${String(config.lesson_id || '')} · ${String(config.lesson_title || '')}`;
  }
  const label = row.skill === 'speaking'
    ? [String(config.topic || ''), String(config.mode || ''), config.part ? `Part ${config.part}` : ''].filter(Boolean).join(' · ')
    : [SKILL_LABEL[row.skill], String(config.test_title || '')].filter(Boolean).join(' · ');
  const timed = row.skill === 'course' && Number(config.time_limit_minutes) > 0
    ? ` · tối đa ${Number(config.time_limit_minutes)} phút` : '';
  const completion = row.skill === 'course' && config.completion_mode === 'single_attempt'
    ? ' · một lượt, hiện kết quả sau khi nộp' : '';
  return (label || SKILL_LABEL[row.skill]) + completion + timed;
}

function errorDetail(caught: unknown) {
  return caught && typeof caught === 'object' ? (caught as { detail?: unknown }).detail : null;
}

function actionDetail(row: ActionLogPayload['actions'][number]) {
  const details = row.details || {};
  if (row.action === 'due_change') {
    const flips = details.flips && typeof details.flips === 'object' ? details.flips as Record<string, unknown> : {};
    const bits: string[] = [];
    if (typeof details.previous_due_at === 'string' || typeof details.due_at === 'string') {
      bits.push(`${formatDue(typeof details.previous_due_at === 'string' ? details.previous_due_at : null)} → ${formatDue(typeof details.due_at === 'string' ? details.due_at : null)}`);
    } else if (details.kind === 'writing' && Number(details.shift_days || 0) > 0) {
      bits.push(`Dời thêm ${Number(details.shift_days)} ngày`);
    }
    if (details.kind === 'writing' && Number(details.shifted_count || 0) > 0) {
      bits.push(`${Number(details.shifted_count)}/${Number(details.student_count || details.shifted_count)} em`);
    }
    if (Number(flips.to_ontime || 0)) bits.push(`${Number(flips.to_ontime)} lượt trễ thành đúng hạn`);
    if (Number(flips.to_late || 0)) bits.push(`${Number(flips.to_late)} lượt đúng hạn thành trễ`);
    if (Number(details.opened_unsubmitted || 0)) bits.push(`${Number(details.opened_unsubmitted)} em đã mở bài mà chưa nộp`);
    return bits.join(' · ');
  }
  if (row.action === 'return_work') {
    const restored = Number(details.draft_restored || 0);
    return `${restored ? `${restored} câu được đưa lại vào ô nhập` : 'Không khôi phục được câu nào'}${details.score_cleared ? ' · điểm của mục đã xóa' : ''}`;
  }
  return '';
}

export function AdminClassHomework({ cohortId, courseId = null, archived = false, members, refreshKey, onMutation, onOpenSubmissions, onOpenAssignmentMissing, openAssignmentId }: {
  cohortId: string;
  courseId?: string | null;
  archived?: boolean;
  members: Member[];
  refreshKey: number;
  onMutation: () => void;
  onOpenSubmissions?: (assignment: ClassAssignment) => void;
  onOpenAssignmentMissing?: () => void;
  openAssignmentId?: string | null;
}) {
  const [assignments, setAssignments] = useState<ClassAssignment[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reconcileFailed, setReconcileFailed] = useState(false);
  const [membershipDegraded, setMembershipDegraded] = useState(false);
  const [banner, setBanner] = useState<Banner>(null);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('all');
  const [busy, setBusy] = useState(false);
  const [editor, setEditor] = useState<HomeworkDraft | null>(null);
  const [catalog, setCatalog] = useState<CatalogOption[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState('');
  const [questions, setQuestions] = useState<QuestionOption[]>([]);
  const [questionsPerGive, setQuestionsPerGive] = useState(1);
  const [questionsLoading, setQuestionsLoading] = useState(false);
  const [coursePreview, setCoursePreview] = useState<CourseBankPreview | null>(null);
  const [coursePreviewIndex, setCoursePreviewIndex] = useState(0);
  const [coursePreviewLoading, setCoursePreviewLoading] = useState(false);
  const [coursePreviewError, setCoursePreviewError] = useState('');
  const [dueEditor, setDueEditor] = useState<DueDraft | null>(null);
  const [backfill, setBackfill] = useState<BackfillState>(null);
  const [missingBackfill, setMissingBackfill] = useState<ClassAssignment | null>(null);
  const [confirm, setConfirm] = useState<ConfirmState>(null);
  const [closeConfirm, setCloseConfirm] = useState<{
    assignment: ClassAssignment;
    message: string;
    openedUnsubmitted: number | null;
    countFailed: boolean;
    // False when the box opened from a refused delete: the server has not been
    // asked about closing yet, so there is no count to confirm.
    counted: boolean;
  } | null>(null);
  const [actionLog, setActionLog] = useState<ActionLogPayload | null>(null);
  const [logOpen, setLogOpen] = useState(false);
  const [logLoading, setLogLoading] = useState(false);
  const [logError, setLogError] = useState('');
  const [canGiveNext, setCanGiveNext] = useState(false);
  const [canGiveOtherClass, setCanGiveOtherClass] = useState(false);
  const [otherClassModal, setOtherClassModal] = useState<OtherClassModalState | null>(null);
  const [dueShiftOpen, setDueShiftOpen] = useState(false);
  const listSequence = useRef(0);
  const catalogSequence = useRef(0);
  const questionSequence = useRef(0);
  const logSequence = useRef(0);
  const coursePreviewSequence = useRef(0);
  const otherClassSequence = useRef(0);
  const previewAudio = useRef<HTMLAudioElement | null>(null);
  const giveRequestIds = useRef<Record<string, string>>({});
  const lastGive = useRef<{ cohortId: string; body: Record<string, unknown> } | null>(null);
  const lastEditor = useRef<{ cohortId: string; draft: HomeworkDraft } | null>(null);
  const otherClassResultsRef = useRef<Record<string, OtherClassResult>>({});
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const [previewingQuestion, setPreviewingQuestion] = useState<string | null>(null);

  const loadAssignments = useCallback(async (silent = false) => {
    const requestId = ++listSequence.current;
    if (!silent) setLoading(true);
    setError(null);
    try {
      const value = await window.api.get<unknown>(`/admin/cohorts/${encodeURIComponent(cohortId)}/assignments`);
      if (requestId !== listSequence.current) return null;
      const normalized = normalizeAssignmentsPayload(value) as { assignments: ClassAssignment[]; reconcile_failed: boolean; degraded?: string[] } | null;
      if (!normalized) throw new Error('Dữ liệu bài giao không đúng định dạng.');
      setAssignments(normalized.assignments);
      setReconcileFailed(normalized.reconcile_failed);
      setMembershipDegraded(Boolean(normalized.degraded?.includes('membership')));
      setLoading(false);
      return normalized.assignments;
    } catch (caught) {
      if (requestId !== listSequence.current) return null;
      setError(messageOf(caught));
      setLoading(false);
      return null;
    }
  }, [cohortId]);

  useEffect(() => {
    setAssignments(null); setError(null); setReconcileFailed(false); setMembershipDegraded(false); setBanner(null); setLoading(false);
    setSearch(''); setStatus('all'); setEditor(null); setDueEditor(null); setBackfill(null); setMissingBackfill(null); setConfirm(null);
    setActionLog(null); setLogOpen(false); setLogError('');
  }, [cohortId]);

  useEffect(() => {
    void loadAssignments();
    return () => { listSequence.current += 1; };
  }, [cohortId, refreshKey, loadAssignments]);

  useEffect(() => () => {
    catalogSequence.current += 1; questionSequence.current += 1; logSequence.current += 1;
    previewAudio.current?.pause(); previewAudio.current = null;
  }, [cohortId]);

  const loadCatalog = useCallback(async (draft: HomeworkDraft) => {
    const requestId = ++catalogSequence.current;
    setCatalog([]); setCatalogError(''); setCatalogLoading(true);
    if (draft.kind === 'daily' && draft.skill === 'grammar') {
      try {
        const value = await window.api.get<CatalogOption[]>('/admin/grammar-diagnostic/catalog');
        if (requestId === catalogSequence.current) setCatalog(value);
      } catch (caught) {
        if (requestId === catalogSequence.current) setCatalogError(messageOf(caught));
      } finally {
        if (requestId === catalogSequence.current) setCatalogLoading(false);
      }
      return;
    }
    if (draft.kind === 'daily' && draft.skill === 'grammar_lesson') {
      try {
        const value = await window.api.get<ApiGetJson<'/admin/cohorts/{cohort_id}/grammar-lessons/catalog'>>(`/admin/cohorts/${encodeURIComponent(cohortId)}/grammar-lessons/catalog`);
        if (requestId === catalogSequence.current) setCatalog(value.map((row) => ({
          ...row, code: row.id, part: null, already_given: false, exam_only: false,
          reason: row.reason ?? null, focus: row.focus ?? null, article: row.article ?? null,
          cohort_ids: [], explanation_ready: false, explanation_state: 'not_applicable',
          explanation_count: null, explanation_ready_count: null, runtime: 'grammar_lesson',
          is_published: true, single_attempt_ready: false,
        })));
      } catch (caught) {
        if (requestId === catalogSequence.current) setCatalogError(messageOf(caught));
      } finally {
        if (requestId === catalogSequence.current) setCatalogLoading(false);
      }
      return;
    }
    if (draft.kind === 'daily' && draft.skill === 'listening' && draft.listeningLibrary === 'drill') {
      try {
        const payload = await window.api.get<{ items: Array<{ id: string; title: string; code: string; group: string | null; ready: boolean; dictation_ready: boolean }> }>(
          `/admin/cohorts/${encodeURIComponent(cohortId)}/listening-skill-drills`,
        );
        if (requestId === catalogSequence.current) setCatalog(payload.items.map((row) => ({
          ...row, category: row.group, part: null, lesson_no: null, already_given: false,
          exam_only: false, cohort_ids: [], reason: row.ready ? null : 'Thiếu audio',
          explanation_ready: false, explanation_state: 'none', explanation_count: null,
          explanation_ready_count: null, runtime: null, is_published: true, single_attempt_ready: false,
        })));
      } catch (caught) {
        if (requestId === catalogSequence.current) setCatalogError(messageOf(caught));
      } finally {
        if (requestId === catalogSequence.current) setCatalogLoading(false);
      }
      return;
    }
    let path = '';
    let kind = '';
    if (draft.kind === 'lesson') {
      path = `/admin/cohorts/${encodeURIComponent(cohortId)}/speaking-lesson-sets`; kind = 'lesson';
    } else if (draft.skill === 'speaking') {
      path = `/admin/cohorts/${encodeURIComponent(cohortId)}/speaking-topics?part=${draft.part}`; kind = 'speaking';
    } else if (draft.skill === 'course') {
      path = `/admin/cohorts/${encodeURIComponent(cohortId)}/course-banks`; kind = 'course';
    } else {
      path = `/admin/exam-content?kind=${draft.skill}`; kind = 'exam';
    }
    try {
      const value = await window.api.get<unknown>(path);
      if (requestId !== catalogSequence.current) return;
      const normalized = normalizeCatalog(value, kind, draft.skill, cohortId) as CatalogOption[] | null;
      if (!normalized) throw new Error('Dữ liệu kho nội dung không đúng định dạng.');
      setCatalog(normalized);
    } catch (caught) {
      if (requestId !== catalogSequence.current) return;
      setCatalogError(messageOf(caught));
    } finally {
      if (requestId === catalogSequence.current) setCatalogLoading(false);
    }
  }, [cohortId]);

  useEffect(() => {
    if (!editor) return;
    setQuestions([]); setQuestionsPerGive(1);
    void loadCatalog(editor);
  }, [editor?.kind, editor?.skill, editor?.part, editor?.listeningLibrary, Boolean(editor), loadCatalog]);

  const loadQuestions = useCallback(async (draft: HomeworkDraft) => {
    if (!draft.contentId) { setQuestions([]); return; }
    const requestId = ++questionSequence.current;
    setQuestions([]); setQuestionsLoading(true);
    const path = draft.kind === 'lesson'
      ? `/admin/cohorts/${encodeURIComponent(cohortId)}/speaking-lesson-sets/${encodeURIComponent(draft.contentId)}/questions`
      : `/admin/cohorts/${encodeURIComponent(cohortId)}/speaking-topics/${encodeURIComponent(draft.contentId)}/questions?part=${draft.part}`;
    try {
      const normalized = normalizeQuestions(await window.api.get<unknown>(path)) as { items: QuestionOption[]; questions_per_give: number } | null;
      if (requestId !== questionSequence.current) return;
      if (!normalized) throw new Error('Dữ liệu câu hỏi không đúng định dạng.');
      setQuestions(normalized.items);
      setQuestionsPerGive(normalized.questions_per_give);
    } catch (caught) {
      if (requestId === questionSequence.current) setEditor((current) => current ? { ...current, error: messageOf(caught) } : current);
    } finally {
      if (requestId === questionSequence.current) setQuestionsLoading(false);
    }
  }, [cohortId]);

  useEffect(() => {
    if (!editor || editor.questionMode !== 'manual' || !editor.contentId || (editor.skill !== 'speaking' && editor.kind !== 'lesson')) return;
    void loadQuestions(editor);
  }, [editor?.questionMode, editor?.contentId, editor?.kind, editor?.skill, editor?.part, loadQuestions]);

  useEffect(() => {
    previewAudio.current?.pause();
    previewAudio.current = null;
    setPreviewingQuestion(null);
  }, [editor?.questionMode, editor?.contentId, editor?.kind, editor?.skill, editor?.part]);

  useEffect(() => {
    coursePreviewSequence.current += 1;
    setCoursePreview(null); setCoursePreviewIndex(0); setCoursePreviewError('');
    setCoursePreviewLoading(false);
  }, [editor?.contentId, editor?.skill]);

  const renderNow = Date.now();
  const summary = assignmentSummary(assignments || [], renderNow);
  const visible = selectAssignments(assignments || [], { search, status }, renderNow) as ClassAssignment[];
  const pendingExplanationAssignments = useMemo(() => (assignments || []).filter((assignment) => {
    const policy = (assignment.content_config as { correction_policy?: { web_explanation_mode?: string; released_at?: string } }).correction_policy;
    return policy?.web_explanation_mode === 'admin_release' && !policy.released_at;
  }), [assignments]);
  const selectedCatalogItem = useMemo(
    () => catalog.find((item) => item.id === editor?.contentId) || null,
    [catalog, editor?.contentId],
  );
  const rawOpenDuplicate = useMemo(
    () => openDuplicateOf(assignments, editor) as ClassAssignment | null,
    [assignments, editor?.kind, editor?.skill, editor?.contentId],
  );
  const openDuplicate = useMemo(() => {
    if (!rawOpenDuplicate || !editor || !tracksGiveRequestId(editor.skill)) return rawOpenDuplicate;
    const dupReqId = typeof rawOpenDuplicate.content_config?.give_request_id === 'string'
      ? rawOpenDuplicate.content_config.give_request_id
      : '';
    if (!dupReqId) return rawOpenDuplicate;
    const validation = validateHomeworkDraft(editor, catalog, questions, questionsPerGive) as { ok: boolean; body?: Record<string, unknown> };
    if (!validation.ok || !validation.body) return rawOpenDuplicate;
    const pendingReqId = giveRequestIds.current[giveIntentKey(cohortId, validation.body)] || '';
    return pendingReqId && dupReqId === pendingReqId ? null : rawOpenDuplicate;
  }, [rawOpenDuplicate, editor, catalog, questions, questionsPerGive, cohortId]);
  const editingDrill = editor?.skill === 'listening' && editor.listeningLibrary === 'drill';
  const drillGroups = editingDrill ? [...new Set(catalog.flatMap((item) => item.category ? [item.category] : []))].sort() : [];
  const visibleCatalog = editingDrill && editor?.drillGroup
    ? catalog.filter((item) => item.category === editor.drillGroup) : catalog;
  const previewQuestion = coursePreview?.questions[coursePreviewIndex] || null;

  useEffect(() => {
    if (!openAssignmentId || !assignments || !onOpenSubmissions) return;
    const requested = assignments.find((assignment) => assignment.id === openAssignmentId);
    if (requested) onOpenSubmissions(requested);
    else { setBanner({ kind: 'error', text: 'Không tìm thấy bài giao cần mở trong lớp này.' }); onOpenAssignmentMissing?.(); }
  }, [assignments, onOpenSubmissions, onOpenAssignmentMissing, openAssignmentId]);

  const canonicalMutation = async (success: string, { preserveOtherClass = false }: { preserveOtherClass?: boolean } = {}) => {
    setMissingBackfill(null);
    if (!preserveOtherClass) {
      lastGive.current = null;
      otherClassResultsRef.current = {};
      lastEditor.current = null;
      setCanGiveNext(false);
      setCanGiveOtherClass(false);
      setOtherClassModal(null);
    }
    const canonical = await loadAssignments(true);
    onMutation();
    setBanner(canonical ? { kind: 'success', text: success } : { kind: 'error', text: `${success} Chưa đọc lại được danh sách chuẩn.` });
    return canonical;
  };

  useEffect(() => {
    otherClassSequence.current += 1;
    lastGive.current = null;
    otherClassResultsRef.current = {};
    lastEditor.current = null;
    setCanGiveNext(false);
    setCanGiveOtherClass(false);
    setOtherClassModal(null);
  }, [cohortId, courseId]);

  const loadOtherClassCohorts = useCallback(async () => {
    if (!courseId) return;
    const requestId = ++otherClassSequence.current;
    setOtherClassModal((current) => current
      ? { ...current, loading: true, loadError: '' }
      : { loading: true, loadError: '', cohorts: [], selectedIds: [], submitting: false, results: { ...otherClassResultsRef.current } });
    try {
      const payload = await getAdminCohorts({ isActive: true, courseId });
      if (requestId !== otherClassSequence.current) return;
      const normalized = normalizeCohortsPayload(payload) as { cohorts: OtherClassCohortOption[] };
      const cohorts = (normalized.cohorts || []).filter(
        (item) => item.id !== cohortId && item.is_active !== false && item.course_id === courseId,
      );
      setOtherClassModal((current) => current
        ? { ...current, loading: false, loadError: '', cohorts }
        : { loading: false, loadError: '', cohorts, selectedIds: [], submitting: false, results: { ...otherClassResultsRef.current } });
    } catch (caught) {
      if (requestId !== otherClassSequence.current) return;
      setOtherClassModal((current) => current
        ? { ...current, loading: false, loadError: messageOf(caught) }
        : null);
    }
  }, [cohortId, courseId]);

  const openOtherClassModal = () => {
    if (!courseId || !lastGive.current || lastGive.current.cohortId !== cohortId || busy) return;
    setOtherClassModal({
      loading: true,
      loadError: '',
      cohorts: [],
      selectedIds: [],
      submitting: false,
      results: { ...otherClassResultsRef.current },
    });
    void loadOtherClassCohorts();
  };

  const closeOtherClassModal = () => {
    if (otherClassModal?.submitting) return;
    otherClassSequence.current += 1;
    setOtherClassModal(null);
  };

  const sendOtherClassTargets = async (targetIds: string[]) => {
    const give = lastGive.current;
    if (!courseId || !give || give.cohortId !== cohortId || !targetIds.length) return;
    const seq = otherClassSequence.current;
    const hasRequestId = typeof give.body.give_request_id === 'string' && give.body.give_request_id.trim().length > 0;
    setOtherClassModal((current) => current ? { ...current, submitting: true } : current);
    try {
      for (const targetId of targetIds) {
        if (seq !== otherClassSequence.current) return;
        setOtherClassModal((current) => current ? {
          ...current,
          results: { ...current.results, [targetId]: { status: 'sending' } },
        } : current);
        const baseOtherBody = buildOtherClassGive(give.body, '') as Record<string, unknown>;
        const reqKey = hasRequestId ? giveIntentKey(targetId, baseOtherBody) : '';
        const reqId = hasRequestId
          ? (giveRequestIds.current[reqKey] ||= crypto.randomUUID())
          : '';
        const payload = buildOtherClassGive(give.body, reqId) as Record<string, unknown>;
        try {
          const result = await window.api.post<{ student_count?: number; unactivated_count?: number; replayed?: boolean }>(
            `/admin/cohorts/${encodeURIComponent(targetId)}/assignments`,
            payload,
          );
          if (reqKey) delete giveRequestIds.current[reqKey];
          if (seq !== otherClassSequence.current) return;
          const nextResult: OtherClassResult = {
            status: 'success',
            studentCount: result?.student_count || 0,
            unactivatedCount: result?.unactivated_count || 0,
          };
          otherClassResultsRef.current = { ...otherClassResultsRef.current, [targetId]: nextResult };
          setOtherClassModal((current) => current ? {
            ...current,
            selectedIds: current.selectedIds.filter((id) => id !== targetId),
            results: { ...current.results, [targetId]: nextResult },
          } : current);
        } catch (caught) {
          const errStatus = httpStatusOf(caught);
          if (reqKey && isClientErrorStatus(errStatus)) {
            delete giveRequestIds.current[reqKey];
          }
          if (seq !== otherClassSequence.current) return;
          const msg = reqKey && errStatus === null ? LOST_REPLY_MESSAGE : messageOf(caught);
          const isAlready = errStatus === 409 && msg.includes('đã được giao');
          const nextResult: OtherClassResult = isAlready
            ? { status: 'already', message: msg }
            : { status: 'error', message: msg };
          otherClassResultsRef.current = { ...otherClassResultsRef.current, [targetId]: nextResult };
          setOtherClassModal((current) => current ? {
            ...current,
            selectedIds: isAlready ? current.selectedIds.filter((id) => id !== targetId) : current.selectedIds,
            results: { ...current.results, [targetId]: nextResult },
          } : current);
        }
      }
    } finally {
      if (seq === otherClassSequence.current) {
        setOtherClassModal((current) => current ? { ...current, submitting: false } : current);
      }
    }
  };

  const submitHomework = async (event: FormEvent) => {
    event.preventDefault();
    if (!editor || busy) return;
    if (editor.kind !== 'lesson') {
      const yearError = checkDueDateYear(editor.dueDate);
      if (yearError) { setEditor({ ...editor, error: yearError }); return; }
    }
    const validation = validateHomeworkDraft(editor, catalog, questions, questionsPerGive) as { ok: boolean; error?: string; field?: string; body?: Record<string, unknown> };
    if (!validation.ok || !validation.body) {
      setEditor({ ...editor, error: validation.error || 'Bài giao không hợp lệ.' });
      if (validation.field === 'title') titleInputRef.current?.focus();
      return;
    }
    // Same request id for a retry of the SAME (cohort, content) give (lost reply / 5xx);
    // keep Grammar Diagnostic unchanged (no give_request_id).
    const intentKey = tracksGiveRequestId(editor.skill) ? giveIntentKey(cohortId, validation.body) : '';
    if (intentKey) {
      validation.body.give_request_id = (giveRequestIds.current[intentKey] ||= crypto.randomUUID());
    }
    setBusy(true);
    const submittedBody = validation.body;
    try {
      const result = await window.api.post<{
        id?: string;
        student_count?: number;
        unactivated_count?: number;
        replayed?: boolean;
        content_config?: Record<string, unknown>;
      }>(`/admin/cohorts/${encodeURIComponent(cohortId)}/assignments`, submittedBody);
      if (intentKey) delete giveRequestIds.current[intentKey];
      lastGive.current = { cohortId, body: submittedBody };
      lastEditor.current = { cohortId, draft: editor };
      otherClassResultsRef.current = {};
      closeEditor();
      const studentCount = result?.student_count || 0;
      const base = result?.replayed
        ? `Bài đã được giao từ lần trước cho ${studentCount} học viên.`
        : `Đã giao bài cho ${studentCount} học viên.`;
      const canonical = await canonicalMutation(base, { preserveOtherClass: true });
      if (
        lastGive.current?.cohortId === cohortId
        && submittedBody.skill === 'speaking'
        && submittedBody.question_ids == null
      ) {
        const created = typeof result?.id === 'string' && result.id
          ? canonical?.find((item) => item.id === result.id)
          : canonical?.find((item) => item.content_id === submittedBody.content_id && item.title === submittedBody.title);
        const rawIds = Array.isArray(created?.content_config?.question_ids)
          ? created.content_config.question_ids
          : result?.content_config?.question_ids;
        const resolvedIds = Array.isArray(rawIds)
          ? rawIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
          : [];
        if (resolvedIds.length > 0) {
          lastGive.current = {
            cohortId,
            body: { ...lastGive.current.body, question_ids: resolvedIds },
          };
        }
      }
      if (lastEditor.current?.cohortId === cohortId) setCanGiveNext(true);
      if (courseId && lastGive.current?.cohortId === cohortId) setCanGiveOtherClass(true);
      if (canonical && result?.unactivated_count) setBanner({ kind: 'error', text: `${base} ${result.unactivated_count} bạn chưa kích hoạt nên chưa nhận được bài.` });
    } catch (caught) {
      const errStatus = httpStatusOf(caught);
      if (intentKey && isClientErrorStatus(errStatus)) {
        delete giveRequestIds.current[intentKey];
      }
      const lostReply = Boolean(intentKey && errStatus === null);
      const msg = lostReply ? LOST_REPLY_MESSAGE : messageOf(caught);
      setEditor({ ...editor, error: msg });
      if (lostReply) void loadAssignments(true);
    }
    finally { setBusy(false); }
  };

  const applyWriteBanner = async (
    baseMsg: string,
    assignment: ClassAssignment,
    result: { audit_logged?: boolean; missing_students?: number | null; missing_students_error?: boolean } | null | undefined,
    { auditFailureText }: { auditFailureText?: string } = {},
  ) => {
    const canonical = await canonicalMutation(baseMsg);
    const notes: string[] = [];
    let kind: 'success' | 'error' = canonical ? 'success' : 'error';
    let lead = baseMsg;
    if (result?.audit_logged === false && auditFailureText) {
      lead = auditFailureText;
      kind = 'error';
    }
    if (result?.missing_students_error) {
      notes.push('Chưa đếm được học viên thiếu bài.');
      kind = 'error';
      setMissingBackfill(null);
    } else if (typeof result?.missing_students === 'number' && result.missing_students > 0) {
      notes.push(`${result.missing_students} học viên trong lớp chưa có bài này.`);
      setMissingBackfill(assignment);
    } else {
      setMissingBackfill(null);
    }
    if (result?.audit_logged === false || notes.length) {
      const reloadSuffix = canonical ? '' : ' Chưa đọc lại được danh sách chuẩn.';
      setBanner({ kind, text: `${lead}${notes.length ? ` ${notes.join(' ')}` : ''}${reloadSuffix}` });
    }
  };

  const setAssignmentStatus = async (
    assignment: ClassAssignment,
    next: 'published' | 'archived',
    confirmOpts?: { openedUnsubmitted: number | null; countFailed: boolean },
  ) => {
    if (busy && !confirmOpts) return;
    setBusy(true); setBanner(null); setMissingBackfill(null);
    try {
      const result = await window.api.patch<{ missing_students?: number | null; missing_students_error?: boolean }>(
        `/admin/cohorts/${encodeURIComponent(cohortId)}/assignments/${encodeURIComponent(assignment.id)}`,
        {
          status: next,
          ...(confirmOpts ? {
            confirm_close: true,
            confirmed_opened_unsubmitted: confirmOpts.openedUnsubmitted,
            confirmed_count_failed: confirmOpts.countFailed,
          } : {}),
        },
      );
      setCloseConfirm(null);
      if (next === 'archived') {
        await canonicalMutation('Đã đóng bài. Học viên không còn thấy bài này.');
      } else {
        await applyWriteBanner('Đã mở lại bài giao.', assignment, result);
      }
    } catch (caught) {
      const detail = errorDetail(caught) as { needs_confirm?: boolean; opened_unsubmitted?: number | null; count_failed?: boolean; message?: string } | null;
      if (next === 'archived' && detail?.needs_confirm) {
        setCloseConfirm({
          assignment,
          message: typeof detail.message === 'string' && detail.message ? detail.message : 'Đóng bài này?',
          openedUnsubmitted: typeof detail.opened_unsubmitted === 'number' ? detail.opened_unsubmitted : null,
          countFailed: Boolean(detail.count_failed),
          counted: true,
        });
      } else {
        setCloseConfirm(null);
        setBanner({ kind: 'error', text: detail?.message || messageOf(caught) });
      }
    }
    finally { setBusy(false); }
  };

  const releaseClassExplanations = async () => {
    if (!confirm || confirm.kind !== 'release-explanations' || busy) return;
    const assignment = confirm.assignment;
    setConfirm(null);
    setBusy(true); setBanner(null); setMissingBackfill(null);
    try {
      await window.api.patch(`/admin/mock-corrections/class-assignments/${encodeURIComponent(assignment.id)}`, { release_now: true });
      await canonicalMutation('Đã duyệt web explanation cho bài giao.');
    } catch (caught) { setBanner({ kind: 'error', text: messageOf(caught) }); }
    finally { setBusy(false); }
  };

  const deleteAssignment = async () => {
    if (!confirm || busy) return;
    const assignment = confirm.assignment;
    setConfirm(null); setBusy(true); setBanner(null); setMissingBackfill(null);
    try {
      await window.api.delete(`/admin/cohorts/${encodeURIComponent(cohortId)}/assignments/${encodeURIComponent(assignment.id)}`);
      await canonicalMutation('Đã xóa bài giao chưa có bài nộp.');
    } catch (caught) {
      const statusCode = caught && typeof caught === 'object' ? Number((caught as { status?: unknown }).status) : 0;
      if (statusCode === 409 && assignment.status !== 'archived') {
        // Offer to close, never close on a click that said "Xóa".
        setCloseConfirm({ assignment, message: messageOf(caught), openedUnsubmitted: null, countFailed: false, counted: false });
        void loadAssignments(true);
      } else {
        setBanner({ kind: 'error', text: messageOf(caught) });
      }
    }
    finally { setBusy(false); }
  };

  const openDue = (assignment: ClassAssignment) => {
    const parts = dueParts(assignment.due_at);
    setDueEditor({ assignment, dueDate: parts.date, dueTime: parts.time, confirmed: null, warning: '', error: '' });
  };

  const saveDue = async () => {
    if (!dueEditor || busy) return;
    const date = dueEditor.dueDate || null;
    const yearError = checkDueDateYear(date);
    if (yearError) { setDueEditor({ ...dueEditor, error: yearError }); return; }
    const time = date ? dueEditor.dueTime || '19:00' : null;
    const confirmed = dueEditor.confirmed?.date === date && dueEditor.confirmed?.time === time ? dueEditor.confirmed : null;
    setBusy(true);
    try {
      const result = await window.api.patch<{ due_at?: string | null; audit_logged?: boolean; missing_students?: number | null; missing_students_error?: boolean }>(`/admin/cohorts/${encodeURIComponent(cohortId)}/assignments/${encodeURIComponent(dueEditor.assignment.id)}/due`, {
        due_date: date, due_time: time, expected_due_at: dueEditor.assignment.due_at,
        confirm_rewrites: Boolean(confirmed), confirmed_flips: confirmed?.flips || null,
        confirmed_opened_unsubmitted: confirmed ? confirmed.openedUnsubmitted : null,
      });
      const editedAssignment = dueEditor.assignment;
      setDueEditor(null);
      await applyWriteBanner(
        result?.due_at ? 'Đã đổi hạn theo giờ Việt Nam.' : 'Đã bỏ hạn nộp.',
        editedAssignment,
        result,
        { auditFailureText: 'Đã đổi hạn nhưng không ghi được nhật ký thao tác.' },
      );
      if (logOpen) void loadLog();
    } catch (caught) {
      const detail = errorDetail(caught) as { needs_confirm?: boolean; stale_confirmation?: boolean; flips?: { to_ontime?: number; to_late?: number }; opened_unsubmitted?: number; conflict?: boolean; current_due_at?: string | null; message?: string } | null;
      if (detail?.needs_confirm && detail.flips) {
        const flips = { to_ontime: Number(detail.flips.to_ontime || 0), to_late: Number(detail.flips.to_late || 0) };
        const openedUnsubmitted = Number(detail.opened_unsubmitted || 0);
        const clauses: string[] = [];
        if (flips.to_ontime || flips.to_late) {
          clauses.push(`${flips.to_ontime} lượt trễ sẽ thành đúng hạn; ${flips.to_late} lượt đúng hạn sẽ thành trễ.`);
        }
        if (openedUnsubmitted > 0) {
          clauses.push(`${openedUnsubmitted} em đã mở bài mà chưa nộp. Bài nộp sau hạn mới sẽ không được tính.`);
        }
        setDueEditor({
          ...dueEditor,
          confirmed: { date, time, flips, openedUnsubmitted },
          warning: `${detail.stale_confirmation ? 'Số lượt vừa thay đổi. ' : ''}${clauses.join(' ')} Bấm “Vẫn đổi hạn” nếu chấp nhận.`,
          error: '',
        });
      } else if (detail?.conflict && Object.prototype.hasOwnProperty.call(detail, 'current_due_at')) {
        const current = typeof detail.current_due_at === 'string' ? detail.current_due_at : null;
        setDueEditor({
          ...dueEditor,
          assignment: { ...dueEditor.assignment, due_at: current },
          confirmed: null,
          warning: `Hạn đã đổi ở nơi khác thành ${formatDue(current)}. Hệ thống đã nạp mốc hiện tại; kiểm tra lại hạn bạn muốn rồi bấm “Đổi hạn” lần nữa.`,
          error: '',
        });
        void loadAssignments(true);
      } else {
        setDueEditor({ ...dueEditor, confirmed: null, warning: '', error: detail?.message || messageOf(caught) });
        if (detail?.conflict) {
          setDueEditor(null);
          void loadAssignments(true);
          setBanner({ kind: 'error', text: 'Hạn vừa đổi ở nơi khác. Đã tải lại danh sách; mở lại hộp đổi hạn để tiếp tục.' });
        }
      }
    } finally { setBusy(false); }
  };

  const doBackfill = async () => {
    if (!backfill || busy) return;
    const subset = backfill.assignment.recipient_scope === 'subset';
    if (subset && !backfill.studentIds.length) { setBackfill({ ...backfill, error: 'Chọn ít nhất một học viên cần thêm.' }); return; }
    setBusy(true);
    try {
      const result = await window.api.post<{ added?: number; student_count?: number }>(`/admin/cohorts/${encodeURIComponent(cohortId)}/assignments/${encodeURIComponent(backfill.assignment.id)}/backfill`, subset ? { student_ids: backfill.studentIds } : {});
      setBackfill(null);
      setMissingBackfill(null);
      await canonicalMutation(result?.added ? `Đã thêm ${result.added} học viên vào bài này.` : 'Mọi học viên phù hợp đều đã có bài này.');
    } catch (caught) { setBackfill({ ...backfill, error: messageOf(caught) }); }
    finally { setBusy(false); }
  };

  const loadLog = useCallback(async (before?: string | null) => {
    const requestId = ++logSequence.current;
    setLogLoading(true); setLogError('');
    try {
      const path = `/admin/cohorts/${encodeURIComponent(cohortId)}/action-log${before ? `?before=${encodeURIComponent(before)}` : ''}`;
      const normalized = normalizeActionLog(await window.api.get<unknown>(path)) as ActionLogPayload | null;
      if (requestId !== logSequence.current) return;
      if (!normalized) throw new Error('Dữ liệu nhật ký không đúng định dạng.');
      setActionLog((current) => before && current ? { ...normalized, actions: [...current.actions, ...normalized.actions] } : normalized);
    } catch (caught) { if (requestId === logSequence.current) setLogError(messageOf(caught)); }
    finally { if (requestId === logSequence.current) setLogLoading(false); }
  }, [cohortId]);

  const stopQuestionPreview = () => {
    if (previewAudio.current) {
      previewAudio.current.pause();
      previewAudio.current.currentTime = 0;
      previewAudio.current = null;
    }
    setPreviewingQuestion(null);
  };
  const loadCoursePreview = async () => {
    if (!editor?.contentId || coursePreviewLoading) return;
    const selectedContentId = editor.contentId;
    const requestId = ++coursePreviewSequence.current;
    setCoursePreviewLoading(true); setCoursePreviewError('');
    try {
      const value = await window.api.get<CourseBankPreview>(`/admin/cohorts/${encodeURIComponent(cohortId)}/course-banks/${encodeURIComponent(selectedContentId)}/preview`);
      if (requestId !== coursePreviewSequence.current) return;
      if (!value || !Array.isArray(value.questions) || value.bank_id !== selectedContentId) {
        throw new Error('Dữ liệu xem trước không đúng bộ bài tập đã chọn.');
      }
      setCoursePreview(value); setCoursePreviewIndex(0);
    } catch (caught) {
      if (requestId === coursePreviewSequence.current) setCoursePreviewError(messageOf(caught));
    } finally {
      if (requestId === coursePreviewSequence.current) setCoursePreviewLoading(false);
    }
  };
  const closeEditor = () => {
    stopQuestionPreview(); setCoursePreview(null); setCoursePreviewError('');
    setEditor(null);
  };
  const openNextHomework = () => {
    const last = lastEditor.current;
    if (!last || last.cohortId !== cohortId || busy) return;
    setEditor(nextHomeworkDraft(last.draft, members) as HomeworkDraft);
  };
  const toggleQuestion = (id: string) => setEditor((current) => current ? { ...current, questionIds: current.questionIds.includes(id) ? current.questionIds.filter((item) => item !== id) : [...current.questionIds, id], error: '' } : current);
  const toggleQuestionPreview = (question: QuestionOption) => {
    if (!question.audio_url) return;
    if (previewingQuestion === question.id && previewAudio.current) {
      stopQuestionPreview(); return;
    }
    previewAudio.current?.pause();
    const audio = new Audio(question.audio_url);
    previewAudio.current = audio; setPreviewingQuestion(question.id);
    const clear = () => { if (previewAudio.current === audio) { previewAudio.current = null; setPreviewingQuestion(null); } };
    audio.addEventListener('ended', clear, { once: true });
    audio.addEventListener('error', clear, { once: true });
    void audio.play().catch(clear);
  };
  const toggleRecipient = (id: string) => setEditor((current) => current ? { ...current, studentIds: current.studentIds.includes(id) ? current.studentIds.filter((item) => item !== id) : [...current.studentIds, id], error: '' } : current);

  return (
    <section id="acx-panel-homework" className="acd-workspace ach-workspace" role="tabpanel" aria-labelledby="acx-tab-homework">
      <div className="acx-section-head"><div><p className="acd-eyebrow">Công việc của lớp</p><h2>Bài tập</h2><p>Theo dõi hạn, phạm vi người nhận và tình hình nộp. Hạn được đặt theo giờ Việt Nam.</p></div><div className="ach-section-actions">{Boolean(assignments && !error && !archived) && <button className="adm-btn-secondary" type="button" onClick={() => setDueShiftOpen(true)} disabled={busy}>Dời hạn nhiều bài</button>}<a className="adm-btn-secondary" href={assignmentHref({ view: 'so-giao', cohort: cohortId })}>Bài Writing đã giao: đổi hạn, xoá</a><a className="adm-btn-secondary" href={assignmentHref({}, { cohortId })}>Giao Writing cho lớp</a><button className="adm-btn-primary" type="button" onClick={() => setEditor(homeworkDraft() as HomeworkDraft)} disabled={busy}>Giao bài lớp</button></div></div>
      <StatusBanner banner={banner} action={(missingBackfill || (canGiveNext && lastEditor.current?.cohortId === cohortId))
        ? <div className="ach-banner-action">
          {missingBackfill && <button className="adm-btn-secondary adm-btn-sm" type="button" onClick={() => setBackfill({ assignment: missingBackfill, studentIds: [], error: '' })} disabled={busy}>Bù học viên vào bài đã giao</button>}
          {canGiveNext && lastEditor.current?.cohortId === cohortId && <button className="adm-btn-secondary adm-btn-sm" type="button" onClick={openNextHomework} disabled={busy}>Giao thêm bài cho lớp này</button>}
          {canGiveNext && lastEditor.current?.cohortId === cohortId && canGiveOtherClass && Boolean(courseId) && lastGive.current?.cohortId === cohortId
            && <button className="adm-btn-secondary adm-btn-sm" type="button" onClick={openOtherClassModal} disabled={busy}>Giao bài này cho lớp khác</button>}
        </div>
        : null}
      />
      <ExerciseBookAdminEntry cohortId={cohortId} />
      {pendingExplanationAssignments.length ? <section className="acd-warning"><strong>Đang chờ duyệt web explanation</strong><div className="ach-section-actions">{pendingExplanationAssignments.map((assignment) => <button className="adm-btn-secondary adm-btn-sm" type="button" key={assignment.id} disabled={busy} onClick={() => setConfirm({ kind: 'release-explanations', assignment })}>{assignment.title}</button>)}</div></section> : null}
      {reconcileFailed && <div className="acd-warning" role="alert">Chưa đối chiếu được một số bài đã nộp; các con số bên dưới có thể còn thiếu. Tải lại để thử đối chiếu lại.</div>}
      {membershipDegraded && <div className="acd-warning" role="alert">Chưa đọc được trạng thái rời lớp; học viên đã rời có thể vẫn đang được tính là chưa nộp.</div>}
      {error && <div className={assignments ? 'acd-warning' : 'acd-state is-error'} role="alert"><strong>Không đọc được danh sách bài giao</strong><span>{error}{assignments ? ' Danh sách dưới đây là ảnh chụp trước đó.' : ''}</span><button className="adm-btn-secondary" type="button" onClick={() => void loadAssignments()} disabled={loading}>Thử lại</button></div>}
      <div className="acd-kpis" aria-label="Tóm tắt bài tập"><div className="acd-kpi"><span>Đang mở</span><strong>{assignments ? summary.open : '—'}</strong></div><div className="acd-kpi"><span>Sắp đến hạn</span><strong>{assignments ? summary.dueSoon : '—'}</strong></div><div className="acd-kpi"><span>Hết hạn</span><strong>{assignments ? summary.overdue : '—'}</strong></div><div className="acd-kpi"><span>Đã đóng</span><strong>{assignments ? summary.closed : '—'}</strong></div></div>
      <div className="acx-roster-toolbar"><Field label="Tìm bài tập"><input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Tên bài, kỹ năng…" /></Field><Field label="Trạng thái"><select value={status} onChange={(event) => setStatus(event.target.value)}><option value="all">Tất cả</option><option value="open">Đang mở</option><option value="due-soon">Sắp đến hạn</option><option value="overdue">Hết hạn</option><option value="archived">Đã đóng</option></select></Field><span>{visible.length} / {assignments?.length || 0} bài</span></div>
      {loading && !assignments ? <div className="acd-state"><strong>Đang tải bài giao…</strong><span>Hệ thống đang cập nhật trạng thái từ các lượt hoàn thành trước khi hiển thị.</span></div> : assignments && !assignments.length ? <div className="acd-state"><strong>Chưa giao bài nào</strong><span>Giao bài đầu tiên để học viên thấy công việc trong Lớp của tôi.</span></div> : assignments && !visible.length ? <div className="acd-state"><strong>Không có bài khớp bộ lọc</strong><span>Thử đổi từ khoá hoặc trạng thái.</span></div> : assignments ? <div className="acd-table-scroll" tabIndex={0} role="region" aria-label="Bảng bài tập của lớp, có thể cuộn ngang"><table className="acd-table ach-table"><thead><tr><th>Bài giao</th><th>Hạn nộp</th><th>Tình hình nộp</th><th><span className="sr-only">Thao tác</span></th></tr></thead><tbody>{visible.map((assignment) => { const state = statusOf(assignment, renderNow); const progress = assignment.progress; return <tr key={assignment.id}><td><div className="ach-title"><strong>{assignment.title}</strong><span className={`adm-status-pill ${state.tone}`}>{state.label}</span></div><small>{assignmentSub(assignment)} · {assignment.recipient_scope === 'subset' ? 'Theo nhóm' : 'Cả lớp'}</small></td><td className="ach-due-cell"><strong>{formatDue(assignment.due_at)}</strong><small>Giờ Việt Nam</small></td><td className="ach-progress-cell">{progress ? <div className="ach-progress"><strong>{progress.submitted}/{progress.assigned} đã nộp</strong>{progress.late > 0 && <span>{progress.late} nộp trễ</span>}{progress.missing > 0 && <span className="is-warning">{progress.missing} chưa nộp, đã quá hạn</span>}{progress.no_account > 0 && <span>{progress.no_account} chưa kích hoạt</span>}{progress.left > 0 && <span className="is-left">{progress.left} đã rời lớp</span>}</div> : <span className="acd-unknown">Không đọc được</span>}</td><td><div className="ach-actions"><button className="adm-btn-primary adm-btn-sm" type="button" onClick={() => onOpenSubmissions?.(assignment)}>Nhận bài</button><button className="adm-btn-secondary adm-btn-sm" type="button" onClick={() => setBackfill({ assignment, studentIds: [], error: '' })} disabled={busy}>Bù học viên</button><button className="adm-btn-secondary adm-btn-sm" type="button" onClick={() => openDue(assignment)} disabled={busy}>Đổi hạn</button>{assignment.status === 'archived' ? <button className="adm-btn-secondary adm-btn-sm" type="button" onClick={() => void setAssignmentStatus(assignment, 'published')} disabled={busy}>Mở lại</button> : progress == null || progress.submitted > 0 || assignment.timed_started_at ? <button className="adm-btn-secondary adm-btn-sm" type="button" onClick={() => void setAssignmentStatus(assignment, 'archived')} disabled={busy}>Đóng bài</button> : <button className="adm-btn-secondary adm-btn-sm" type="button" onClick={() => setConfirm({ kind: 'delete', assignment })} disabled={busy}>Xóa</button>}</div></td></tr>; })}</tbody></table></div> : null}

      <details className="ach-log" open={logOpen} onToggle={(event) => { const open = event.currentTarget.open; setLogOpen(open); if (open && !actionLog && !logLoading) void loadLog(); }}><summary>Nhật ký thao tác — đổi hạn và trả bài</summary><div>{logLoading && !actionLog ? <p className="acd-muted">Đang tải…</p> : logError ? <div className="acd-inline-error" role="alert">Không đọc được nhật ký: {logError}</div> : actionLog && !actionLog.actions.length ? <p className="acd-muted">Chưa có thao tác nào được ghi.</p> : actionLog ? <>{actionLog.actions.map((row) => { const detail = actionDetail(row); return <article className="ach-log-row" key={row.id}><time>{formatLogWhen(row.created_at)}</time><div><strong>{row.action === 'due_change' ? 'Đổi hạn nộp' : row.action === 'return_work' ? 'Trả bài cho học viên' : row.action}</strong><span>{[row.assignment_title, row.student_name].filter(Boolean).join(' · ') || 'Không rõ đối tượng'} · {row.actor_email || 'không rõ ai'}</span>{detail && <small>{detail}</small>}</div></article>; })}{actionLog.has_more && actionLog.next_before && <button className="adm-btn-secondary" type="button" onClick={() => void loadLog(actionLog.next_before)} disabled={logLoading}>Xem thao tác cũ hơn</button>}</> : null}</div></details>

      <Dialog open={Boolean(editor)} title="Giao bài mới" description="Chọn nội dung, kiểm tra đề, người nhận và hạn trước khi ghi vào sổ bài giao." busy={busy} onClose={closeEditor} panelClassName="ach-assignment-dialog" actions={<>{editor?.error && <div className="acd-inline-error" role="alert">{editor.error}</div>}<button className="adm-btn-secondary" type="button" onClick={closeEditor} disabled={busy}>Hủy</button><button className="adm-btn-primary" type="submit" form="ach-homework-form" disabled={busy || catalogLoading}>{busy ? 'Đang giao…' : `${openDuplicate ? 'Vẫn g' : 'G'}${editor?.recipientScope === 'subset' ? `iao cho ${editor.studentIds.length} học viên` : 'iao cho cả lớp'}`}</button></>}>
        <form id="ach-homework-form" className="acd-form ach-form" onSubmit={submitHomework}>
          <div className="ach-kind" role="radiogroup" aria-label="Loại bài"><label><input type="radio" name="ach-homework-kind" checked={editor?.kind === 'daily'} onChange={() => editor && setEditor(clearHomeworkContent({ ...editor, kind: 'daily', contentId: '', questionIds: [], error: '', dictationRequired: false, dictationPreferred: false, dictationMode: 'none' }) as HomeworkDraft)} />Bài hằng ngày</label><label><input type="radio" name="ach-homework-kind" checked={editor?.kind === 'lesson'} onChange={() => editor && setEditor(clearHomeworkContent({ ...editor, kind: 'lesson', skill: 'speaking', contentId: '', questionIds: [], error: '', dictationRequired: false, dictationPreferred: false, dictationMode: 'none' }) as HomeworkDraft)} />Bài sau buổi học</label></div>
          {editor?.kind === 'daily' && <Field label="Kỹ năng"><select value={editor.skill} onChange={(event) => setEditor(clearHomeworkContent({ ...editor, skill: event.target.value as HomeworkDraft['skill'], dictationRequired: false, dictationPreferred: false, dictationMode: 'none' }) as HomeworkDraft)}><option value="speaking">Speaking</option><option value="reading">Reading</option><option value="listening">Listening</option><option value="course">Bài tập theo buổi</option><option value="grammar">Grammar Diagnostic</option><option value="grammar_lesson">Grammar lesson B01–B30</option></select></Field>}
          {editor?.skill === 'speaking' && editor.kind === 'daily' && <div className="acx-form-row"><Field label="Kiểu luyện"><select value={editor.mode} onChange={(event) => setEditor({ ...editor, mode: event.target.value as HomeworkDraft['mode'], error: '' })}><option value="practice">Luyện tập</option><option value="test_part">Luyện từng Part</option></select></Field><Field label="Part"><select value={editor.part} onChange={(event) => setEditor(clearHomeworkContent({ ...editor, part: event.target.value as HomeworkDraft['part'] }) as HomeworkDraft)}><option value="1">Part 1</option><option value="2">Part 2</option><option value="3">Part 3</option></select></Field></div>}
          {editor?.skill === 'listening' && <Field label="Kho Listening">
            <select value={editor.listeningLibrary || 'exam'} onChange={(event) => setEditor(clearHomeworkContent({
              ...editor, listeningLibrary: event.target.value as 'exam' | 'drill', drillGroup: '',
              dictationRequired: false, dictationPreferred: false, dictationMode: 'none', deliveryMode: 'standard', webExplanationMode: 'disabled',
            }) as HomeworkDraft)}><option value="exam">Kho đề Listening</option><option value="drill">Luyện kỹ năng</option></select>
          </Field>}
          {editingDrill && editor && drillGroups.length > 0 && <Field label="Dạng kỹ năng">
            <select value={editor.drillGroup || ''} onChange={(event) => setEditor(clearHomeworkContent({
              ...editor, drillGroup: event.target.value, dictationRequired: false, dictationPreferred: false, dictationMode: 'none',
            }) as HomeworkDraft)}><option value="">Tất cả dạng</option>{drillGroups.map((group) => <option key={group}>{group}</option>)}</select>
          </Field>}
          <Field label={editor?.kind === 'lesson' ? 'Bộ đề của buổi' : editor?.skill === 'course' ? 'Bộ bài tập' : editor?.skill === 'speaking' ? 'Chủ đề' : editor?.skill === 'grammar_lesson' ? 'Bài Grammar' : 'Đề'} hint={catalogError || undefined}><select value={editor?.contentId || ''} onChange={(event) => { if (!editor) return; coursePreviewSequence.current += 1; setCoursePreviewLoading(false); setEditor(pickHomeworkContent(editor, catalog.find((item) => item.id === event.target.value) || null) as HomeworkDraft); }} disabled={catalogLoading || Boolean(catalogError)}><option value="">{catalogLoading ? 'Đang tải…' : 'Chọn nội dung'}</option>{visibleCatalog.map((item) => <option key={item.id} value={item.id} disabled={!item.ready || (item.already_given && !item.can_regive)}>{editor?.skill === 'grammar_lesson' ? '' : item.lesson_no != null ? `Buổi ${item.lesson_no} · ` : ''}{item.code ? `${item.code} · ` : ''}{item.title}{item.category ? ` · ${item.category}` : ''}{item.reason ? ` · ${item.reason}` : ''}</option>)}</select></Field>
          {selectedCatalogItem?.already_given && selectedCatalogItem.can_regive && <div className="acd-warning" role="status"><strong>{(() => { const day = vietnamDateLabel(selectedCatalogItem.last_given_at); return day ? `Lớp này đã được giao bài này ngày ${day}.` : 'Lớp này đã từng được giao bài này.'; })()}</strong> Giao lại sẽ tạo một bài giao mới; học viên làm lại từ đầu, kết quả lần trước vẫn giữ nguyên.</div>}
          {openDuplicate && <div className="acd-warning" role="status">
            <span>{`Lớp đang có bài giao "${openDuplicate.title}"${openDuplicate.due_at ? ` (hạn ${formatDue(openDuplicate.due_at)})` : ''} cho đúng đề này, chưa đóng. Giao thêm sẽ tạo thẻ thứ hai cho học viên.`}</span>
            {onOpenSubmissions && <button className="adm-btn-secondary adm-btn-sm" type="button" onClick={() => { const target = openDuplicate; closeEditor(); onOpenSubmissions(target); }}>Mở bài cũ</button>}
          </div>}
          {editingDrill && editor && <div className="ach-correction-policy">
            <label><input type="checkbox" checked={editor.dictationRequired === true} disabled={!selectedCatalogItem?.dictation_ready}
              onChange={(event) => setEditor({ ...editor, dictationRequired: event.target.checked, dictationPreferred: event.target.checked, error: '' })} /> Bắt buộc chép chính tả</label>
            <p className="acd-muted">{selectedCatalogItem && !selectedCatalogItem.dictation_ready
              ? 'Bài chưa đủ transcript để bắt buộc chép chính tả.'
              : 'Học viên chép chính tả sau khi nộp phần nghe. Bài vẫn mở trong thư viện chung.'}</p>
          </div>}
          {editor?.kind === 'daily' && editor.skill === 'listening' && !editingDrill
            && editor.deliveryMode === 'assigned_practice' && <fieldset className="ach-correction-policy">
              <legend>Chép chính tả sau phần nghe</legend>
              {([['none', 'Không giao'], ['optional', 'Tùy chọn'], ['required', 'Bắt buộc']] as const).map(([mode, label]) => (
                <label key={mode}><input type="radio" name="dictation-mode" value={mode}
                  checked={(editor.dictationMode || 'none') === mode}
                  onChange={() => setEditor({ ...editor, dictationMode: mode, error: '' })} /> {label}</label>
              ))}
              <p className="acd-muted">Tùy chọn và bắt buộc cần transcript dùng được. Học viên chép chính tả sau khi nộp phần nghe.</p>
            </fieldset>}
          {editor?.skill === 'grammar_lesson' && selectedCatalogItem && <div className="acd-warning"><strong>{selectedCatalogItem.practice_kind === 'full_original_bank' ? `${selectedCatalogItem.question_count} câu: ${selectedCatalogItem.objective_count} trắc nghiệm + ${selectedCatalogItem.writing_count} câu viết${selectedCatalogItem.supplementary_count ? ` (gồm ${selectedCatalogItem.supplementary_count} câu viết bổ sung)` : ''}.` : `${selectedCatalogItem.question_count} câu luyện tập ngắn.`}</strong> {selectedCatalogItem.focus}{selectedCatalogItem.article && <> · <a href={`/grammar/${encodeURIComponent(selectedCatalogItem.article.category)}/${encodeURIComponent(selectedCatalogItem.article.slug)}`} target="_blank" rel="noopener noreferrer">Xem bài học</a></>}</div>}
          {editor?.skill === 'course' && editor.contentId && selectedCatalogItem?.runtime !== 'advanced_vocab' && <section className="ach-course-preview" aria-label="Xem trước bộ bài tập">
            <div className="ach-course-preview__head"><div><strong>Kiểm tra nội dung trước khi giao</strong><span>{coursePreview ? `${coursePreview.summary.question_count} câu · phiên bản ${coursePreview.revision.slice(0, 8)}` : 'Xem đúng đề, đáp án và giải thích đang lưu trên hệ thống.'}</span></div><button className="adm-btn-secondary" type="button" onClick={() => void loadCoursePreview()} disabled={coursePreviewLoading}>{coursePreviewLoading ? 'Đang tải…' : coursePreview ? 'Tải lại đề' : 'Xem trước đề'}</button></div>
            {coursePreviewError && <div className="acd-inline-error" role="alert">{coursePreviewError}</div>}
            {coursePreview && previewQuestion && <div className="ach-course-preview__workspace">
              <nav aria-label="Danh sách câu hỏi xem trước">{coursePreview.questions.map((question, index) => <button type="button" key={question.qid} className={index === coursePreviewIndex ? 'is-active' : ''} aria-current={index === coursePreviewIndex ? 'true' : undefined} onClick={() => setCoursePreviewIndex(index)}><b>{index + 1}</b><span>{question.item_key || question.subtype || question.type}</span></button>)}</nav>
              <article className="ach-course-preview__question"><div className="ach-course-preview__meta"><span>Câu {coursePreviewIndex + 1}/{coursePreview.questions.length}</span><span>{previewQuestion.item_key || previewQuestion.type}</span>{previewQuestion.counts_toward_mastery && <span>Được tính điểm</span>}</div><p>{previewQuestion.prompt}</p>{previewQuestion.audio_url && <audio controls preload="none" src={previewQuestion.audio_url}>Trình duyệt không phát được audio.</audio>}<div className="ach-course-preview__options">{(previewQuestion.options || []).map((option, index) => <div key={`${previewQuestion.qid}-${index}`} className={previewOptionIsCorrect(previewQuestion, option, index) ? 'is-correct' : ''}><b>{OPTION_KEYS[index] || index + 1}</b><span>{option}</span>{previewOptionIsCorrect(previewQuestion, option, index) && <em>Đáp án</em>}</div>)}</div><div className="ach-course-preview__solution"><strong>Đáp án chuẩn</strong><span>{previewAnswer(previewQuestion)}</span>{previewQuestion.explanation && <p>{previewQuestion.explanation}</p>}</div>{Object.keys(previewQuestion.why_wrong || {}).length > 0 && <details className="ach-course-preview__distractors"><summary>Giải thích các phương án sai</summary>{Object.entries(previewQuestion.why_wrong || {}).map(([key, value]) => <p key={key}><b>{OPTION_KEYS[Number(key)] || key}</b><span>{value}</span></p>)}</details>}</article>
            </div>}
          </section>}
          {!editingDrill && (editor?.skill === 'reading' || editor?.skill === 'listening') && <p className="acd-muted">Đề nháp hoặc chưa sẵn sàng được giữ khóa tại đây. <a href="/admin/mock-exams#test-library">Mở kho đề tập trung để xem lý do, thi thử, xuất bản và giao bài</a>.</p>}
          {editor?.skill === 'grammar' && <div className="acd-warning"><strong>Tự chấm phần trắc nghiệm.</strong> Báo cáo Grammar Readiness xuất hiện ngay khi hoàn tất; không quy đổi thành band IELTS. Bài tạo câu được giao và chấm riêng bởi giáo viên.</div>}
          {!editingDrill && (editor?.skill === 'reading' || editor?.skill === 'listening') && <div className="ach-correction-policy">
            <fieldset className="ach-policy-group">
              <legend>Ai được mở đề?</legend>
              <label className="ach-policy-card"><input type="radio" name="ach-delivery-mode" checked={editor.deliveryMode === 'standard'} onChange={() => setEditor({ ...editor, deliveryMode: 'standard', error: '' })} /><span><b>Đề đã mở trong thư viện chung</b><small>Bài giao trỏ tới đề mà học viên vốn đã có quyền luyện. Không cấp quyền cho đề Cambridge đang khóa.</small></span></label>
              <label className="ach-policy-card"><input type="radio" name="ach-delivery-mode" checked={editor.deliveryMode === 'assigned_practice'} onChange={() => setEditor({ ...editor, deliveryMode: 'assigned_practice', error: '' })} /><span><b>Chỉ học viên được giao</b><small>Cấp quyền đúng cho bài giao này; đề vẫn không public. Dùng cho Cambridge và đề exam_only.</small></span></label>
            </fieldset>
            <fieldset className="ach-policy-group">
              <legend>Khi nào mở lời giải tương tác?</legend>
              <label className="ach-policy-card"><input type="radio" name="ach-explanation-mode" checked={editor.webExplanationMode === 'disabled'} onChange={() => setEditor({ ...editor, webExplanationMode: 'disabled', error: '' })} /><span><b>Không dùng lời giải tương tác</b><small>Học viên nhận kết quả và phần chữa bài thường; phần lời giải chi tiết không được mở.</small></span></label>
              <label className="ach-policy-card"><input type="radio" name="ach-explanation-mode" checked={editor.webExplanationMode === 'immediate_after_capture'} onChange={() => setEditor({ ...editor, webExplanationMode: 'immediate_after_capture', postTestCaptureRequired: true, error: '' })} /><span><b>Tự mở sau tự đánh giá ngắn</b><small>Bật lựa chọn này đồng thời xác nhận duyệt 40 lời giải của đề; học viên nhận lời giải theo từng bước.</small></span></label>
              <label className="ach-policy-card"><input type="radio" name="ach-explanation-mode" checked={editor.webExplanationMode === 'admin_release'} onChange={() => setEditor({ ...editor, webExplanationMode: 'admin_release', postTestCaptureRequired: true, error: '' })} /><span><b>Giáo viên mở lời giải sau</b><small>Điểm và đáp án thường không bị giữ bởi lựa chọn này; chỉ web explanation chờ giáo viên duyệt.</small></span></label>
            </fieldset>
            {selectedCatalogItem && selectedCatalogItem.explanation_state === 'none' && editor.webExplanationMode !== 'disabled' && <div className="acd-warning" role="alert">{EXPLANATION_NONE_MESSAGE}</div>}
            {selectedCatalogItem && !['ready', 'none'].includes(selectedCatalogItem.explanation_state) && editor.webExplanationMode !== 'disabled' && <div className="acd-warning">Đang chờ admin duyệt ({selectedCatalogItem.explanation_ready_count ?? '—'}/{selectedCatalogItem.explanation_count ?? '—'} câu). Khi bấm giao, hệ thống sẽ xác nhận duyệt đúng 40 lời giải của đề này; đề thiếu lời giải hoặc còn lỗi chưa xử lý vẫn bị chặn.</div>}
            <label className={`ach-confidence-option${editor.webExplanationMode === 'disabled' ? ' is-disabled' : ''}`}><input type="checkbox" checked={editor.webExplanationMode !== 'disabled' && editor.postTestCaptureRequired} disabled={editor.webExplanationMode === 'disabled'} onChange={(event) => setEditor({ ...editor, postTestCaptureRequired: event.target.checked, error: '' })} /><span><b>Thu mức chắc chắn 1–5 trước khi hiện đáp án</b><small>Không ảnh hưởng điểm. Dùng để phát hiện câu đoán đúng và lỗi hiểu sai nhưng confidence cao.</small></span></label>
            <div className="ach-policy-summary" role="status"><b>Học viên sẽ trải qua:</b> {editor.webExplanationMode === 'disabled'
              ? 'Nộp bài → xem kết quả và phần chữa bài thường.'
              : editor.webExplanationMode === 'immediate_after_capture'
                ? `${editor.postTestCaptureRequired ? 'Nộp bài → chọn confidence → ' : 'Nộp bài → '}xem kết quả và tự mở lời giải tương tác.`
                : `${editor.postTestCaptureRequired ? 'Nộp bài → chọn confidence → ' : 'Nộp bài → '}xem kết quả thường; web explanation mở khi giáo viên duyệt.`}</div>
          </div>}
          <Field label="Tên bài giao"><input ref={titleInputRef} aria-required="true" maxLength={300} value={editor?.title || ''} onChange={(event) => editor && setEditor({ ...editor, title: event.target.value, error: '' })} /></Field>
          {(editor?.kind === 'lesson' || editor?.skill === 'speaking') && <div className="ach-kind" role="radiogroup" aria-label="Cách chọn câu"><label><input type="radio" name="ach-question-mode" checked={editor.questionMode === 'random'} onChange={() => setEditor({ ...editor, questionMode: 'random', questionIds: [], error: '' })} />{editor.kind === 'lesson' ? 'Giao cả bộ' : 'Web bốc ngẫu nhiên'}</label><label><input type="radio" name="ach-question-mode" checked={editor.questionMode === 'manual'} onChange={() => setEditor({ ...editor, questionMode: 'manual', questionIds: [], error: '' })} />Tôi tự chọn</label></div>}
          {editor?.questionMode === 'manual' && (editor.kind === 'lesson' || editor.skill === 'speaking') && editor.contentId && <div className="ach-question-list" aria-label="Chọn câu hỏi">{questionsLoading ? <p>Đang tải câu hỏi…</p> : questions.map((question) => {
            const selectedOrder = editor.questionIds.indexOf(question.id);
            return <div className="ach-question-row" key={question.id}>
              <label><input type="checkbox" checked={selectedOrder >= 0} onChange={() => toggleQuestion(question.id)} disabled={!question.ready || (editor.kind === 'daily' && selectedOrder < 0 && editor.questionIds.length >= questionsPerGive)} /><span>{question.text}</span>{selectedOrder >= 0 && <strong className="ach-question-order"><span className="sr-only">Thứ tự chọn </span>{selectedOrder + 1}</strong>}{!question.ready && <small>{question.blocked_by === 'voice' ? 'Cần đồng bộ giọng đọc của chủ đề' : 'Chưa có audio sẵn sàng'}</small>}</label>
              {question.audio_url && <button className="adm-btn-secondary adm-btn-sm" type="button" aria-label={`${previewingQuestion === question.id ? 'Dừng nghe' : 'Nghe thử'}: ${question.text}`} onClick={() => toggleQuestionPreview(question)}>{previewingQuestion === question.id ? 'Dừng nghe' : 'Nghe thử'}</button>}
            </div>;
          })}</div>}
          {editor?.kind === 'lesson' ? <div className="acx-form-row"><Field label="Số ngày được nộp"><input type="number" min="1" max="90" value={editor.dueDays} onChange={(event) => setEditor({ ...editor, dueDays: event.target.value, error: '' })} /></Field><Field label="Giờ hạn · Việt Nam"><input type="time" value={editor.dueTime} onChange={(event) => setEditor({ ...editor, dueTime: event.target.value, error: '' })} /></Field></div> : <div className="acx-form-row"><Field label="Ngày hạn · Việt Nam"><input type="date" value={editor?.dueDate || ''} onChange={(event) => editor && setEditor({ ...editor, dueDate: event.target.value, error: '' })} /></Field><Field label="Giờ hạn · Việt Nam"><input type="time" value={editor?.dueTime || ''} onChange={(event) => editor && setEditor({ ...editor, dueTime: event.target.value, error: '' })} /></Field></div>}
          {editor?.skill === 'course' && selectedCatalogItem?.runtime === 'advanced_vocab' ? <div className="acd-warning"><strong>Bài self-paced không chấm điểm mặc định.</strong> Hệ thống xác nhận hoàn tất khi học viên xong 6 phần bắt buộc. Writing và Speaking chỉ để tham khảo; muốn chấm Writing, giáo viên giao bài Writing riêng.</div> : editor?.skill === 'course' && <>
            <fieldset className="ach-policy-group">
              <legend>Cách học viên hoàn thành bài</legend>
              <label className="ach-policy-card"><input type="radio" name="ach-completion-mode" checked={editor.completionMode === 'mastery'} onChange={() => setEditor({ ...editor, completionMode: 'mastery', error: '' })} /><span><b>Làm lại đến khi đạt</b><small>Giữ cách vận hành hiện tại: hiện phản hồi từng câu, dùng ngưỡng đạt và mở lượt ôn/kiểm tra lại khi cần.</small></span></label>
              <label className={`ach-policy-card${selectedCatalogItem?.single_attempt_ready === true ? '' : ' is-disabled'}`}><input type="radio" name="ach-completion-mode" checked={editor.completionMode === 'single_attempt'} disabled={selectedCatalogItem?.single_attempt_ready !== true} onChange={() => setEditor({ ...editor, completionMode: 'single_attempt', error: '' })} /><span><b>Một lượt — hiện kết quả sau khi nộp</b><small>{selectedCatalogItem?.single_attempt_ready === true ? 'Trong lúc làm không lộ đúng/sai hay giải thích. Nộp xong hiện điểm %, đáp án và lời giải; không có nút làm lại.' : 'Chỉ dùng cho bộ trắc nghiệm thuần. Bộ có Đọc, Nghe, Viết hoặc Phát âm tiếp tục dùng chế độ làm lại đến khi đạt.'}</small></span></label>
            </fieldset>
            {editor.completionMode === 'mastery' && <><div className="acx-form-row"><Field label="Ngưỡng đạt (%)" hint="Trống = mặc định 80"><input type="number" min="50" max="100" step="5" value={editor.passPct} onChange={(event) => setEditor({ ...editor, passPct: event.target.value, error: '' })} /></Field><Field label="Số câu kiểm tra lại" hint="Trống = mặc định 20"><input type="number" min="5" max="100" step="5" value={editor.retakeSize} onChange={(event) => setEditor({ ...editor, retakeSize: event.target.value, error: '' })} /></Field></div><div className="acd-warning">Vùng gần đạt bằng ngưỡng đạt trừ 10 điểm. Ví dụ đặt 75%: từ 65–74,9% làm bài kiểm tra lại; dưới 65% làm lại toàn bài.</div></>}
            <Field label="Thời gian tối đa (phút)" hint={selectedCatalogItem?.single_attempt_ready === true ? "Trống = không giới hạn; đồng hồ bắt đầu khi từng học viên mở bài" : "Giới hạn thời gian chỉ áp dụng cho bộ trắc nghiệm thuần."}><input type="number" min="1" max="720" step="1" disabled={selectedCatalogItem?.single_attempt_ready !== true} value={editor.timeLimitMinutes} onChange={(event) => setEditor({ ...editor, timeLimitMinutes: event.target.value, error: '' })} /></Field>
            <div className="ach-policy-summary" role="status"><b>Học viên sẽ trải qua:</b> {editor.completionMode === 'single_attempt' ? 'Làm toàn bộ đề → nộp một lần → xem điểm %, đáp án và giải thích.' : 'Làm bài có phản hồi → ôn hoặc kiểm tra lại theo kết quả → hoàn tất khi đạt ngưỡng.'}</div>
          </>}
          <Field label="Dặn dò"><textarea rows={3} maxLength={2000} value={editor?.instructions || ''} onChange={(event) => editor && setEditor({ ...editor, instructions: event.target.value, error: '' })} /></Field>
          <Field label="Giao cho"><select aria-label="Giao cho" value={editor?.recipientScope || 'class'} onChange={(event) => editor && setEditor({ ...editor, recipientScope: event.target.value as HomeworkDraft['recipientScope'], studentIds: [], error: '' })}><option value="class">Cả lớp</option><option value="subset">Một nhóm học viên</option></select></Field>
          {editor?.recipientScope === 'subset' && <div className="ach-recipient-list">{members.map((member) => <label key={member.student_id}><input type="checkbox" checked={editor.studentIds.includes(member.student_id)} onChange={() => toggleRecipient(member.student_id)} /><span>{member.name}</span>{!member.user_id && <small>chưa kích hoạt</small>}</label>)}</div>}
        </form>
      </Dialog>

      <Dialog
        open={Boolean(otherClassModal)}
        title="Giao bài này cho lớp khác"
        description={Array.isArray(lastGive.current?.body.student_ids)
          ? 'Ở lớp đích bài được giao cho cả lớp. Hạn nộp, dặn dò và câu hỏi giữ như bài vừa giao. Bài gốc giao theo nhóm; ở lớp khác sẽ giao cả lớp.'
          : 'Ở lớp đích bài được giao cho cả lớp. Hạn nộp, dặn dò và câu hỏi giữ như bài vừa giao.'}
        busy={Boolean(otherClassModal?.submitting)}
        onClose={closeOtherClassModal}
        actions={(() => {
          const selectableCount = (otherClassModal?.selectedIds || []).filter((id) => {
            const st = otherClassModal?.results[id]?.status;
            return st !== 'success' && st !== 'already';
          }).length;
          return <>
            <button className="adm-btn-secondary" type="button" onClick={closeOtherClassModal} disabled={Boolean(otherClassModal?.submitting)}>Đóng</button>
            <button
              className="adm-btn-primary"
              type="button"
              onClick={() => void sendOtherClassTargets((otherClassModal?.selectedIds || []).filter((id) => {
                const st = otherClassModal?.results[id]?.status;
                return st !== 'success' && st !== 'already';
              }))}
              disabled={Boolean(otherClassModal?.loading || otherClassModal?.submitting || selectableCount === 0)}
            >
              {otherClassModal?.submitting ? 'Đang giao…' : `Giao cho ${selectableCount} lớp`}
            </button>
          </>;
        })()}
      >
        {otherClassModal?.loading ? (
          <p className="acd-muted">Đang tải danh sách lớp đang hoạt động…</p>
        ) : otherClassModal?.loadError ? (
          <div className="acd-inline-error" role="alert">
            <span>{otherClassModal.loadError}</span>
            <button className="adm-btn-secondary adm-btn-sm" type="button" onClick={() => void loadOtherClassCohorts()}>Thử lại</button>
          </div>
        ) : otherClassModal && !otherClassModal.cohorts.length ? (
          <p className="acd-muted">{courseId ? 'Không có lớp đang hoạt động nào khác cùng khoá.' : 'Không có lớp đang hoạt động nào khác.'}</p>
        ) : otherClassModal ? (
          <div className="ach-recipient-list">
            {otherClassModal.cohorts.map((target) => {
              const result = otherClassModal.results[target.id];
              const locked = result?.status === 'success' || result?.status === 'already';
              const checked = !locked && otherClassModal.selectedIds.includes(target.id);
              return (
                <label key={target.id}>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={otherClassModal.submitting || locked}
                    onChange={() => setOtherClassModal((current) => current ? {
                      ...current,
                      selectedIds: current.selectedIds.includes(target.id)
                        ? current.selectedIds.filter((id) => id !== target.id)
                        : [...current.selectedIds, target.id],
                    } : current)}
                  />
                  <span>{target.name}{target.code_prefix ? ` (${target.code_prefix})` : ''}</span>
                  {locked && <small>{result.status === 'success' ? 'đã giao' : 'đã có'}</small>}
                </label>
              );
            })}
          </div>
        ) : null}
        {otherClassModal && Object.keys(otherClassModal.results).length > 0 && (
          <div className="ach-other-results" role="status">
            {otherClassModal.cohorts
              .filter((target) => otherClassModal.results[target.id])
              .map((target) => {
                const res = otherClassModal.results[target.id];
                if (!res) return null;
                return (
                  <div key={target.id} className={`ach-other-result is-${res.status}`}>
                    {res.status === 'sending' && <span>{target.name}: đang giao…</span>}
                    {res.status === 'success' && (
                      <span>
                        {`${target.name}: đã giao ${res.studentCount} học viên${res.unactivatedCount ? ` (${res.unactivatedCount} chưa kích hoạt)` : ''}`}
                      </span>
                    )}
                    {res.status === 'already' && <span>{`${target.name}: đã có (${res.message})`}</span>}
                    {res.status === 'error' && (
                      <>
                        <span>{`${target.name}: ${res.message}`}</span>
                        <button
                          className="adm-btn-secondary adm-btn-sm"
                          type="button"
                          disabled={otherClassModal.submitting}
                          onClick={() => void sendOtherClassTargets([target.id])}
                        >
                          Thử lại lớp này
                        </button>
                      </>
                    )}
                  </div>
                );
              })}
          </div>
        )}
      </Dialog>

      <Dialog open={Boolean(dueEditor)} title="Đổi hạn nộp" description={<>Hạn hiện tại: <strong>{formatDue(dueEditor?.assignment.due_at || null)}</strong>. Mọi giờ dưới đây là giờ Việt Nam.</>} busy={busy} onClose={() => setDueEditor(null)} actions={<><button className="adm-btn-secondary" type="button" onClick={() => setDueEditor(null)} disabled={busy}>Hủy</button><button className="adm-btn-primary" type="button" onClick={() => void saveDue()} disabled={busy}>{dueEditor?.confirmed ? 'Vẫn đổi hạn' : 'Đổi hạn'}</button></>}><div className="acd-form"><div className="acx-form-row"><Field label="Ngày hạn"><input type="date" value={dueEditor?.dueDate || ''} onChange={(event) => dueEditor && setDueEditor({ ...dueEditor, dueDate: event.target.value, confirmed: null, warning: '', error: '' })} /></Field><Field label="Giờ hạn"><input type="time" value={dueEditor?.dueTime || '19:00'} disabled={!dueEditor?.dueDate} onChange={(event) => dueEditor && setDueEditor({ ...dueEditor, dueTime: event.target.value, confirmed: null, warning: '', error: '' })} /></Field></div><p className="acd-muted">Để trống ngày để bỏ hạn và nhận bài không giới hạn thời gian.</p>{dueEditor?.warning && <div className="acd-warning" role="alert">{dueEditor.warning}</div>}{dueEditor?.error && <div className="acd-inline-error" role="alert">{dueEditor.error}</div>}</div></Dialog>

      <AdminClassDueShiftDialog
        open={dueShiftOpen}
        cohortId={cohortId}
        onClose={() => setDueShiftOpen(false)}
        onApplied={() => {
          void loadAssignments(true);
          if (logOpen) void loadLog();
          onMutation();
        }}
      />

      <Dialog open={Boolean(backfill)} title="Bù học viên vào bài đã giao" description={backfill?.assignment.recipient_scope === 'subset' ? 'Bài này giao theo nhóm. Chọn đích danh học viên cần thêm để không mở rộng phạm vi ngoài ý muốn.' : 'Thêm mọi học viên hiện có trong lớp nhưng chưa có mục bài giao. Lệnh chỉ thêm, không xóa người nhận cũ.'} busy={busy} onClose={() => setBackfill(null)} actions={<><button className="adm-btn-secondary" type="button" onClick={() => setBackfill(null)} disabled={busy}>Hủy</button><button className="adm-btn-primary" type="button" onClick={() => void doBackfill()} disabled={busy || Boolean(backfill?.assignment.recipient_scope === 'subset' && !backfill.studentIds.length)}>{backfill?.assignment.recipient_scope === 'subset' ? `Thêm ${backfill?.studentIds.length || 0} học viên` : 'Bù học viên còn thiếu'}</button></>}>
        {backfill?.assignment.recipient_scope === 'subset' && <div className="ach-recipient-list">{members.map((member) => <label key={member.student_id}><input type="checkbox" checked={backfill.studentIds.includes(member.student_id)} onChange={() => setBackfill({ ...backfill, studentIds: backfill.studentIds.includes(member.student_id) ? backfill.studentIds.filter((id) => id !== member.student_id) : [...backfill.studentIds, member.student_id], error: '' })} /><span>{member.name}</span>{!member.user_id && <small>chưa kích hoạt</small>}</label>)}</div>}{backfill?.error && <div className="acd-inline-error" role="alert">{backfill.error}</div>}
      </Dialog>

      <Dialog
        open={Boolean(confirm)}
        title={confirm?.kind === 'release-explanations' ? 'Duyệt web explanation?' : 'Xóa bài giao?'}
        description={confirm?.kind === 'release-explanations'
          ? <>Cho học viên xem web explanation của <strong>{confirm.assignment.title}</strong>. Thao tác được ghi vào nhật ký phát hành.</>
          : <>Xóa <strong>{confirm?.assignment.title}</strong>. Nút này chỉ được hiện khi sổ chưa ghi nhận bài nộp; backend vẫn kiểm lại trong transaction.</>}
        busy={busy}
        onClose={() => setConfirm(null)}
        actions={<><button className="adm-btn-secondary" type="button" onClick={() => setConfirm(null)} disabled={busy}>Hủy</button>{confirm?.kind === 'release-explanations' ? <button className="adm-btn-primary" type="button" onClick={() => void releaseClassExplanations()} disabled={busy}>Duyệt explanation</button> : <button className="adm-btn-primary" type="button" onClick={() => void deleteAssignment()} disabled={busy}>Xóa bài giao</button>}</>}
      />

      <Dialog
        open={Boolean(closeConfirm)}
        title="Đóng bài giao?"
        description={closeConfirm?.message || ''}
        busy={busy}
        onClose={() => setCloseConfirm(null)}
        actions={<>
          <button className="adm-btn-secondary" type="button" onClick={() => setCloseConfirm(null)} disabled={busy}>Để sau</button>
          <button
            className="adm-btn-primary"
            type="button"
            onClick={() => closeConfirm && void setAssignmentStatus(
              closeConfirm.assignment, 'archived',
              closeConfirm.counted ? { openedUnsubmitted: closeConfirm.openedUnsubmitted, countFailed: closeConfirm.countFailed } : undefined,
            )}
            disabled={busy}
          >
            {closeConfirm?.counted === false ? 'Đóng bài' : 'Vẫn đóng bài'}
          </button>
        </>}
      />
    </section>
  );
}
