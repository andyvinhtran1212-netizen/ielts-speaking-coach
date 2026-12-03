'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react';
import { useSearchParams } from 'next/navigation';

import { InstructorTodo } from '@/app/(authed-admin)/(overview)/admin/admin-todo';
import { Dialog } from '@/components/admin-directory-ui';
import { QuickSearchButton } from '@/components/staff-quick-search';
import { ThemeToggleButton } from '@/components/theme-toggle-button';
import { instructorTabFromSearch, parseAsInstructorScope } from '@/lib/admin-frame-model.mjs';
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
} from '@/lib/instructor-dashboard-model.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';
import { clearPersistedAuthSession, rememberSignedOutSession } from '@/lib/auth/sign-out-state.mjs';

import { InstructorInactiveState, useInstructorInactiveGuard } from './instructor-inactive';

type Tab = 'roster' | 'classes' | 'assign' | 'grade' | 'today' | 'students' | 'grading';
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

function messageOf(caught: unknown) {
  return caught instanceof Error ? caught.message : String(caught || 'Lỗi không xác định.');
}

function formatDate(value: string | null) {
  if (!value) return '—';
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? '—' : new Intl.DateTimeFormat('vi-VN').format(parsed);
}

function StatusPill({ tone, children }: { tone: string; children: ReactNode }) {
  return <span className={`ins-pill is-${tone}`}>{children}</span>;
}

function EmptyRow({ columns, children }: { columns: number; children: ReactNode }) {
  return <tr><td colSpan={columns} className="ins-empty">{children}</td></tr>;
}

export function InstructorDashboard({ frameV2 = false }: { frameV2?: boolean }) {
  const { status, user } = useAuth();
  const searchParams = useSearchParams();
  const queryKey = searchParams?.toString() || (typeof window !== 'undefined' ? window.location.search : '');
  const [tab, setTab] = useState<Tab>(() => (frameV2 ? instructorTabFromSearch(queryKey) : 'roster'));
  const legacyLoadedFor = useRef<string | null>(null);
  const loadedScopeRef = useRef<string | null>(null);
  const [phase, setPhase] = useState<'loading' | 'ready' | 'denied' | 'error'>('loading');
  const [accountAuth, setAccountAuth] = useState<{ userId: string; role: 'instructor' | 'admin' } | null>(null);
  const accountRole = status === 'signed-in' && user?.id && accountAuth?.userId === user.id ? accountAuth.role : null;
  const instructorScope = parseAsInstructorScope(queryKey);
  const asInstructor = accountRole === 'admin' && instructorScope.ok ? instructorScope.target : null;
  const asInstructorRef = useRef<string | null>(asInstructor);
  asInstructorRef.current = asInstructor;
  const [data, setData] = useState<DataState>(EMPTY_DATA);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [banner, setBanner] = useState<Banner>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [assignmentTarget, setAssignmentTarget] = useState<'cohort' | 'student'>('cohort');
  const [drawerStudentId, setDrawerStudentId] = useState<string | null>(null);
  const [drawerSummary, setDrawerSummary] = useState<any>(null);
  const [drawerError, setDrawerError] = useState<string | null>(null);
  const [confirmMessage, setConfirmMessage] = useState<string | null>(null);
  const confirmResolve = useRef<((ok: boolean) => void) | null>(null);
  const authSequence = useRef(0);
  const sequence = useRef(0);
  const drawerSequence = useRef(0);
  // PC-J114: `pending` is state read from this render's closure, so two events
  // before the next render both pass it. This ref locks synchronously.
  const submittingRef = useRef(false);
  const scopeEpochRef = useRef(0);
  const activeLockTokenRef = useRef(0);
  const nextLockTokenRef = useRef(0);
  // INSTRUCTORGIVE-0044: one request_id per give intent (account, target, path
  // and body). Re-sending the same give after an error or a lost response
  // reuses the id, so the backend replays instead of giving twice; a success
  // or any change to the give starts a new id. `giveRequests` keeps per-intent
  // IDs across scope switches (A -> B -> A) until that intent succeeds or account changes.
  const giveRequest = useRef<{ intent: string; id: string } | null>(null);
  const giveRequests = useRef<Map<string, string>>(new Map());
  const confirmScopeRef = useRef<{ epoch: number; ownerId: string; target: string | null } | null>(null);
  const accountKey = status === 'signed-in' && user?.id ? user.id : '';
  const accountRef = useRef(accountKey);
  accountRef.current = accountKey;
  const mainRef = useRef<HTMLElement>(null);
  // FR-014: an inactive 403 after load replaces the workspace (typed text is kept).
  const { inactive, drafts, deny, reset: resetInactive } = useInstructorInactiveGuard(mainRef);

  const requestPath = useCallback((path: string, target = asInstructor) => (
    instructorApiPath(path, target)
  ), [asInstructor]);

  const loadAll = useCallback(async (
    target: string | null,
    requestId = ++sequence.current,
    ownerId = accountRef.current,
  ) => {
    if (!ownerId || ownerId !== accountRef.current || target !== asInstructorRef.current) return null;
    setLoadError(null);
    const paths = [
      '/instructor/cohorts',
      '/instructor/students',
      '/instructor/prompts',
      ...(frameV2 ? [] : ['/instructor/codes']),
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
      const offset = frameV2 ? 0 : 1;
      const normalized: DataState = {
        cohorts: normalizeInstructorCohorts(raw[0]),
        students: normalizeInstructorStudents(raw[1]),
        prompts: normalizeInstructorPrompts(raw[2]),
        codes: frameV2 ? [] : normalizeInstructorCodes(raw[3]),
        assignments: normalizeInstructorAssignments(raw[3 + offset]),
        queue: normalizeInstructorQueue(raw[4 + offset]),
      } as DataState;
      if (Object.values(normalized).some((value) => value === null)) {
        throw new Error('Backend trả dữ liệu giảng viên không đúng định dạng.');
      }
      if (requestId !== sequence.current || ownerId !== accountRef.current || target !== asInstructorRef.current) return null;
      setData(normalized);
      setPhase('ready');
      return normalized;
    } catch (caught) {
      if (ownerId === accountRef.current && deny(caught)) return null;
      if (requestId === sequence.current && ownerId === accountRef.current && target === asInstructorRef.current) {
        setLoadError(messageOf(caught));
        setPhase((current) => current === 'ready' ? current : 'error');
      }
      return null;
    }
  }, [deny, frameV2]);

  // W-12: a token refresh that never settles (GoTrue down/hanging) keeps the
  // provider in initial-loading; fail closed to /login instead of waiting forever.
  useEffect(() => {
    if (status !== 'initial-loading') return undefined;
    const timer = window.setTimeout(() => window.location.replace('/login'), AUTH_SETTLE_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [status]);

  useEffect(() => {
    giveRequest.current = null;
    giveRequests.current.clear();
  }, [accountKey]);

  useEffect(() => {
    // An account change cancels an open give confirmation; it belonged to the previous account.
    confirmResolve.current?.(false);
    confirmResolve.current = null;
    setConfirmMessage(null);
    if (status === 'signed-out') {
      window.location.replace('/login');
      return;
    }
    if (status !== 'signed-in' || !user?.id) {
      setAccountAuth(null);
      return;
    }
    let active = true;
    const ownerId = user.id;
    const authRequestId = ++authSequence.current;
    legacyLoadedFor.current = null;
    loadedScopeRef.current = null;
    scopeEpochRef.current += 1;
    activeLockTokenRef.current = 0;
    setAccountAuth(null);
    resetInactive();
    setPhase('loading');
    setData(EMPTY_DATA);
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
        if (!active || authRequestId !== authSequence.current) return;
        if (!['instructor', 'admin'].includes(normalizedProfile.role)) {
          setPhase('denied');
          return;
        }
        setAccountAuth({ userId: ownerId, role: normalizedProfile.role as 'instructor' | 'admin' });
      } catch (caught) {
        if (active && authRequestId === authSequence.current && !deny(caught)) {
          setLoadError(messageOf(caught));
          setPhase('error');
        }
      }
    })();
    return () => { active = false; authSequence.current += 1; sequence.current += 1; drawerSequence.current += 1; };
  }, [status, user?.id, deny, resetInactive]);

  useEffect(() => {
    if (frameV2) setTab(instructorTabFromSearch(queryKey));
  }, [frameV2, queryKey]);

  useEffect(() => {
    if (status !== 'signed-in' || !user?.id || !accountRole) return;
    const scopeKey = `${user.id}:${asInstructor ?? ''}`;
    if (loadedScopeRef.current !== scopeKey) {
      loadedScopeRef.current = scopeKey;
      legacyLoadedFor.current = null;
      scopeEpochRef.current += 1;
      activeLockTokenRef.current = 0;
      sequence.current += 1;
      drawerSequence.current += 1;
      confirmResolve.current?.(false);
      confirmResolve.current = null;
      setConfirmMessage(null);
      submittingRef.current = false;
      setPending(null);
      setData(EMPTY_DATA);
      setBanner(null);
      setLoadError(null);
      setDrawerStudentId(null);
      setDrawerSummary(null);
      setDrawerError(null);
      if (!(frameV2 && tab === 'today')) setPhase('loading');
    }
    if (!instructorScope.ok) {
      legacyLoadedFor.current = null;
      setLoadError(
        instructorScope.reason === 'multiple'
          ? 'URL có nhiều as_instructor. Hãy mở lại workspace từ trang Admin.'
          : 'URL có as_instructor trống. Hãy mở lại workspace từ trang Admin.',
      );
      setPhase('error');
      return;
    }
    if (frameV2 && tab === 'today') {
      setLoadError(null);
      setPhase('ready');
      return;
    }
    if (legacyLoadedFor.current === scopeKey) return;
    setLoadError(null);
    setPhase('loading');
    const requestId = ++sequence.current;
    let live = true;
    (async () => {
      const loaded = await loadAll(asInstructor, requestId, user.id);
      if (live && loaded && requestId === sequence.current) {
        legacyLoadedFor.current = scopeKey;
      }
    })();
    return () => { live = false; sequence.current += 1; };
  }, [status, user?.id, accountRole, asInstructor, instructorScope.ok, instructorScope.reason, frameV2, tab, loadAll]);

  const cohortNames = useMemo(() => new Map(data.cohorts.map((cohort) => [cohort.id, cohort.name])), [data.cohorts]);
  const matrix = useMemo(() => buildInstructorMatrix(data.students, data.prompts, data.assignments), [data]);

  const isCurrentScope = (capturedEpoch: number, ownerId: string, targetInstructor: string | null) => (
    capturedEpoch === scopeEpochRef.current
    && ownerId === accountRef.current
    && targetInstructor === asInstructorRef.current
  );

  const refresh = async () => {
    if (pending || submittingRef.current) return;
    const lockToken = ++nextLockTokenRef.current;
    const capturedEpoch = scopeEpochRef.current;
    const ownerId = accountRef.current;
    const targetInstructor = asInstructorRef.current;
    activeLockTokenRef.current = lockToken;
    submittingRef.current = true;
    setPending('refresh');
    try {
      await loadAll(targetInstructor, undefined, ownerId);
    } finally {
      if (activeLockTokenRef.current === lockToken && isCurrentScope(capturedEpoch, ownerId, targetInstructor)) {
        activeLockTokenRef.current = 0;
        setPending(null);
        submittingRef.current = false;
      }
    }
  };

  const mutate = async (key: string, action: () => Promise<unknown>, success: string | ((result: unknown) => NonNullable<Banner>)) => {
    if (pending || submittingRef.current) return;
    submittingRef.current = true;
    const lockToken = ++nextLockTokenRef.current;
    const capturedEpoch = scopeEpochRef.current;
    const ownerId = accountRef.current;
    const targetInstructor = asInstructorRef.current;
    activeLockTokenRef.current = lockToken;
    setPending(key);
    setBanner(null);
    try {
      const result = await action();
      if (!isCurrentScope(capturedEpoch, ownerId, targetInstructor)) return false;
      const refreshed = await loadAll(targetInstructor, undefined, ownerId);
      if (!isCurrentScope(capturedEpoch, ownerId, targetInstructor)) return false;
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
      if (!isCurrentScope(capturedEpoch, ownerId, targetInstructor) || deny(caught)) return false;
      const refreshed = await loadAll(targetInstructor, undefined, ownerId);
      if (!isCurrentScope(capturedEpoch, ownerId, targetInstructor)) return false;
      setBanner({
        tone: 'danger',
        message: refreshed
          ? `${messageOf(caught)} Dữ liệu canonical đã được tải lại; hệ thống không tự gửi lại mutation.`
          : `${messageOf(caught)} Chưa xác nhận được trạng thái canonical; hệ thống không tự gửi lại mutation. Hãy làm mới trước khi tiếp tục.`,
      });
      return false;
    } finally {
      if (activeLockTokenRef.current === lockToken) {
        activeLockTokenRef.current = 0;
        if (ownerId === accountRef.current) {
          setPending(null);
          submittingRef.current = false;
        }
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
    if (frameV2) return;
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
    const capturedEpochAtSubmit = scopeEpochRef.current;
    const capturedOwnerAtSubmit = accountRef.current;
    const capturedTargetAtSubmit = asInstructorRef.current;
    // W-06: re-giving is allowed (ALLOW + WARN) but must be a deliberate choice.
    const confirmRegive = async (existing: unknown) => !existing || askConfirm(duplicateGiveConfirmMessage(existing, promptTitle, target as 'cohort' | 'student'));
    let sentIntent = '';
    const resetOnSuccess = (ok: boolean | undefined) => { if (ok) { giveRequest.current = null; if (sentIntent) giveRequests.current.delete(sentIntent); if (isCurrentScope(capturedEpochAtSubmit, capturedOwnerAtSubmit, capturedTargetAtSubmit)) { form.reset(); setAssignmentTarget('cohort'); } } };
    const withRequestId = (path: string, body: Record<string, unknown>) => {
      const intent = JSON.stringify([capturedOwnerAtSubmit, capturedTargetAtSubmit, path, body]);
      const savedId = giveRequests.current.get(intent);
      if (savedId) giveRequest.current = { intent, id: savedId };
      if (giveRequest.current?.intent !== intent) giveRequest.current = { intent, id: crypto.randomUUID() };
      giveRequests.current.set(intent, giveRequest.current.id);
      sentIntent = intent;
      return { ...body, request_id: giveRequest.current.id };
    };
    // Keep other mutation buttons disabled while the lock spans confirmation.
    // Both are handed to mutate() in the same tick after the account check.
    const submitGive = async (confirm: () => Promise<boolean>, send: () => Promise<boolean | undefined>) => {
      if (submittingRef.current) return false;
      submittingRef.current = true;
      const confirmToken = ++nextLockTokenRef.current;
      activeLockTokenRef.current = confirmToken;
      confirmScopeRef.current = { epoch: capturedEpochAtSubmit, ownerId: capturedOwnerAtSubmit, target: capturedTargetAtSubmit };
      setPending('assignment');
      let proceed = false;
      try {
        proceed = await confirm();
      } finally {
        if (activeLockTokenRef.current === confirmToken) {
          activeLockTokenRef.current = 0;
          if (isCurrentScope(capturedEpochAtSubmit, capturedOwnerAtSubmit, capturedTargetAtSubmit)) {
            setPending(null);
            submittingRef.current = false;
          }
        }
      }
      return proceed && isCurrentScope(capturedEpochAtSubmit, capturedOwnerAtSubmit, capturedTargetAtSubmit) ? send() : false;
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
    const scope = confirmScopeRef.current ?? {
      epoch: scopeEpochRef.current,
      ownerId: accountRef.current,
      target: asInstructorRef.current,
    };
    try {
      const preview = normalizeDuplicatesPreview(await postBrowserJsonAt(
        '/instructor/assignments/duplicates-preview',
        requestPath('/instructor/assignments/duplicates-preview'), { prompt_ids: [promptId], cohort_id: cohortId },
      ));
      if (!isCurrentScope(scope.epoch, scope.ownerId, scope.target)) return false;
      const message = preview ? cohortOverlapConfirmMessage(preview, promptTitle) : null;
      // An unreadable preview does not block the give: its result banner still
      // reports duplicates_warning from the write itself.
      return !message || await askConfirm(message);
    } catch (caught) {
      return isCurrentScope(scope.epoch, scope.ownerId, scope.target) && !deny(caught);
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
    if (pending || submittingRef.current) return;
    const lockToken = ++nextLockTokenRef.current;
    const capturedEpoch = scopeEpochRef.current;
    const ownerId = accountRef.current;
    const targetInstructor = asInstructorRef.current;
    activeLockTokenRef.current = lockToken;
    submittingRef.current = true;
    setPending(`review:${item.reviewId}`);
    setBanner(null);
    try {
      if (item.status !== 'claimed') {
        await window.api.post(instructorApiPath(`/instructor/reviews/${encodeURIComponent(item.reviewId)}/claim`, targetInstructor), {});
      }
      if (!isCurrentScope(capturedEpoch, ownerId, targetInstructor)) return;
      const refreshed = await loadAll(targetInstructor, undefined, ownerId);
      if (!isCurrentScope(capturedEpoch, ownerId, targetInstructor)) return;
      const reconciled = refreshed?.queue.find((row) => row.reviewId === item.reviewId && row.status === 'claimed');
      if (!reconciled) {
        setBanner({ tone: 'warning', message: 'Chưa xác nhận được quyền chấm từ dữ liệu canonical. Hệ thống không tự gửi lại yêu cầu nhận bài.' });
        return;
      }
      window.location.assign(instructorGradeHref(item.essayId, item.reviewId, targetInstructor));
    } catch (caught: any) {
      if (!isCurrentScope(capturedEpoch, ownerId, targetInstructor) || deny(caught)) return;
      const refreshed = await loadAll(targetInstructor, undefined, ownerId);
      if (!isCurrentScope(capturedEpoch, ownerId, targetInstructor)) return;
      const reconciled = refreshed?.queue.find((row) => row.reviewId === item.reviewId && row.status === 'claimed');
      if (reconciled) {
        window.location.assign(instructorGradeHref(item.essayId, item.reviewId, targetInstructor));
        return;
      }
      const prefix = caught?.status === 403 ? 'Bài này không thuộc bạn.'
        : caught?.status === 409 ? 'Bài đã được người khác nhận chấm.' : messageOf(caught);
      setBanner({ tone: 'danger', message: prefix });
    } finally {
      if (activeLockTokenRef.current === lockToken) {
        activeLockTokenRef.current = 0;
        setPending(null);
        submittingRef.current = false;
      }
    }
  };

  const signOut = async () => {
    const client = window.getSupabase?.() as any;
    await rememberSignedOutSession(client); // U-07: /login must not boot this session
    try { await client?.auth?.signOut?.(); } catch { /* redirect still clears page state */ }
    clearPersistedAuthSession(); // a failed revoke leaves the session persisted
    window.location.replace('/');
  };

  const MainWrap = frameV2 ? 'div' : 'main';
  const scopeRejected = !instructorScope.ok || phase === 'denied' || (phase === 'error' && Boolean(asInstructor));

  if (inactive) return <MainWrap><InstructorInactiveState className="ins-state is-error" drafts={drafts} /></MainWrap>;
  if (phase === 'loading') return <MainWrap className="ins-state" role="status">Đang kiểm tra quyền và tải workspace…</MainWrap>;
  if (phase === 'denied') return <MainWrap className="ins-state" role="alert" data-instructor-scope-rejected="1"><strong>Bạn không có quyền truy cập trang giảng viên.</strong><a href="/home">Quay lại trang học</a></MainWrap>;
  if (phase === 'error') return <MainWrap className="ins-state is-error" role="alert" data-instructor-scope-rejected={scopeRejected ? '1' : undefined}><strong>Không mở được workspace giảng viên.</strong><span>{loadError}</span><button type="button" onClick={() => window.location.reload()}>Tải lại</button></MainWrap>;

  return (
    <>
      {frameV2 ? null : (
        <>
          <header className="ins-top">
            <a href="/home" className="ins-brand">Aver<span>.</span>Learning</a>
            <span className="ins-role">Giảng viên</span>
            {/* Beside the brand, not in the actions row: at 360px that row holds four items (PC-J580). */}
            <QuickSearchButton className="ins-top__search" />
            <div className="ins-top__actions">
              <a href="/home">← Về trang học</a>
              <button type="button" onClick={() => void refresh()} disabled={!!pending}>{pending === 'refresh' ? 'Đang tải…' : 'Làm mới'}</button>
              <button type="button" onClick={() => void signOut()}>Đăng xuất</button>
              <ThemeToggleButton />
            </div>
          </header>

          <nav className="ins-tabs" aria-label="Không gian giảng viên">
            {([['roster', 'Học viên'], ['classes', 'Lớp & Mã'], ['assign', 'Giao bài'], ['grade', 'Chấm bài']] as const).map(([key, label]) => (
              <button type="button" key={key} className={tab === key ? 'is-active' : ''} onClick={() => setTab(key)}>{label}</button>
            ))}
          </nav>
        </>
      )}

      <MainWrap className="ins-main" ref={mainRef as RefObject<HTMLDivElement & HTMLElement>}>
        {asInstructor && <aside className="ins-banner is-warning"><span>Đang xem như giảng viên <code>{asInstructor}</code>. Mỗi request được backend ghi audit.</span><a href="/admin/instructors">Thoát impersonation</a></aside>}
        {frameV2 && tab !== 'today' && (
          <div className="ins-toolbar">
            <button type="button" onClick={() => void refresh()} disabled={!!pending}>{pending === 'refresh' ? 'Đang tải…' : 'Làm mới'}</button>
          </div>
        )}
        {banner && <div className={`ins-banner is-${banner.tone}`} role={banner.tone === 'danger' ? 'alert' : 'status'}>{banner.message}</div>}
        {loadError && <div className="ins-banner is-danger" role="alert"><span>Không thể làm mới; đang giữ snapshot trước đó. {loadError}</span><button type="button" onClick={() => void refresh()}>Thử lại</button></div>}

        {tab === 'today' && <InstructorTodo key={asInstructor ?? ''} asInstructor={asInstructor} onUnauthorized={deny} />}

        {(tab === 'roster' || tab === 'students') && <section aria-labelledby="roster-title">
          <div className="ins-heading"><div><p>Danh sách phụ trách</p><h1 id="roster-title">Học viên của tôi</h1></div><strong>{data.students.length}</strong></div>
          <div className="ins-card ins-table-wrap"><table className="ins-table"><thead><tr><th>Học viên</th><th>Mã HV</th><th>Lớp</th><th>Tài khoản</th></tr></thead><tbody>
            {data.students.length ? data.students.map((student) => <tr key={student.id} className="is-clickable" onClick={() => void openStudent(student.id)}><td><button type="button" className="ins-row-link">{student.fullName}</button></td><td><code>{student.studentCode}</code></td><td>{cohortLabel(student.cohortId, student.cohortHidden, cohortNames)}</td><td><StatusPill tone={student.userId ? 'success' : 'neutral'}>{student.userId ? 'Đã kích hoạt' : 'Chưa kích hoạt'}</StatusPill></td></tr>)
              : <EmptyRow columns={4}>{frameV2 ? 'Chưa có học viên trong các lớp bạn phụ trách.' : 'Chưa có học viên. Tạo mã ghi danh ở tab “Lớp & Mã”.'}</EmptyRow>}
          </tbody></table></div>
        </section>}

        {tab === 'classes' && <section aria-labelledby="classes-title">
          <div className="ins-heading"><div><p>Quản lý roster</p><h1 id="classes-title">{frameV2 ? 'Lớp của tôi' : 'Lớp & Mã ghi danh'}</h1></div></div>
          <div className="ins-grid">
            <article className="ins-card"><h2>Lớp của tôi</h2><form className="ins-form-row" onSubmit={createCohort}><label><span>Tên lớp mới</span><input name="name" required placeholder="VD: Lớp IELTS tối T2-4" /></label><button type="submit" disabled={!!pending}>{pending === 'cohort' ? 'Đang tạo…' : 'Tạo lớp'}</button></form>
              <div className="ins-table-wrap"><table className="ins-table"><thead><tr><th>Lớp</th><th>Ngày tạo</th></tr></thead><tbody>{data.cohorts.length ? data.cohorts.map((cohort) => <tr key={cohort.id}><td>{cohort.name}</td><td>{formatDate(cohort.createdAt)}</td></tr>) : <EmptyRow columns={2}>Chưa có lớp.</EmptyRow>}</tbody></table></div>
            </article>
            {!frameV2 && (
              <article className="ins-card"><h2>Mã ghi danh học viên</h2><p className="ins-note">Mã cấp quyền học viên; backend luôn chặn cấp role giảng viên.</p><form className="ins-form-row" onSubmit={mintCodes}><label><span>Gắn vào lớp</span><select name="cohort_id"><option value="">Không gắn lớp</option>{data.cohorts.map((cohort) => <option key={cohort.id} value={cohort.id}>{cohort.name}</option>)}</select></label><label><span>Số mã</span><input name="count" type="number" min="1" max="50" defaultValue="1" /></label><button type="submit" disabled={!!pending}>{pending === 'codes' ? 'Đang tạo…' : 'Tạo mã'}</button></form>
                <div className="ins-table-wrap"><table className="ins-table"><thead><tr><th>Mã</th><th>Trạng thái</th><th>Lớp</th></tr></thead><tbody>{data.codes.length ? data.codes.map((code) => <tr key={code.id}><td><code className="ins-code">{code.code}</code></td><td><StatusPill tone={code.isUsed ? 'success' : 'neutral'}>{code.isUsed ? 'Đã dùng' : 'Chưa dùng'}</StatusPill></td><td>{cohortLabel(code.cohortId, code.cohortHidden, cohortNames)}</td></tr>) : <EmptyRow columns={3}>Chưa có mã.</EmptyRow>}</tbody></table></div>
              </article>
            )}
          </div>
        </section>}

        {tab === 'assign' && <section aria-labelledby="assign-title">
          <div className="ins-heading"><div><p>Writing workflow</p><h1 id="assign-title">Giao bài</h1></div></div>
          <div className="ins-grid">
            <article className="ins-card"><h2>Giao một đề bài</h2>{!data.prompts.length && <p className="ins-empty">Tạo đề bài nhanh trước khi giao.</p>}<form className="ins-form" onSubmit={createAssignment} noValidate><label><span>Đề bài</span><select name="prompt_id" required><option value="">Chọn đề bài</option>{data.prompts.map((prompt) => <option key={prompt.id} value={prompt.id}>{prompt.title}</option>)}</select></label><label><span>Tên bài (học viên sẽ thấy)</span><input name="name" maxLength={200} placeholder="VD: Buổi 5 — Task 2" /></label><fieldset><legend>Giao cho</legend><label className="ins-radio"><input type="radio" name="target" value="cohort" checked={assignmentTarget === 'cohort'} onChange={() => setAssignmentTarget('cohort')} /> Cả lớp</label><label className="ins-radio"><input type="radio" name="target" value="student" checked={assignmentTarget === 'student'} onChange={() => setAssignmentTarget('student')} /> Học viên lẻ</label></fieldset>{assignmentTarget === 'cohort' ? <label><span>Lớp</span><select name="cohort_id"><option value="">Chọn lớp</option>{data.cohorts.map((cohort) => <option key={cohort.id} value={cohort.id}>{cohort.name}</option>)}</select></label> : <label><span>Học viên lẻ</span><select name="student_id"><option value="">Chọn học viên</option>{data.students.map((student) => <option key={student.id} value={student.id}>{student.fullName} ({student.studentCode})</option>)}</select></label>}<label><span>Hạn nộp (giờ Việt Nam)</span><input name="deadline" type="datetime-local" /></label><label><span>Độ sâu phản hồi</span><select name="analysis_level" defaultValue="3">{[1,2,3,4,5].map((level) => <option key={level} value={level}>L{level}</option>)}</select></label><label><span>AI chấm nháp trước khi bạn chấm</span><select name="grading_tier" defaultValue="standard"><option value="standard">Standard — 1 lượt AI</option><option value="deep">Deep — 3 lượt AI</option></select></label><p className="ins-note">Bài giao từ trang này luôn vào mục Chấm bài để bạn chấm và trả. Học viên thấy trạng thái “Giảng viên đang review bài” và chỉ thấy band khi bạn trả bài.</p><button type="submit" disabled={!!pending}>{pending === 'assignment' ? 'Đang giao…' : 'Giao bài'}</button></form></article>
            <article className="ins-card"><h2>Tạo đề bài nhanh</h2><form className="ins-form" onSubmit={createPrompt}><label><span>Tiêu đề</span><input name="title" required placeholder="VD: Task 2 — Technology" /></label><label><span>Dạng</span><select name="task_type" defaultValue="task2"><option value="task2">Task 2</option><option value="task1_academic">Task 1 (Academic)</option><option value="task1_general">Task 1 (General)</option></select></label><label><span>Đề bài</span><textarea name="prompt_text" rows={7} required /></label><button type="submit" disabled={!!pending}>{pending === 'prompt' ? 'Đang tạo…' : 'Tạo đề bài'}</button></form></article>
          </div>
          <article className="ins-card"><h2>Ma trận nộp bài</h2><div className="ins-table-wrap"><table className="ins-table"><thead>{matrix.columns.length ? <tr><th>Học viên</th>{matrix.columns.map((column: any) => <th key={column.id}>{column.title}</th>)}</tr> : null}</thead><tbody>{matrix.columns.length ? matrix.rows.map((row: any) => <tr key={row.student.id}><td>{row.student.fullName}</td>{row.cells.map((cell: any, index: number) => { const status = assignmentTone(cell); const deadline = matrixDeadlineLabel(cell); return <td key={matrix.columns[index].id}><StatusPill tone={status.tone}>{status.label}</StatusPill>{deadline && <small className="ins-cell-deadline">{deadline}</small>}</td>; })}</tr>) : <EmptyRow columns={1}>Chưa giao bài nào.</EmptyRow>}</tbody></table></div><p className="ins-note">Trạng thái lấy từ assignment canonical; “Trễ” chỉ áp dụng khi chưa nộp và deadline đã qua.</p></article>
        </section>}

        {(tab === 'grade' || tab === 'grading') && <section aria-labelledby="grade-title">
          <div className="ins-heading"><div><p>Owner-scoped queue</p><h1 id="grade-title">Hàng chờ chấm</h1></div><strong>{data.queue.length}</strong></div>
          <div className="ins-card ins-table-wrap"><table className="ins-table"><thead><tr><th>Học viên</th><th>Dạng</th><th>Trạng thái</th><th>Thao tác</th></tr></thead><tbody>{data.queue.length ? data.queue.map((item) => <tr key={item.reviewId}><td>{item.studentEmail || item.essayId}<small className="ins-cell-meta">{queueRowIdentity(item)}</small></td><td>{item.taskType || '—'}</td><td><StatusPill tone={item.status === 'claimed' ? 'warning' : 'neutral'}>{item.status}</StatusPill></td><td><button type="button" onClick={() => void claimAndGrade(item)} disabled={!!pending}>{pending === `review:${item.reviewId}` ? 'Đang xác nhận…' : item.status === 'claimed' ? 'Chấm tiếp' : 'Nhận chấm'}</button></td></tr>) : <EmptyRow columns={4}>Không có bài chờ chấm.</EmptyRow>}</tbody></table></div>
        </section>}
      </MainWrap>

      <Dialog open={confirmMessage !== null} title={ASSIGNMENT_COPY.confirmTitle} description={confirmMessage} onClose={() => answerConfirm(false)} actions={<><button className="av-button av-button-secondary" type="button" onClick={() => answerConfirm(false)}>{ASSIGNMENT_COPY.confirmCancel}</button><button className="av-button av-button-primary" type="button" onClick={() => answerConfirm(true)}>{ASSIGNMENT_COPY.confirmAccept}</button></>} />

      {drawerStudentId && <><button type="button" className="ins-drawer-backdrop" aria-label="Đóng hồ sơ học viên" onClick={closeDrawer} /><aside className="ins-drawer" aria-label="Hồ sơ học viên" aria-live="polite"><button type="button" className="ins-drawer__close" onClick={closeDrawer} aria-label="Đóng">×</button>{drawerError && <div className="ins-banner is-danger" role="alert">{drawerError}</div>}{!drawerError && !drawerSummary && <p className="ins-empty">Đang tải hồ sơ…</p>}{drawerSummary && <><p className="ins-kicker">Hồ sơ học viên</p><h2>{drawerSummary.student.fullName}</h2><p className="ins-note">{drawerSummary.student.studentCode}{drawerSummary.student.targetBand ? ` · Mục tiêu ${drawerSummary.student.targetBand}` : ''}</p><dl className="ins-stats"><div><dt>Tổng bài</dt><dd>{drawerSummary.stats.totalEssays}</dd></div><div><dt>Đã chấm</dt><dd>{drawerSummary.stats.gradedCount}</dd></div><div><dt>Gắn cờ</dt><dd>{drawerSummary.stats.flaggedCount}</dd></div><div><dt>Band TB 5 bài</dt><dd>{drawerSummary.stats.averageBandLast5 ?? '—'}</dd></div></dl><h3>Bài gần đây</h3><div className="ins-table-wrap"><table className="ins-table"><thead><tr><th>Dạng</th><th>Trạng thái</th></tr></thead><tbody>{drawerSummary.recentEssays.length ? drawerSummary.recentEssays.map((essay: any) => <tr key={essay.id}><td>{essay.taskType}</td><td>{essay.status}</td></tr>) : <EmptyRow columns={2}>Chưa có bài.</EmptyRow>}</tbody></table></div></>}</aside></>}
    </>
  );
}
