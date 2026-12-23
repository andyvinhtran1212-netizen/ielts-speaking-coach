'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';

import '@/styles/av2/tokens.css';
import '@/styles/av2/base.css';
import { ClassRepeatErrorsBlock, fetchTimedApiGet } from '@/components/admin/class-repeat-errors-block';
import { AdminV2Dialog, Button } from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';
import { QuickSearchButton } from '@/components/staff-quick-search';
import { ThemeToggleButton } from '@/components/theme-toggle-button';
import type { RepeatErrorsPayload } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-detail-types';
import { normalizeScopedRepeatErrorsPayload } from '@/lib/admin-class-detail-model.mjs';
import { getAuthorizationIdentity } from '@/lib/auth-api';
import { postBrowserJsonAt } from '@/lib/browser-api';
import { useAuth } from '@/lib/auth/auth-provider';
import {
  ASSIGNMENT_COPY,
  AUTH_SETTLE_TIMEOUT_MS,
  assignmentTone,
  buildInstructorMatrix,
  cohortLabel,
  cohortOverlapConfirmMessage,
  duplicateGiveConfirmMessage,
  fanOutResultBanner,
  findExistingGive,
  instructorApiPath,
  instructorGradeHref,
  matrixDeadlineLabel,
  normalizeDuplicatesPreview,
  normalizeInstructorAssignments,
  normalizeInstructorCodes,
  normalizeInstructorCohorts,
  normalizeInstructorProfile,
  normalizeInstructorPrompts,
  normalizeInstructorQueue,
  normalizeInstructorStudents,
  normalizeInstructorSummary,
  queueRowIdentity,
  resolveInstructorTab,
  syncInstructorTabSearch,
} from '@/lib/instructor-dashboard-model.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';
import { clearPersistedAuthSession, clearWritingLocalDrafts, rememberSignedOutSession } from '@/lib/auth/sign-out-state.mjs';

import { InstructorInactiveState, useInstructorInactiveGuard } from './instructor-inactive';
import styles from './instructor-dashboard.module.css';

type Tab = 'roster' | 'classes' | 'assign' | 'grade';
type Banner = { tone: 'success' | 'danger' | 'warning'; message: string } | null;
type DataState = {
  cohorts: any[];
  students: any[];
  prompts: any[];
  codes: any[];
  assignments: any[];
  queue: any[];
};

const EMPTY_DATA: DataState = {
  cohorts: [], students: [], prompts: [], codes: [], assignments: [], queue: [],
};

const TASK_LABELS: Record<string, string> = {
  task2: 'Task 2',
  task_2: 'Task 2',
  task1_academic: 'Task 1 (Academic)',
  task1_general: 'Task 1 (General)',
  task1: 'Task 1',
  task_1: 'Task 1',
};

const QUEUE_STATUS_LABELS: Record<string, string> = {
  queued: 'Chờ nhận',
  pending: 'Chờ nhận',
  claimed: 'Đang chấm',
};

const ESSAY_STATUS_LABELS: Record<string, string> = {
  pending: 'Chờ chấm',
  submitted: 'Chờ chấm',
  grading: 'Đang chấm',
  graded: 'Đang duyệt',
  reviewed: 'Đang duyệt',
  delivered: 'Đã trả bài',
  failed: 'Chưa chấm được',
  flagged: 'Bị đánh dấu',
};

function displayLabel(labels: Record<string, string>, raw: unknown, fallback = '—') {
  const key = typeof raw === 'string' ? raw.trim() : '';
  if (!key || key === '—') return fallback;
  return labels[key] ?? key;
}

function messageOf(caught: unknown) {
  return caught instanceof Error ? caught.message : String(caught || 'Lỗi không xác định.');
}

function readImpersonation() {
  const values = new URLSearchParams(window.location.search).getAll('as_instructor');
  if (values.length > 1) throw new Error('URL có nhiều as_instructor. Hãy mở lại workspace từ trang Admin.');
  return values[0]?.trim() || null;
}

function formatDate(value: string | null) {
  if (!value) return '—';
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? '—' : new Intl.DateTimeFormat('vi-VN').format(parsed);
}

function StatusPill({ tone, children }: { tone: string; children: ReactNode }) {
  const toneClass = tone === 'success' ? styles.pillSuccess
    : tone === 'danger' ? styles.pillDanger
    : tone === 'warning' ? styles.pillWarning
    : tone === 'muted' ? styles.pillMuted : '';
  return <span className={cx(`ins-pill is-${tone}`, styles.pill, toneClass)}>{children}</span>;
}

function EmptyRow({ columns, children }: { columns: number; children: ReactNode }) {
  return <tr><td colSpan={columns} className={cx('ins-empty', styles.empty)}>{children}</td></tr>;
}

export function InstructorDashboard() {
  const { status, user } = useAuth();
  const [tab, setTab] = useState<Tab>('roster');
  const [phase, setPhase] = useState<'loading' | 'ready' | 'denied' | 'error'>('loading');
  const [asInstructor, setAsInstructor] = useState<string | null>(null);
  const [data, setData] = useState<DataState>(EMPTY_DATA);
  const [classRepeatErrors, setClassRepeatErrors] = useState<Array<RepeatErrorsPayload & { cohort_name: string }>>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [banner, setBanner] = useState<Banner>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [assignmentTarget, setAssignmentTarget] = useState<'cohort' | 'student'>('cohort');
  const [drawerStudentId, setDrawerStudentId] = useState<string | null>(null);
  const [drawerSummary, setDrawerSummary] = useState<any>(null);
  const [drawerError, setDrawerError] = useState<string | null>(null);
  const [confirmMessage, setConfirmMessage] = useState<string | null>(null);
  const confirmResolve = useRef<((ok: boolean) => void) | null>(null);
  const sequence = useRef(0);
  const repeatErrorsSequence = useRef(0);
  const repeatErrorsAbort = useRef<AbortController | null>(null);
  const drawerSequence = useRef(0);
  // PC-J114: `pending` is state read from this render's closure, so two events
  // before the next render both pass it. This ref locks synchronously.
  const submittingRef = useRef(false);
  // INSTRUCTORGIVE-0044: one request_id per give intent (account, target, path
  // and body). Re-sending the same give after an error or a lost response
  // reuses the id, so the backend replays instead of giving twice; a success
  // or any change to the give starts a new id.
  const giveRequest = useRef<{ intent: string; id: string } | null>(null);
  const accountKey = status === 'signed-in' && user?.id ? user.id : '';
  const accountRef = useRef(accountKey);
  accountRef.current = accountKey;
  const mainRef = useRef<HTMLElement>(null);
  // FR-014: an inactive 403 after load replaces the workspace (typed text is kept).
  const { inactive, drafts, deny, reset: resetInactive } = useInstructorInactiveGuard(mainRef);

  useEffect(() => {
    const syncFromLocation = () => {
      setTab(resolveInstructorTab(window.location.search));
    };
    syncFromLocation();
    window.addEventListener('popstate', syncFromLocation);
    return () => window.removeEventListener('popstate', syncFromLocation);
  }, []);

  const selectTab = useCallback((nextTab: Tab) => {
    setTab(nextTab);
    const nextSearch = syncInstructorTabSearch(window.location.search, nextTab);
    const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    const nextUrl = `${window.location.pathname}${nextSearch}${window.location.hash}`;
    if (currentUrl !== nextUrl) {
      window.history.replaceState(window.history.state, '', nextUrl);
    }
  }, []);

  const requestPath = useCallback((path: string, target = asInstructor) => (
    instructorApiPath(path, target)
  ), [asInstructor]);

  const loadClassRepeatErrors = useCallback(async (target: string | null, ownerId = accountRef.current) => {
    repeatErrorsAbort.current?.abort();
    const controller = new AbortController();
    repeatErrorsAbort.current = controller;
    const requestId = ++repeatErrorsSequence.current;
    try {
      const value = await fetchTimedApiGet(
        instructorApiPath('/instructor/repeat-errors', target),
        controller.signal,
      );
      if (requestId !== repeatErrorsSequence.current || ownerId !== accountRef.current || controller.signal.aborted) return;
      setClassRepeatErrors(normalizeScopedRepeatErrorsPayload(value) as Array<RepeatErrorsPayload & { cohort_name: string }>);
    } catch {
      if (requestId === repeatErrorsSequence.current && ownerId === accountRef.current && !controller.signal.aborted) {
        setClassRepeatErrors([]);
      }
    }
  }, []);

  const loadAll = useCallback(async (
    target: string | null,
    requestId = ++sequence.current,
    ownerId = accountRef.current,
  ) => {
    if (!ownerId || ownerId !== accountRef.current) return null;
    setLoadError(null);
    const paths = [
      '/instructor/cohorts',
      '/instructor/students',
      '/instructor/prompts',
      '/instructor/codes',
      '/instructor/assignments',
      '/instructor/reviews/queue',
    ].map((path) => instructorApiPath(path, target));
    try {
      // allSettled: an inactive 403 on any read must win over an earlier unrelated failure (FR-014).
      const settled = await Promise.allSettled(paths.map((path) => window.api.get<unknown>(path)));
      for (const result of settled) {
        if (result.status === 'rejected' && ownerId === accountRef.current && deny(result.reason)) return null;
      }
      const raw = settled.map((result) => {
        if (result.status === 'rejected') throw result.reason;
        return result.value;
      });
      const normalized: DataState = {
        cohorts: normalizeInstructorCohorts(raw[0]),
        students: normalizeInstructorStudents(raw[1]),
        prompts: normalizeInstructorPrompts(raw[2]),
        codes: normalizeInstructorCodes(raw[3]),
        assignments: normalizeInstructorAssignments(raw[4]),
        queue: normalizeInstructorQueue(raw[5]),
      } as DataState;
      if (Object.values(normalized).some((value) => value === null)) {
        throw new Error('Backend trả dữ liệu giảng viên không đúng định dạng.');
      }
      if (requestId !== sequence.current || ownerId !== accountRef.current) return null;
      setData(normalized);
      setPhase('ready');
      return normalized;
    } catch (caught) {
      if (ownerId === accountRef.current && deny(caught)) return null;
      if (requestId === sequence.current && ownerId === accountRef.current) {
        setLoadError(messageOf(caught));
        setPhase((current) => current === 'ready' ? current : 'error');
      }
      return null;
    }
  }, [deny]);

  // W-12: a token refresh that never settles (GoTrue down/hanging) keeps the
  // provider in initial-loading; fail closed to /login instead of waiting forever.
  useEffect(() => {
    if (status !== 'initial-loading') return undefined;
    const timer = window.setTimeout(() => window.location.replace('/login'), AUTH_SETTLE_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [status]);

  useEffect(() => {
    // An account change cancels an open give confirmation; it belonged to the previous account.
    confirmResolve.current?.(false);
    confirmResolve.current = null;
    setConfirmMessage(null);
    if (status === 'signed-out') {
      window.location.replace('/login');
      return;
    }
    if (status !== 'signed-in' || !user?.id) return;
    const requestId = ++sequence.current;
    resetInactive();
    setPhase('loading');
    setData(EMPTY_DATA);
    setClassRepeatErrors([]);
    setBanner(null);
    setPending(null);
    submittingRef.current = false;
    setDrawerStudentId(null);
    setDrawerSummary(null);
    setDrawerError(null);
    (async () => {
      try {
        const ready = await whenGlobalReady(() => typeof window.api?.get === 'function', 'window.api (instructor)');
        if (!ready) throw new Error('Không tải được công cụ kết nối. Hãy tải lại trang.');
        const normalizedProfile = normalizeInstructorProfile(await getAuthorizationIdentity());
        if (!normalizedProfile) throw new Error('Không xác nhận được vai trò tài khoản.');
        if (requestId !== sequence.current) return;
        if (!['instructor', 'admin'].includes(normalizedProfile.role)) {
          setPhase('denied');
          return;
        }
        const requested = readImpersonation();
        const effective = normalizedProfile.role === 'admin' ? requested : null;
        setAsInstructor(effective);
        const loaded = await loadAll(effective, requestId, user.id);
        if (loaded && requestId === sequence.current) {
          void loadClassRepeatErrors(effective, user.id);
        }
      } catch (caught) {
        if (requestId === sequence.current && !deny(caught)) {
          setLoadError(messageOf(caught));
          setPhase('error');
        }
      }
    })();
    return () => {
      sequence.current += 1;
      repeatErrorsSequence.current += 1;
      repeatErrorsAbort.current?.abort();
      drawerSequence.current += 1;
    };
  }, [status, user?.id, loadAll, loadClassRepeatErrors, deny, resetInactive]);

  const cohortNames = useMemo(() => new Map(data.cohorts.map((cohort) => [cohort.id, cohort.name])), [data.cohorts]);
  const matrix = useMemo(() => buildInstructorMatrix(data.students, data.prompts, data.assignments), [data]);

  const refresh = async () => {
    const ownerId = accountRef.current;
    setPending('refresh');
    await loadAll(asInstructor, undefined, ownerId);
    if (ownerId === accountRef.current) {
      void loadClassRepeatErrors(asInstructor, ownerId);
      setPending(null);
    }
  };

  const mutate = async (key: string, action: () => Promise<unknown>, success: string | ((result: unknown) => NonNullable<Banner>)) => {
    if (pending || submittingRef.current) return;
    submittingRef.current = true;
    const ownerId = accountRef.current;
    setPending(key);
    setBanner(null);
    try {
      const result = await action();
      if (ownerId !== accountRef.current) return false;
      const refreshed = await loadAll(asInstructor, undefined, ownerId);
      if (!refreshed) {
        setBanner({
          tone: 'warning',
          message: 'Thao tác đã được gửi nhưng chưa xác nhận được dữ liệu canonical. Hãy làm mới trước khi tiếp tục.',
        });
        return false;
      }
      setBanner(typeof success === 'function' ? success(result) : { tone: 'success', message: success });
      return true;
    } catch (caught) {
      if (ownerId !== accountRef.current || deny(caught)) return false;
      const refreshed = await loadAll(asInstructor, undefined, ownerId);
      setBanner({
        tone: 'danger',
        message: refreshed
          ? `${messageOf(caught)} Dữ liệu canonical đã được tải lại; hệ thống không tự gửi lại mutation.`
          : `${messageOf(caught)} Chưa xác nhận được trạng thái canonical; hệ thống không tự gửi lại mutation. Hãy làm mới trước khi tiếp tục.`,
      });
      return false;
    } finally {
      if (ownerId === accountRef.current) {
        setPending(null);
        submittingRef.current = false;
      }
    }
  };

  // In-app replacement for the browser confirm box: resolves true only on the confirm button.
  const askConfirm = (message: string) => new Promise<boolean>((resolve) => {
    confirmResolve.current?.(false);
    confirmResolve.current = resolve;
    setConfirmMessage(message);
  });

  const answerConfirm = (ok: boolean) => {
    const resolve = confirmResolve.current;
    confirmResolve.current = null;
    setConfirmMessage(null);
    resolve?.(ok);
  };

  const createCohort = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const name = String(new FormData(form).get('name') || '').trim();
    if (!name) return;
    void mutate('cohort', () => window.api.post(requestPath('/instructor/cohorts'), { name }), 'Đã tạo lớp.').then((ok) => { if (ok) form.reset(); });
  };

  const mintCodes = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const cohortId = String(values.get('cohort_id') || '').trim();
    const count = Math.max(1, Math.min(50, Number(values.get('count')) || 1));
    const body: Record<string, unknown> = { count };
    if (cohortId) body.cohort_id = cohortId;
    void mutate('codes', () => window.api.post(requestPath('/instructor/codes'), body), 'Đã tạo mã ghi danh.');
  };

  const createPrompt = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const body = {
      title: String(values.get('title') || '').trim(),
      task_type: String(values.get('task_type') || ''),
      prompt_text: String(values.get('prompt_text') || '').trim(),
    };
    if (!body.title || !body.prompt_text) return;
    void mutate('prompt', () => window.api.post(requestPath('/instructor/prompts'), body), 'Đã tạo đề bài.').then((ok) => { if (ok) form.reset(); });
  };

  const createAssignment = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const promptId = String(values.get('prompt_id') || '');
    const name = String(values.get('name') || '').trim().slice(0, 200);
    const target = String(values.get('target') || 'cohort');
    const deadlineValue = String(values.get('deadline') || '');
    const deadline = deadlineValue ? `${deadlineValue}:00+07:00` : null;
    const analysisLevel = Number(values.get('analysis_level')) || 3;
    const gradingTier = String(values.get('grading_tier') || 'standard');
    // BL-19: the form is noValidate, so these app messages replace the browser's own bubble.
    const missing = (field: string, message: string) => {
      setBanner({ tone: 'danger', message });
      (form.elements.namedItem(field) as HTMLElement | null)?.focus();
    };
    if (!promptId) return missing('prompt_id', 'Chưa chọn đề bài.');
    const promptTitle = data.prompts.find((prompt) => prompt.id === promptId)?.title || '';
    // W-06: re-giving is allowed (ALLOW + WARN) but must be a deliberate choice.
    const confirmRegive = async (existing: unknown) => !existing || askConfirm(duplicateGiveConfirmMessage(existing, promptTitle, target as 'cohort' | 'student'));
    const resetOnSuccess = (ok: boolean | undefined) => { if (ok) { giveRequest.current = null; form.reset(); setAssignmentTarget('cohort'); } };
    const withRequestId = (path: string, body: Record<string, unknown>) => {
      const intent = JSON.stringify([accountRef.current, asInstructor, path, body]);
      if (giveRequest.current?.intent !== intent) giveRequest.current = { intent, id: crypto.randomUUID() };
      return { ...body, request_id: giveRequest.current.id };
    };
    // Keep other mutation buttons disabled while the lock spans confirmation.
    // Both are handed to mutate() in the same tick after the account check.
    const submitGive = async (confirm: () => Promise<boolean>, send: () => Promise<boolean | undefined>) => {
      if (submittingRef.current) return false;
      submittingRef.current = true;
      const ownerId = accountRef.current;
      setPending('assignment');
      let proceed = false;
      try {
        proceed = await confirm();
      } finally {
        if (ownerId === accountRef.current) {
          setPending(null);
          submittingRef.current = false;
        }
      }
      return proceed && ownerId === accountRef.current ? send() : false;
    };
    if (target === 'cohort') {
      const cohortId = String(values.get('cohort_id') || '');
      if (!cohortId) return missing('cohort_id', 'Chưa chọn lớp.');
      const sameClassGive = findExistingGive(data.assignments, { promptId, cohortId });
      const body: Record<string, unknown> = { prompt_ids: [promptId], cohort_id: cohortId, analysis_level: analysisLevel, grading_tier: gradingTier };
      if (deadline) body.deadline = deadline;
      if (name) body.name = name;
      void submitGive(async () => {
        if (!(await confirmRegive(sameClassGive))) return false;
        // BL-18: members may hold the prompt from another give (individual, other
        // class, admin). Ask with the same overlap the result banner reports,
        // unless the re-give of this class was just confirmed above.
        if (!sameClassGive && !(await confirmCohortOverlap(promptId, cohortId, promptTitle))) return false;
        return true;
      }, () => mutate('assignment', () => window.api.post(requestPath('/instructor/assignments/fan-out'), withRequestId('/instructor/assignments/fan-out', body)), fanOutResultBanner)).then(resetOnSuccess);
      return;
    }
    const studentId = String(values.get('student_id') || '');
    if (!studentId) return missing('student_id', 'Chưa chọn học viên.');
    const existingGive = findExistingGive(data.assignments, { promptId, studentId });
    const body: Record<string, unknown> = { prompt_id: promptId, student_id: studentId, analysis_level: analysisLevel, grading_tier: gradingTier };
    if (deadline) body.deadline = deadline;
    if (name) body.name = name;
    void submitGive(async () => {
      if (!(await confirmRegive(existingGive))) return false;
      return true;
    }, () => mutate('assignment', () => window.api.post(requestPath('/instructor/assignments'), withRequestId('/instructor/assignments', body)), ASSIGNMENT_COPY.studentSuccess)).then(resetOnSuccess);
  };

  const confirmCohortOverlap = async (promptId: string, cohortId: string, promptTitle: string) => {
    if (pending) return false;
    const ownerId = accountRef.current;
    setPending('assignment');
    try {
      const preview = normalizeDuplicatesPreview(await postBrowserJsonAt(
        '/instructor/assignments/duplicates-preview',
        requestPath('/instructor/assignments/duplicates-preview'), { prompt_ids: [promptId], cohort_id: cohortId },
      ));
      if (ownerId !== accountRef.current) return false;
      const message = preview ? cohortOverlapConfirmMessage(preview, promptTitle) : null;
      // An unreadable preview does not block the give: its result banner still
      // reports duplicates_warning from the write itself.
      return !message || await askConfirm(message);
    } catch (caught) {
      return ownerId === accountRef.current && !deny(caught);
    } finally {
      if (ownerId === accountRef.current) setPending(null);
    }
  };

  const openStudent = async (studentId: string) => {
    const ownerId = accountRef.current;
    const requestId = ++drawerSequence.current;
    setDrawerStudentId(studentId);
    setDrawerSummary(null);
    setDrawerError(null);
    try {
      const raw = await window.api.get<unknown>(requestPath(`/instructor/students/${encodeURIComponent(studentId)}/summary`));
      const normalized = normalizeInstructorSummary(raw);
      if (!normalized) throw new Error('Dữ liệu hồ sơ học viên không đúng định dạng.');
      if (requestId === drawerSequence.current && ownerId === accountRef.current) setDrawerSummary(normalized);
    } catch (caught) {
      if (ownerId === accountRef.current && deny(caught)) return;
      if (requestId === drawerSequence.current && ownerId === accountRef.current) setDrawerError(messageOf(caught));
    }
  };

  const closeDrawer = () => {
    drawerSequence.current += 1;
    setDrawerStudentId(null);
    setDrawerSummary(null);
    setDrawerError(null);
  };

  useEffect(() => {
    if (!drawerStudentId) return undefined;
    const close = (event: KeyboardEvent) => { if (event.key === 'Escape') closeDrawer(); };
    document.addEventListener('keydown', close);
    return () => document.removeEventListener('keydown', close);
  }, [drawerStudentId]);

  const claimAndGrade = async (item: any) => {
    if (pending) return;
    const ownerId = accountRef.current;
    setPending(`review:${item.reviewId}`);
    setBanner(null);
    try {
      if (item.status !== 'claimed') {
        await window.api.post(requestPath(`/instructor/reviews/${encodeURIComponent(item.reviewId)}/claim`), {});
      }
      if (ownerId !== accountRef.current) return;
      const refreshed = await loadAll(asInstructor, undefined, ownerId);
      const reconciled = refreshed?.queue.find((row) => row.reviewId === item.reviewId && row.status === 'claimed');
      if (!reconciled) {
        setBanner({ tone: 'warning', message: 'Chưa xác nhận được quyền chấm từ dữ liệu canonical. Hệ thống không tự gửi lại yêu cầu nhận bài.' });
        setPending(null);
        return;
      }
      window.location.assign(instructorGradeHref(item.essayId, item.reviewId, asInstructor));
    } catch (caught: any) {
      if (ownerId !== accountRef.current || deny(caught)) return;
      const refreshed = await loadAll(asInstructor, undefined, ownerId);
      const reconciled = refreshed?.queue.find((row) => row.reviewId === item.reviewId && row.status === 'claimed');
      if (reconciled) {
        window.location.assign(instructorGradeHref(item.essayId, item.reviewId, asInstructor));
        return;
      }
      const prefix = caught?.status === 403 ? 'Bài này không thuộc bạn.'
        : caught?.status === 409 ? 'Bài đã được người khác nhận chấm.' : messageOf(caught);
      setBanner({ tone: 'danger', message: prefix });
      setPending(null);
    }
  };

  const signOut = async () => {
    const client = window.getSupabase?.() as any;
    await rememberSignedOutSession(client); // U-07: /login must not boot this session
    try { await client?.auth?.signOut?.(); } catch { /* redirect still clears page state */ }
    clearPersistedAuthSession(); // a failed revoke leaves the session persisted
    clearWritingLocalDrafts();
    window.location.replace('/');
  };

  if (inactive) return <main className="av2-root"><InstructorInactiveState className={cx('ins-state is-error', styles.state, styles.stateError)} drafts={drafts} /></main>;
  if (phase === 'loading') return <main className={cx('av2-root ins-state', styles.state)} role="status">Đang kiểm tra quyền và tải workspace…</main>;
  if (phase === 'denied') return <main className={cx('av2-root ins-state', styles.state)} role="alert"><strong>Bạn không có quyền truy cập trang giảng viên.</strong><a href="/home">Quay lại trang học</a></main>;
  if (phase === 'error') return <main className={cx('av2-root ins-state is-error', styles.state, styles.stateError)} role="alert"><strong>Không mở được workspace giảng viên.</strong><span>{loadError}</span><button type="button" onClick={() => window.location.reload()}>Tải lại</button></main>;

  return (
    <div className={cx('av2-root', styles.shell)}>
      <header className={cx('ins-top', styles.top)}>
        <a href="/home" className={cx('ins-brand', styles.brand)}>Aver<span>.</span>Learning</a>
        <span className={cx('ins-role', styles.role)}>Giảng viên</span>
        {/* Beside the brand, not in the actions row: at 360px that row holds four items (PC-J580). */}
        <QuickSearchButton className={cx('ins-top__search', styles.topSearch)} />
        <div className={cx('ins-top__actions', styles.topActions)}>
          <a href="/home">← Về trang học</a>
          <button type="button" onClick={() => void refresh()} disabled={!!pending}>{pending === 'refresh' ? 'Đang tải…' : 'Làm mới'}</button>
          <button type="button" onClick={() => void signOut()}>Đăng xuất</button>
          <ThemeToggleButton />
        </div>
      </header>

      <nav className={cx('ins-tabs', styles.tabs)} aria-label="Không gian giảng viên">
        {([['roster', 'Học viên'], ['classes', 'Lớp & Mã'], ['assign', 'Giao bài'], ['grade', 'Chấm bài']] as const).map(([key, label]) => (
          <button type="button" key={key} className={tab === key ? cx('is-active', styles.tabActive) : ''} onClick={() => selectTab(key)}>{label}</button>
        ))}
      </nav>

      <main className={cx('ins-main', styles.main)} ref={mainRef}>
        {asInstructor && <aside className={cx('ins-banner is-warning', styles.banner, styles.bannerWarning)}><span>Đang xem như giảng viên <code>{asInstructor}</code>. Mỗi request được backend ghi audit.</span><a href="/admin/instructors">Thoát impersonation</a></aside>}
        {banner && <div className={cx(`ins-banner is-${banner.tone}`, styles.banner, banner.tone === 'success' ? styles.bannerSuccess : banner.tone === 'danger' ? styles.bannerDanger : styles.bannerWarning)} role={banner.tone === 'danger' ? 'alert' : 'status'}>{banner.message}</div>}
        {loadError && <div className={cx('ins-banner is-danger', styles.banner, styles.bannerDanger)} role="alert"><span>Không thể làm mới; đang giữ snapshot trước đó. {loadError}</span><button type="button" onClick={() => void refresh()}>Thử lại</button></div>}

        {tab === 'roster' && <section aria-labelledby="roster-title">
          <div className={cx('ins-heading', styles.heading)}><div><p>Danh sách phụ trách</p><h1 id="roster-title">Học viên của tôi</h1></div><strong>{data.students.length}</strong></div>
          <div className={cx('ins-card ins-table-wrap', styles.card, styles.tableWrap, styles.cardTableWrap)}><table className={cx('ins-table', styles.table)}><thead><tr><th>Học viên</th><th>Mã HV</th><th>Lớp</th><th>Tài khoản</th></tr></thead><tbody>
            {data.students.length ? data.students.map((student) => <tr key={student.id} className={cx('is-clickable', styles.clickable)} onClick={() => void openStudent(student.id)}><td><button type="button" className={cx('ins-row-link', styles.rowLink)}>{student.fullName}</button></td><td><code>{student.studentCode}</code></td><td>{cohortLabel(student.cohortId, student.cohortHidden, cohortNames)}</td><td><StatusPill tone={student.userId ? 'success' : 'neutral'}>{student.userId ? 'Đã kích hoạt' : 'Chưa kích hoạt'}</StatusPill></td></tr>)
              : <EmptyRow columns={4}>Chưa có học viên. Tạo mã ghi danh ở tab “Lớp & Mã”.</EmptyRow>}
          </tbody></table></div>
        </section>}

        {tab === 'classes' && <section aria-labelledby="classes-title">
          <div className={cx('ins-heading', styles.heading)}><div><p>Quản lý danh sách</p><h1 id="classes-title">Lớp & Mã ghi danh</h1></div></div>
          <div className={cx('ins-grid', styles.grid)}>
            <article className={cx('ins-card', styles.card)}><h2>Lớp của tôi</h2><form className={cx('ins-form-row', styles.formRow)} onSubmit={createCohort}><label><span>Tên lớp mới</span><input name="name" required placeholder="VD: Lớp IELTS tối T2-4" /></label><button type="submit" disabled={!!pending}>{pending === 'cohort' ? 'Đang tạo…' : 'Tạo lớp'}</button></form>
              <div className={cx('ins-table-wrap', styles.tableWrap)}><table className={cx('ins-table', styles.table)}><thead><tr><th>Lớp</th><th>Ngày tạo</th></tr></thead><tbody>{data.cohorts.length ? data.cohorts.map((cohort) => <tr key={cohort.id}><td>{cohort.name}</td><td>{formatDate(cohort.createdAt)}</td></tr>) : <EmptyRow columns={2}>Chưa có lớp.</EmptyRow>}</tbody></table></div>
            </article>
            <article className={cx('ins-card', styles.card)}><h2>Mã ghi danh học viên</h2><p className={cx('ins-note', styles.note)}>Mã cấp quyền học viên; backend luôn chặn cấp role giảng viên.</p><form className={cx('ins-form-row', styles.formRow)} onSubmit={mintCodes}><label><span>Gắn vào lớp</span><select name="cohort_id"><option value="">Không gắn lớp</option>{data.cohorts.map((cohort) => <option key={cohort.id} value={cohort.id}>{cohort.name}</option>)}</select></label><label><span>Số mã</span><input name="count" type="number" min="1" max="50" defaultValue="1" /></label><button type="submit" disabled={!!pending}>{pending === 'codes' ? 'Đang tạo…' : 'Tạo mã'}</button></form>
              <div className={cx('ins-table-wrap', styles.tableWrap)}><table className={cx('ins-table', styles.table)}><thead><tr><th>Mã</th><th>Trạng thái</th><th>Lớp</th></tr></thead><tbody>{data.codes.length ? data.codes.map((code) => <tr key={code.id}><td><code className={cx('ins-code', styles.code)}>{code.code}</code></td><td><StatusPill tone={code.isUsed ? 'success' : 'neutral'}>{code.isUsed ? 'Đã dùng' : 'Chưa dùng'}</StatusPill></td><td>{cohortLabel(code.cohortId, code.cohortHidden, cohortNames)}</td></tr>) : <EmptyRow columns={3}>Chưa có mã.</EmptyRow>}</tbody></table></div>
            </article>
          </div>
          {classRepeatErrors.map((entry) => (
            <ClassRepeatErrorsBlock
              key={entry.cohort_id}
              payload={entry}
              classLabel={entry.cohort_name}
              className={cx('ins-card acx-repeat-errors', styles.card)}
              idPrefix={`ins-repeat-${entry.cohort_id}`}
              profileAction={{
                kind: 'button',
                canOpenStudent: (student) => data.students.some((row) => row.id === student.student_id),
                onOpenStudent: (studentId) => void openStudent(studentId),
              }}
            />
          ))}
        </section>}

        {tab === 'assign' && <section aria-labelledby="assign-title">
          <div className={cx('ins-heading', styles.heading)}><div><p>Quy trình bài viết</p><h1 id="assign-title">Giao bài</h1></div></div>
          <div className={cx('ins-grid', styles.grid)}>
            <article className={cx('ins-card', styles.card)}><h2>Giao một đề bài</h2>{!data.prompts.length && <p className={cx('ins-empty', styles.empty)}>Tạo đề bài nhanh trước khi giao.</p>}<form className={cx('ins-form', styles.form)} onSubmit={createAssignment} noValidate><label><span>Đề bài</span><select name="prompt_id" required><option value="">Chọn đề bài</option>{data.prompts.map((prompt) => <option key={prompt.id} value={prompt.id}>{prompt.title}</option>)}</select></label><label><span>Tên bài (học viên sẽ thấy)</span><input name="name" maxLength={200} placeholder="VD: Buổi 5 — Task 2" /></label><fieldset><legend>Giao cho</legend><label className={cx('ins-radio', styles.radio)}><input type="radio" name="target" value="cohort" checked={assignmentTarget === 'cohort'} onChange={() => setAssignmentTarget('cohort')} /> Cả lớp</label><label className={cx('ins-radio', styles.radio)}><input type="radio" name="target" value="student" checked={assignmentTarget === 'student'} onChange={() => setAssignmentTarget('student')} /> Học viên lẻ</label></fieldset>{assignmentTarget === 'cohort' ? <label><span>Lớp</span><select name="cohort_id"><option value="">Chọn lớp</option>{data.cohorts.map((cohort) => <option key={cohort.id} value={cohort.id}>{cohort.name}</option>)}</select></label> : <label><span>Học viên lẻ</span><select name="student_id"><option value="">Chọn học viên</option>{data.students.map((student) => <option key={student.id} value={student.id}>{student.fullName} ({student.studentCode})</option>)}</select></label>}<label><span>Hạn nộp (giờ Việt Nam)</span><input name="deadline" type="datetime-local" /></label><label><span>Độ sâu phản hồi</span><select name="analysis_level" defaultValue="3">{[1,2,3,4,5].map((level) => <option key={level} value={level}>L{level}</option>)}</select></label><label><span>AI chấm nháp trước khi bạn chấm</span><select name="grading_tier" defaultValue="standard"><option value="standard">Tiêu chuẩn — 1 lượt AI</option><option value="deep">Chuyên sâu — 3 lượt AI</option></select></label><p className={cx('ins-note', styles.note)}>Bài giao từ trang này luôn vào mục Chấm bài để bạn chấm và trả. Học viên thấy trạng thái “Giáo viên đang review bài” và chỉ thấy band khi bạn trả bài.</p><button type="submit" disabled={!!pending}>{pending === 'assignment' ? 'Đang giao…' : 'Giao bài'}</button></form></article>
            <article className={cx('ins-card', styles.card)}><h2>Tạo đề bài nhanh</h2><form className={cx('ins-form', styles.form)} onSubmit={createPrompt}><label><span>Tiêu đề</span><input name="title" required placeholder="VD: Task 2 — Technology" /></label><label><span>Dạng</span><select name="task_type" defaultValue="task2"><option value="task2">Task 2</option><option value="task1_academic">Task 1 (Academic)</option><option value="task1_general">Task 1 (General)</option></select></label><label><span>Đề bài</span><textarea name="prompt_text" rows={7} required /></label><button type="submit" disabled={!!pending}>{pending === 'prompt' ? 'Đang tạo…' : 'Tạo đề bài'}</button></form></article>
          </div>
          <article className={cx('ins-card', styles.card)}><h2>Ma trận nộp bài</h2><div className={cx('ins-table-wrap', styles.tableWrap)}><table className={cx('ins-table', styles.table)}><thead>{matrix.columns.length ? <tr><th>Học viên</th>{matrix.columns.map((column: any) => <th key={column.id}>{column.title}</th>)}</tr> : null}</thead><tbody>{matrix.columns.length ? matrix.rows.map((row: any) => <tr key={row.student.id}><td>{row.student.fullName}</td>{row.cells.map((cell: any, index: number) => { const status = assignmentTone(cell); const deadline = matrixDeadlineLabel(cell); return <td key={matrix.columns[index].id}><StatusPill tone={status.tone}>{status.label}</StatusPill>{deadline && <small className={cx('ins-cell-deadline', styles.cellDeadline)}>{deadline}</small>}</td>; })}</tr>) : <EmptyRow columns={1}>Chưa giao bài nào.</EmptyRow>}</tbody></table></div><p className={cx('ins-note', styles.note)}>Trạng thái lấy từ dữ liệu bài giao; “Trễ” chỉ áp dụng khi chưa nộp và đã quá hạn.</p></article>
        </section>}

        {tab === 'grade' && <section aria-labelledby="grade-title">
          <div className={cx('ins-heading', styles.heading)}><div><p>Hàng chờ phụ trách</p><h1 id="grade-title">Hàng chờ chấm</h1></div><strong>{data.queue.length}</strong></div>
          <div className={cx('ins-card ins-table-wrap', styles.card, styles.tableWrap, styles.cardTableWrap)}><table className={cx('ins-table', styles.table)}><thead><tr><th>Học viên</th><th>Dạng</th><th>Trạng thái</th><th>Thao tác</th></tr></thead><tbody>{data.queue.length ? data.queue.map((item) => <tr key={item.reviewId}><td>{item.studentEmail || item.essayId}<small className={cx('ins-cell-meta', styles.cellMeta)}>{queueRowIdentity(item)}</small></td><td>{displayLabel(TASK_LABELS, item.taskType)}</td><td><StatusPill tone={item.status === 'claimed' ? 'warning' : 'neutral'}>{displayLabel(QUEUE_STATUS_LABELS, item.status)}</StatusPill></td><td><button type="button" onClick={() => void claimAndGrade(item)} disabled={!!pending}>{pending === `review:${item.reviewId}` ? 'Đang xác nhận…' : item.status === 'claimed' ? 'Chấm tiếp' : 'Nhận chấm'}</button></td></tr>) : <EmptyRow columns={4}>Không có bài chờ chấm.</EmptyRow>}</tbody></table></div>
        </section>}
      </main>

      <AdminV2Dialog open={confirmMessage !== null} title={ASSIGNMENT_COPY.confirmTitle} onClose={() => answerConfirm(false)} actions={<><Button variant="secondary" onClick={() => answerConfirm(false)}>{ASSIGNMENT_COPY.confirmCancel}</Button><Button onClick={() => answerConfirm(true)}>{ASSIGNMENT_COPY.confirmAccept}</Button></>}>
        <p className={cx('acd-dialog__description', styles.dialogDescription)}>{confirmMessage}</p>
      </AdminV2Dialog>

      {drawerStudentId && <><button type="button" className={cx('ins-drawer-backdrop', styles.drawerBackdrop)} aria-label="Đóng hồ sơ học viên" onClick={closeDrawer} /><aside className={cx('ins-drawer', styles.drawer)} aria-label="Hồ sơ học viên" aria-live="polite"><button type="button" className={cx('ins-drawer__close', styles.drawerClose)} onClick={closeDrawer} aria-label="Đóng">×</button>{drawerError && <div className={cx('ins-banner is-danger', styles.banner, styles.bannerDanger)} role="alert">{drawerError}</div>}{!drawerError && !drawerSummary && <p className={cx('ins-empty', styles.empty)}>Đang tải hồ sơ…</p>}{drawerSummary && <><p className={cx('ins-kicker', styles.kicker)}>Hồ sơ học viên</p><h2>{drawerSummary.student.fullName}</h2><p className={cx('ins-note', styles.note)}>{drawerSummary.student.studentCode}{drawerSummary.student.targetBand ? ` · Mục tiêu ${drawerSummary.student.targetBand}` : ''}</p><dl className={cx('ins-stats', styles.stats)}><div><dt>Tổng bài</dt><dd>{drawerSummary.stats.totalEssays}</dd></div><div><dt>Đã chấm</dt><dd>{drawerSummary.stats.gradedCount}</dd></div><div><dt>Gắn cờ</dt><dd>{drawerSummary.stats.flaggedCount}</dd></div><div><dt>Band TB 5 bài</dt><dd>{drawerSummary.stats.averageBandLast5 ?? '—'}</dd></div></dl><h3>Bài gần đây</h3><div className={cx('ins-table-wrap', styles.tableWrap)}><table className={cx('ins-table', styles.table)}><thead><tr><th>Dạng</th><th>Trạng thái</th></tr></thead><tbody>{drawerSummary.recentEssays.length ? drawerSummary.recentEssays.map((essay: any) => <tr key={essay.id}><td>{displayLabel(TASK_LABELS, essay.taskType)}</td><td>{displayLabel(ESSAY_STATUS_LABELS, essay.status)}</td></tr>) : <EmptyRow columns={2}>Chưa có bài.</EmptyRow>}</tbody></table></div></>}</aside></>}
    </div>
  );
}
