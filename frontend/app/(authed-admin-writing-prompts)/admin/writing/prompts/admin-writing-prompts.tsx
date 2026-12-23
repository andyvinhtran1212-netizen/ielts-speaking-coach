'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

import { useAdminProfile } from '@/components/admin-access-gate';
import {
  AdminV2Dialog, AdminV2Field, AdminV2Header, AdminV2Page, AdminV2StatusBanner,
  Button, Notice, adminV2MessageOf,
} from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';
import { assignmentHref } from '@/lib/admin-writing-assignments-model.mjs';
import {
  normalizePromptDeactivate,
  normalizePromptReanalysis,
  normalizePromptUpload,
  normalizePromptWrite,
  normalizeWritingPromptList,
  promptAnalysisState,
  promptMatches,
  promptsPageHref,
  promptsQuery,
} from '@/lib/admin-writing-prompts-model.mjs';

import { WRITING_COURSES, promptCourses, promptContentTags, tagsWithCourses, promptCourseFilter, promptTagsEqual } from '@/lib/writing-prompt-courses.mjs';
import { embedSkillHref } from '@/lib/admin-content-skill-model.mjs';

import type { AnalysisDraft, Difficulty, PromptAction, PromptDraft, TaskType, WritingPrompt } from './admin-writing-prompts-types';
import styles from './admin-writing-prompts.module.css';

const TASK_LABELS: Record<TaskType, string> = { task1_academic: 'Task 1 Academic', task1_general: 'Task 1 General', task2: 'Task 2' };
const DIFFICULTY_LABELS: Record<Difficulty, string> = { beginner: 'Cơ bản', intermediate: 'Trung cấp', advanced: 'Nâng cao' };
const EMPTY_DRAFT: PromptDraft = { title: '', taskType: 'task2', promptText: '', difficulty: '', tags: '', courses: [], imageUrl: '', imagePublicId: '' };
const EMPTY_ANALYSIS: AnalysisDraft = { chartType: 'mixed', overview: '', keyFeatures: '', notableData: '', axesOrCategories: '', gradingNote: '' };
const PROMPT_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const PROMPT_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

type Filters = { taskType: string; difficulty: string; lifecycle: 'active' | 'archived'; visibility: 'all' | 'student' | 'exam'; course: string; q: string };
type Snapshot = { key: string; active: WritingPrompt[]; archived: WritingPrompt[]; malformed: number; capped: boolean; readAt: string };
type PendingCreate = { id: string; expected: { title: string; promptText: string; taskType: TaskType; difficulty: Difficulty | null; imagePublicId: string | null; tags: string[] } };

function filtersFrom(params: ReturnType<typeof useSearchParams>): Filters {
  const task = params?.get('task_type') || '';
  const difficulty = params?.get('difficulty') || '';
  const status = params?.get('status');
  const visibility = params?.get('visibility');
  return {
    taskType: ['task1_academic', 'task1_general', 'task2'].includes(task) ? task : '',
    difficulty: ['beginner', 'intermediate', 'advanced'].includes(difficulty) ? difficulty : '',
    lifecycle: status === 'archived' ? 'archived' : 'active',
    visibility: visibility === 'student' || visibility === 'exam' ? visibility : 'all',
    course: promptCourseFilter(params?.get('course')),
    q: params?.get('q')?.trim() || '',
  };
}

function draftOf(prompt: WritingPrompt | null): PromptDraft {
  return prompt ? {
    title: prompt.title, taskType: prompt.taskType, promptText: prompt.promptText,
    difficulty: prompt.difficulty || '', tags: promptContentTags(prompt.tags).join(', '), courses: promptCourses(prompt.tags),
    imageUrl: prompt.imageUrl || '', imagePublicId: prompt.imagePublicId || '',
  } : { ...EMPTY_DRAFT, courses: [] };
}

function analysisDraftOf(prompt: WritingPrompt): AnalysisDraft {
  const analysis = prompt.analysis;
  if (!analysis) return { ...EMPTY_ANALYSIS };
  return {
    chartType: analysis.chartType,
    overview: analysis.overview,
    keyFeatures: analysis.keyFeatures.join('\n'),
    notableData: analysis.notableData.map((row) => [row.label, row.value, row.unit || ''].join(' | ')).join('\n'),
    axesOrCategories: analysis.axesOrCategories || '',
    gradingNote: analysis.gradingNote || '',
  };
}

function formatTime(value: string | null) {
  if (!value) return 'Chưa có';
  return new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', dateStyle: 'short', timeStyle: 'short' }).format(new Date(value));
}

function httpStatusOf(caught: unknown) {
  return typeof caught === 'object' && caught !== null && 'status' in caught && typeof caught.status === 'number'
    ? caught.status
    : null;
}

function actionCopy(action: PromptAction | null) {
  if (!action) return { title: '', description: '', button: '', danger: false };
  if (action.kind === 'archive') return { title: 'Lưu trữ prompt này?', description: 'Prompt ngừng xuất hiện trong thư viện giao bài. Bài đã giao vẫn giữ đủ đề và hình; khôi phục là dùng lại được ngay.', button: 'Lưu trữ prompt', danger: true };
  if (action.kind === 'restore') return { title: 'Khôi phục prompt này?', description: 'Prompt trở lại thư viện hoạt động, giữ nguyên hình và answer key. Đề lưu trữ trước khi có bản sửa này có thể đã mất hình; nếu không thấy hình trong trình sửa, hãy gắn lại.', button: 'Khôi phục', danger: false };
  if (action.kind === 'reanalyze') return { title: 'Phân tích lại hình?', description: 'Đáp án hiện tại sẽ chuyển về chưa duyệt cho đến khi phân tích mới hoàn tất và được admin xác nhận.', button: 'Phân tích lại', danger: false };
  return action.prompt.examOnly
    ? { title: 'Trả đề về thư viện học viên?', description: 'Học viên có thể luyện đề này. Hệ thống sẽ từ chối nếu đề còn được một kỳ thi chưa lưu trữ sử dụng.', button: 'Trả về thư viện', danger: false }
    : { title: 'Dành riêng cho kỳ thi?', description: 'Đề sẽ biến mất khỏi ngân hàng tự luyện của học viên nhưng vẫn hoạt động trong Mock Exam.', button: 'Chuyển sang đề thi', danger: false };
}

function analysisToneClass(key: string) {
  if (key === 'ready' || key === 'approved') return styles.analysisReady;
  if (key === 'error' || key === 'failed') return styles.analysisError;
  if (key === 'pending') return styles.analysisPending;
  return undefined;
}

export function AdminWritingPrompts({ embedded = false, secondaryCreate = false }: { embedded?: boolean; secondaryCreate?: boolean } = {}) {
  const profile = useAdminProfile();
  const router = useRouter();
  const params = useSearchParams();
  const filters = useMemo(() => filtersFrom(params), [params]);
  const [searchDraft, setSearchDraft] = useState(filters.q);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [editor, setEditor] = useState<WritingPrompt | 'new' | null>(null);
  const [draft, setDraft] = useState<PromptDraft>(EMPTY_DRAFT);
  const [imageFile, setImageFile] = useState<File | null>(null);
  const [imageDragActive, setImageDragActive] = useState(false);
  const [removeImage, setRemoveImage] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [analysisEditor, setAnalysisEditor] = useState<WritingPrompt | null>(null);
  const [analysisDraft, setAnalysisDraft] = useState<AnalysisDraft>(EMPTY_ANALYSIS);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<PromptAction | null>(null);
  const [busy, setBusy] = useState(false);
  const sequence = useRef(0);
  const mutationLock = useRef(false);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const pendingCreate = useRef<PendingCreate | null>(null);
  const profileRef = useRef(profile.id); profileRef.current = profile.id;
  const filterKey = `${profile.id}|${filters.taskType}|${filters.difficulty}`;
  const current = snapshot?.key === filterKey ? snapshot : null;
  const sourceRows = filters.lifecycle === 'active' ? current?.active || [] : current?.archived || [];
  const visibleRows = useMemo(() => sourceRows.filter((row) => promptMatches(row, filters)), [sourceRows, filters]);
  const pendingVisible = visibleRows.some((row) => row.analysisStatus === 'pending');
  const localImagePreview = useMemo(() => imageFile ? URL.createObjectURL(imageFile) : null, [imageFile]);

  useEffect(() => () => { if (localImagePreview) URL.revokeObjectURL(localImagePreview); }, [localImagePreview]);

  const navigate = useCallback((next: Partial<Filters>) => {
    const target = promptsPageHref({ ...filters, ...next });
    router.replace(embedded ? embedSkillHref('writing', target) : target, { scroll: false });
  }, [embedded, filters, router]);

  const readAll = useCallback(async () => {
    const base = { taskType: filters.taskType, difficulty: filters.difficulty };
    const [activeRaw, archivedRaw] = await Promise.all([
      window.api.get<unknown>(`/admin/writing/prompts?${promptsQuery({ ...base, lifecycle: 'active' })}`),
      window.api.get<unknown>(`/admin/writing/prompts?${promptsQuery({ ...base, lifecycle: 'archived' })}`),
    ]);
    const active = normalizeWritingPromptList(activeRaw) as { rows: WritingPrompt[]; malformedCount: number } | null;
    const archived = normalizeWritingPromptList(archivedRaw) as { rows: WritingPrompt[]; malformedCount: number } | null;
    if (!active || !archived) throw new Error('Danh sách prompt không đúng định dạng.');
    return {
      active: active.rows, archived: archived.rows,
      malformed: active.malformedCount + archived.malformedCount,
      capped: active.rows.length === 500 || archived.rows.length === 500,
    };
  }, [filters.taskType, filters.difficulty]);

  const readPrompt = useCallback(async (id: string) => {
    const row = normalizePromptWrite(
      await window.api.get<unknown>(`/admin/writing/prompts/${encodeURIComponent(id)}`),
      id,
    ) as WritingPrompt | null;
    if (!row) throw new Error('Prompt đọc lại không đúng định dạng hoặc identity.');
    return row;
  }, []);

  const load = useCallback(async (preserve = true) => {
    const account = profile.id; const key = filterKey; const requestId = ++sequence.current;
    setLoading(true);
    try {
      const data = await readAll();
      if (requestId !== sequence.current || profileRef.current !== account) return null;
      setSnapshot({ key, ...data, readAt: new Date().toISOString() }); setListError(null);
      return data;
    } catch (caught) {
      if (requestId === sequence.current && profileRef.current === account) {
        setListError(`${preserve && current ? 'Không thể làm mới — đang giữ dữ liệu lần tải trước. ' : ''}${adminV2MessageOf(caught)}`);
      }
      return null;
    } finally {
      if (requestId === sequence.current && profileRef.current === account) setLoading(false);
    }
  }, [profile.id, filterKey, readAll, current]);

  useEffect(() => {
    setSearchDraft(filters.q); setBanner(null); void load(false);
    return () => { sequence.current += 1; };
  }, [profile.id, filters.taskType, filters.difficulty]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!pendingVisible) return;
    let cancelled = false; let timer = 0;
    const schedule = () => { timer = window.setTimeout(cycle, 4000); };
    const cycle = async () => {
      if (cancelled) return;
      if (document.hidden || mutationLock.current) { schedule(); return; }
      await load(true); if (!cancelled) schedule();
    };
    const visibility = () => { if (!document.hidden) { window.clearTimeout(timer); schedule(); } };
    schedule(); document.addEventListener('visibilitychange', visibility);
    return () => { cancelled = true; window.clearTimeout(timer); document.removeEventListener('visibilitychange', visibility); };
  }, [pendingVisible, load]);

  const setCanonical = (data: Awaited<ReturnType<typeof readAll>>) => {
    setSnapshot({ key: filterKey, ...data, readAt: new Date().toISOString() }); setListError(null);
  };

  const openEditor = (prompt: WritingPrompt | null) => {
    pendingCreate.current = null;
    setEditor(prompt || 'new');
    setDraft(prompt ? draftOf(prompt) : { ...EMPTY_DRAFT, courses: WRITING_COURSES.includes(filters.course) ? [filters.course] : [] });
    setImageFile(null); setImageDragActive(false); setRemoveImage(false); setFormError(null);
  };

  const selectImage = (file: File | null) => {
    if (!file) return;
    if (!PROMPT_IMAGE_TYPES.has(file.type)) { setFormError('Ảnh phải ở định dạng PNG, JPG hoặc WebP.'); return; }
    if (file.size > PROMPT_IMAGE_MAX_BYTES) { setFormError('Ảnh vượt quá giới hạn 5 MB.'); return; }
    setImageFile(file); setRemoveImage(false); setFormError(null);
  };

  const dropImage = (event: DragEvent<HTMLLabelElement>) => {
    event.preventDefault(); setImageDragActive(false);
    selectImage(event.dataTransfer.files?.[0] || null);
  };

  const savePrompt = async () => {
    if (mutationLock.current) return;
    const title = draft.title.trim(); const promptText = draft.promptText.trim();
    if (title.length < 2) { setFormError('Tiêu đề phải có ít nhất 2 ký tự.'); return; }
    if (promptText.length < 10) { setFormError('Đề bài phải có ít nhất 10 ký tự.'); return; }
    const tags = tagsWithCourses(draft.tags.split(','), draft.courses);
    if (tags.length > 20) { setFormError('Tối đa 20 thẻ, gồm thẻ nội dung và khóa học.'); return; }
    const account = profile.id; const editing = editor !== 'new' && editor;
    mutationLock.current = true; setBusy(true); setFormError(null);
    let uploaded: { url: string; publicId: string } | null = null; let writeStarted = false; let acknowledged = false;
    try {
      if (!editing && pendingCreate.current) {
        const pending = pendingCreate.current;
        const saved = await readPrompt(pending.id);
        if (!saved.isActive || saved.title !== pending.expected.title || saved.promptText !== pending.expected.promptText || saved.taskType !== pending.expected.taskType || saved.difficulty !== pending.expected.difficulty || saved.imagePublicId !== pending.expected.imagePublicId || !promptTagsEqual(saved.tags, pending.expected.tags)) throw new Error('Đọc lại không khớp prompt đã tạo trước đó.');
        const canonical = await readAll();
        if (profileRef.current !== account) return;
        pendingCreate.current = null; setCanonical(canonical); setEditor(null); setImageFile(null);
        setBanner({ kind: 'success', text: 'Đã đối chiếu prompt đã tạo trước đó từ máy chủ.' });
        return;
      }
      if (draft.taskType === 'task1_academic' && imageFile) {
        const fd = new FormData(); fd.append('file', imageFile);
        uploaded = normalizePromptUpload(await window.api.upload<unknown>('/admin/writing/prompts/upload-image', fd));
        if (!uploaded) throw new Error('Máy chủ không xác nhận đúng ảnh vừa tải.');
      }
      const imageUrl = draft.taskType === 'task1_academic' && !removeImage ? uploaded?.url || draft.imageUrl || draft.imagePublicId || null : null;
      const imagePublicId = draft.taskType === 'task1_academic' && !removeImage ? uploaded?.publicId || draft.imagePublicId || null : null;
      const body = { title, task_type: draft.taskType, prompt_text: promptText, difficulty: draft.difficulty || null, tags, prompt_image_url: imageUrl, prompt_image_public_id: imagePublicId };
      writeStarted = true;
      const raw = editing
        ? await window.api.patch<unknown>(`/admin/writing/prompts/${encodeURIComponent(editing.id)}`, body)
        : await window.api.post<unknown>('/admin/writing/prompts', body);
      const ack = normalizePromptWrite(raw, editing ? editing.id : '') as WritingPrompt | null;
      if (!ack) throw new Error('Máy chủ không xác nhận đúng prompt vừa lưu.');
      acknowledged = true;
      if (!editing) {
        pendingCreate.current = {
          id: ack.id,
          expected: { title, promptText, taskType: draft.taskType, difficulty: draft.difficulty || null, imagePublicId, tags },
        };
      }
      const saved = await readPrompt(ack.id);
      if (!saved.isActive || saved.title !== title || saved.promptText !== promptText || saved.taskType !== draft.taskType || saved.difficulty !== (draft.difficulty || null) || saved.imagePublicId !== imagePublicId || !promptTagsEqual(saved.tags, tags)) throw new Error('Đọc lại không khớp prompt vừa lưu.');
      const canonical = await readAll();
      if (profileRef.current !== account) return;
      pendingCreate.current = null; setCanonical(canonical); setEditor(null); setImageFile(null);
      setBanner({ kind: 'success', text: `${editing ? 'Đã cập nhật' : 'Đã tạo'} prompt và đối chiếu lại từ máy chủ.` });
    } catch (caught) {
      const status = httpStatusOf(caught);
      // A network failure after the write starts is ambiguous; do not discard the uploaded image.
      if (uploaded && !acknowledged && (!writeStarted || (status !== null && status >= 400 && status < 500))) {
        try { await window.api.post('/admin/writing/prompts/discard-image', { public_id: uploaded.publicId }); } catch { /* server logs cleanup failure */ }
      }
      if (profileRef.current === account) setFormError(adminV2MessageOf(caught));
    } finally { mutationLock.current = false; setBusy(false); }
  };

  const runAction = async () => {
    if (!confirming || mutationLock.current) return;
    const action = confirming; const account = profile.id;
    mutationLock.current = true; setBusy(true); setBanner(null);
    try {
      if (action.kind === 'archive') {
        const ack = normalizePromptDeactivate(await window.api.delete<unknown>(`/admin/writing/prompts/${encodeURIComponent(action.prompt.id)}`), action.prompt.id);
        if (!ack) throw new Error('Máy chủ không xác nhận lưu trữ prompt.');
      } else if (action.kind === 'reanalyze') {
        const ack = normalizePromptReanalysis(await window.api.post<unknown>(`/admin/writing/prompts/${encodeURIComponent(action.prompt.id)}/reanalyze`, {}), action.prompt.id);
        if (!ack) throw new Error('Máy chủ không xác nhận yêu cầu phân tích.');
      } else {
        const body = action.kind === 'restore' ? { is_active: true } : { exam_only: !action.prompt.examOnly };
        const ack = normalizePromptWrite(await window.api.patch<unknown>(`/admin/writing/prompts/${encodeURIComponent(action.prompt.id)}`, body), action.prompt.id);
        if (!ack) throw new Error('Máy chủ không xác nhận thay đổi prompt.');
      }
      const canonical = await readAll();
      const active = canonical.active.find((row) => row.id === action.prompt.id);
      const archived = canonical.archived.find((row) => row.id === action.prompt.id);
      if (action.kind === 'archive' && (active || !archived)) throw new Error('Đọc lại chưa phản ánh trạng thái lưu trữ.');
      if (action.kind === 'restore' && (!active || archived)) throw new Error('Đọc lại chưa phản ánh trạng thái khôi phục.');
      if (action.kind === 'visibility' && (!active || active.examOnly === action.prompt.examOnly)) throw new Error('Đọc lại chưa phản ánh phạm vi sử dụng.');
      if (action.kind === 'reanalyze' && (!active || active.analysisStatus !== 'pending')) throw new Error('Đọc lại chưa phản ánh trạng thái phân tích.');
      if (profileRef.current !== account) return;
      setCanonical(canonical); setConfirming(null);
      setBanner({ kind: 'success', text: 'Đã áp dụng thay đổi và đối chiếu lại từ máy chủ.' });
    } catch (caught) { if (profileRef.current === account) setBanner({ kind: 'error', text: adminV2MessageOf(caught) }); }
    finally { mutationLock.current = false; setBusy(false); }
  };

  const openAnalysis = (prompt: WritingPrompt) => { setAnalysisEditor(prompt); setAnalysisDraft(analysisDraftOf(prompt)); setAnalysisError(null); };
  const saveAnalysis = async () => {
    if (!analysisEditor || mutationLock.current) return;
    const overview = analysisDraft.overview.trim();
    if (!overview) { setAnalysisError('Tổng quan không được để trống.'); return; }
    const notableData = analysisDraft.notableData.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
      const [label = '', value = '', unit = ''] = line.split('|').map((part) => part.trim()); return { label, value, unit: unit || null };
    });
    if (notableData.some((row) => !row.label || !row.value)) { setAnalysisError('Mỗi số liệu cần đúng dạng “Nhãn | Giá trị | Đơn vị”.'); return; }
    const account = profile.id; mutationLock.current = true; setBusy(true); setAnalysisError(null);
    try {
      const body = {
        analysis: {
          chart_type: analysisDraft.chartType, overview,
          key_features: analysisDraft.keyFeatures.split('\n').map((line) => line.trim()).filter(Boolean),
          notable_data: notableData,
          axes_or_categories: analysisDraft.axesOrCategories.trim() || null,
          grading_note: analysisDraft.gradingNote.trim() || null,
        },
        reviewed: true, expected_image_public_id: analysisEditor.imagePublicId,
      };
      const ack = normalizePromptWrite(await window.api.patch<unknown>(`/admin/writing/prompts/${encodeURIComponent(analysisEditor.id)}/analysis`, body), analysisEditor.id) as WritingPrompt | null;
      if (!ack || !ack.analysisReviewed) throw new Error('Máy chủ không xác nhận đáp án đã duyệt.');
      const saved = await readPrompt(analysisEditor.id);
      if (!saved.analysisReviewed || saved.imagePublicId !== analysisEditor.imagePublicId || saved.analysis?.overview !== overview) throw new Error('Đọc lại không khớp đáp án vừa duyệt.');
      const canonical = await readAll();
      if (profileRef.current !== account) return;
      setCanonical(canonical); setAnalysisEditor(null); setBanner({ kind: 'success', text: 'Đã duyệt answer key và đối chiếu lại từ máy chủ.' });
    } catch (caught) { if (profileRef.current === account) setAnalysisError(adminV2MessageOf(caught)); }
    finally { mutationLock.current = false; setBusy(false); }
  };

  const counts = current ? {
    active: current.active.length, archived: current.archived.length,
    exam: current.active.filter((row) => row.examOnly).length,
    review: current.active.filter((row) => row.taskType === 'task1_academic' && row.imagePublicId && row.analysisStatus !== 'pending' && !row.analysisReviewed).length,
  } : { active: 0, archived: 0, exam: 0, review: 0 };
  const copy = actionCopy(confirming);

  return (
    <AdminV2Page as={embedded ? 'div' : 'main'} className={cx(styles.shell, !embedded && styles.standalone)}>
      {!embedded ? (
        <AdminV2Header
          eyebrow="Writing · Quản lý nội dung"
          title="Kho đề Writing"
          subtitle="Phân bổ đề cho Course 1–5, tái sử dụng cho các lớp sau và duyệt dữ kiện hình trước khi chấm bài."
          actions={(
            <div className={styles.headerActions}>
              <Button variant="secondary" size="sm" href="/admin/writing">← Không gian Writing</Button>
              <Button variant="primary" size="sm" onClick={() => openEditor(null)}>Tạo đề</Button>
            </div>
          )}
        />
      ) : (
        <div className={styles.headerActions}>
          <Button variant={secondaryCreate ? 'secondary' : 'primary'} size="sm" onClick={() => openEditor(null)}>Tạo đề lẻ</Button>
        </div>
      )}

      <section className={styles.overview} aria-label="Tổng quan kho đề theo bộ lọc máy chủ">
        <div className={styles.overviewCard}><span>Đang hoạt động</span><strong>{counts.active}</strong><small>Trong bộ lọc máy chủ</small></div>
        <div className={styles.overviewCard}><span>Đã lưu trữ</span><strong>{counts.archived}</strong><small>Có thể khôi phục</small></div>
        <div className={styles.overviewCard}><span>Chỉ dùng cho thi</span><strong>{counts.exam}</strong><small>Không hiện khi tự luyện</small></div>
        <div className={styles.overviewCard}><span>Cần duyệt đáp án</span><strong>{counts.review}</strong><small>Sẵn sàng hoặc lỗi</small></div>
      </section>

      <section className={styles.panel} aria-labelledby="awp-course-title">
        <div>
          <h2 id="awp-course-title">Kho đề theo khóa học</h2>
          <p>Một đề có thể dùng cho nhiều khóa. Lọc kho đề rồi chọn đề để giao cho lớp mới.</p>
        </div>
        <div className={styles.courseTabs} role="group" aria-label="Lọc theo khóa học">
          {['', ...WRITING_COURSES, 'unassigned'].map((course) => (
            <button className={styles.courseTab} key={course} type="button" aria-pressed={filters.course === course} onClick={() => navigate({ course })}>
              <strong>{course === '' ? 'Tất cả' : course === 'unassigned' ? 'Chưa phân bổ' : `Course ${course}`}</strong>
              <span>{current ? sourceRows.filter((row) => promptMatches(row, { ...filters, course, q: '' })).length : '—'} đề</span>
            </button>
          ))}
        </div>
        <small>Số lượng theo vòng đời, task, độ khó và phạm vi đang chọn. Đề chỉ kỳ thi vẫn giữ phạm vi sử dụng.</small>
      </section>

      <AdminV2StatusBanner banner={banner} className={styles.notice} />
      {listError && (
        <Notice
          kind="error"
          className={styles.notice}
          title={current ? 'Dữ liệu đang xem có thể đã cũ' : 'Không tải được kho đề'}
          action={<Button variant="secondary" size="sm" loading={loading} loadingLabel="Đang thử lại…" onClick={() => void load(true)}>Thử lại</Button>}
        >
          {listError}
        </Notice>
      )}
      {current?.malformed ? (
        <Notice kind="warning" className={styles.notice} title={`${current.malformed} bản ghi không hợp lệ đã bị loại`}>
          Không dùng dữ liệu sai định dạng để đưa ra quyết định vận hành.
        </Notice>
      ) : null}
      {current?.capped ? (
        <Notice kind="warning" className={styles.notice} title="Đã chạm giới hạn 500 bản ghi">
          Tìm kiếm trên trình duyệt chỉ áp dụng trên tập đang tải; hãy thu hẹp Task hoặc độ khó.
        </Notice>
      ) : null}

      <section className={styles.panel} aria-label="Bộ lọc kho đề">
        <div className={styles.lifecycleTabs} role="group" aria-label="Trạng thái đề">
          <button className={cx(styles.lifecycleTab, filters.lifecycle === 'active' && styles.lifecycleTabActive)} type="button" onClick={() => navigate({ lifecycle: 'active' })}>
            Đang hoạt động <span>{counts.active}</span>
          </button>
          <button className={cx(styles.lifecycleTab, filters.lifecycle === 'archived' && styles.lifecycleTabActive)} type="button" onClick={() => navigate({ lifecycle: 'archived' })}>
            Đã lưu trữ <span>{counts.archived}</span>
          </button>
        </div>
        <div className={styles.filters}>
          <label className={styles.filterField}>
            <span>Task</span>
            <select value={filters.taskType} onChange={(event) => navigate({ taskType: event.target.value })}>
              <option value="">Tất cả task</option><option value="task1_academic">Task 1 Academic</option><option value="task1_general">Task 1 General</option><option value="task2">Task 2</option>
            </select>
          </label>
          <label className={styles.filterField}>
            <span>Độ khó</span>
            <select value={filters.difficulty} onChange={(event) => navigate({ difficulty: event.target.value })}>
              <option value="">Tất cả mức</option><option value="beginner">Cơ bản</option><option value="intermediate">Trung cấp</option><option value="advanced">Nâng cao</option>
            </select>
          </label>
          <label className={styles.filterField}>
            <span>Phạm vi</span>
            <select value={filters.visibility} onChange={(event) => navigate({ visibility: event.target.value as Filters['visibility'] })}>
              <option value="all">Tất cả</option><option value="student">Thư viện học viên</option><option value="exam">Chỉ kỳ thi</option>
            </select>
          </label>
          <form className={styles.searchForm} onSubmit={(event) => { event.preventDefault(); navigate({ q: searchDraft }); }}>
            <label htmlFor="awp-search">Tìm trong tập đang tải</label>
            <div className={styles.searchRow}>
              <input id="awp-search" value={searchDraft} onChange={(event) => setSearchDraft(event.target.value)} placeholder="Tiêu đề, nội dung hoặc thẻ…" />
              <Button variant="secondary" size="md" type="submit">Tìm</Button>
            </div>
          </form>
        </div>
      </section>

      <section className={styles.panel} aria-labelledby="awp-library-title">
        <div className={styles.sectionHead}>
          <div>
            <p className={styles.eyebrow}>{filters.lifecycle === 'active' ? 'Thư viện đang hoạt động' : 'Kho lưu trữ'}</p>
            <h2 id="awp-library-title">{visibleRows.length} đề phù hợp</h2>
            <p>{current ? `Đối chiếu lúc ${formatTime(current.readAt)}` : 'Đang chờ dữ liệu chuẩn'}</p>
          </div>
          <Button variant="secondary" size="sm" loading={loading} loadingLabel="Đang làm mới…" onClick={() => void load(true)}>Làm mới</Button>
        </div>
        {!current && loading ? <div className={styles.empty} role="status"><h3>Đang tải kho đề…</h3></div> : null}
        {current && !visibleRows.length ? <div className={styles.empty}><h3>Không có đề phù hợp</h3><p>Đổi bộ lọc hoặc tạo đề mới cho thư viện này.</p></div> : null}
        <div className={styles.grid}>
          {visibleRows.map((prompt) => {
            const analysis = promptAnalysisState(prompt);
            return (
              <article className={styles.card} key={prompt.id}>
                <div className={styles.cardVisual}>
                  {prompt.imageUrl ? (
                    <img src={prompt.imageUrl} alt={`Hình minh hoạ cho ${prompt.title}`} loading="lazy" />
                  ) : prompt.imageLookupFailed ? (
                    <p className={styles.imageFailed} role="status">Không tải được hình đề. Ảnh vẫn được lưu; tải lại trang để thử lại.</p>
                  ) : (
                    <span className={styles.cardVisualCode} aria-hidden="true">{prompt.taskType === 'task1_academic' ? 'T1A' : prompt.taskType === 'task1_general' ? 'T1G' : 'T2'}</span>
                  )}
                  <span className={cx(styles.analysisBadge, analysisToneClass(analysis.key))}>{analysis.label}</span>
                </div>
                <div className={styles.cardBody}>
                  <div className={styles.cardMeta}>
                    <span className={styles.metaPill}>{TASK_LABELS[prompt.taskType]}</span>
                    {prompt.difficulty && <span className={styles.metaPill}>{DIFFICULTY_LABELS[prompt.difficulty]}</span>}
                    <span className={cx(styles.metaPill, prompt.examOnly ? styles.pillExam : styles.pillStudent)}>{prompt.examOnly ? 'Chỉ kỳ thi' : 'Thư viện học viên'}</span>
                  </div>
                  <h3>{prompt.title}</h3>
                  <p>{prompt.promptText}</p>
                  <div className={styles.courseBadges}>
                    {promptCourses(prompt.tags).length
                      ? promptCourses(prompt.tags).map((course) => <span className={styles.courseBadge} key={course}>Course {course}</span>)
                      : <span className={cx(styles.courseBadge, styles.pillUnassigned)}>Chưa phân bổ</span>}
                  </div>
                  <div className={styles.tags}>{promptContentTags(prompt.tags).map((tag) => <span className={styles.tag} key={tag}>#{tag}</span>)}</div>
                  {prompt.analysisError && <div className={styles.cardError}>{prompt.analysisError}</div>}
                  {prompt.malformedOptional ? <div className={styles.cardError}>Dữ liệu đáp án không nhất quán; cần phân tích hoặc duyệt lại.</div> : null}
                </div>
                <footer className={styles.cardFoot}>
                  {filters.lifecycle === 'active' ? (
                    <>
                      <Button variant="primary" size="sm" href={assignmentHref({}, { promptId: prompt.id })}>Giao đề này</Button>
                      <Button variant="secondary" size="sm" onClick={() => openEditor(prompt)}>Sửa prompt</Button>
                      <Button variant="secondary" size="sm" onClick={() => openEditor(prompt)}>Phân bổ khóa học</Button>
                      {prompt.taskType === 'task1_academic' && prompt.imagePublicId ? (
                        prompt.analysisStatus === 'pending' ? (
                          <Button variant="secondary" size="sm" disabled>Đang phân tích…</Button>
                        ) : (
                          <Button variant="secondary" size="sm" onClick={() => prompt.analysisStatus === 'ready' ? openAnalysis(prompt) : setConfirming({ kind: 'reanalyze', prompt })}>
                            {prompt.analysisStatus === 'ready' ? 'Duyệt answer key' : 'Phân tích hình'}
                          </Button>
                        )
                      ) : null}
                      <Button variant="secondary" size="sm" onClick={() => setConfirming({ kind: 'visibility', prompt })}>{prompt.examOnly ? 'Trả về thư viện' : 'Dành cho kỳ thi'}</Button>
                      <Button variant="danger" size="sm" onClick={() => setConfirming({ kind: 'archive', prompt })}>Lưu trữ</Button>
                    </>
                  ) : (
                    <Button variant="primary" size="sm" onClick={() => setConfirming({ kind: 'restore', prompt })}>Khôi phục prompt</Button>
                  )}
                </footer>
              </article>
            );
          })}
        </div>
      </section>

      <AdminV2Dialog
        open={editor !== null}
        size="md"
        title={editor === 'new' ? 'Tạo đề mới' : 'Sửa đề'}
        onClose={() => !busy && setEditor(null)}
        busy={busy}
        actions={(
          <div className={styles.dialogActions}>
            <Button variant="secondary" size="sm" onClick={() => setEditor(null)} disabled={busy}>Hủy</Button>
            <Button variant="primary" size="sm" loading={busy} loadingLabel="Đang lưu…" onClick={() => void savePrompt()}>
              {pendingCreate.current ? 'Thử đối chiếu lại' : 'Lưu đề'}
            </Button>
          </div>
        )}
      >
        <div className={styles.form}>
          <p>Nội dung đề và hình nguồn. Đáp án được duyệt ở không gian riêng.</p>
          <fieldset className={styles.courseEditor} disabled={busy}>
            <legend>Phân bổ khóa học</legend>
            <p>Chọn một hoặc nhiều khóa để tái sử dụng đề cho các lớp sau. Bỏ chọn tất cả để đưa về Chưa phân bổ.</p>
            <div className={styles.courseChecks}>
              {WRITING_COURSES.map((course) => (
                <label className={styles.courseCheck} key={course}>
                  <input type="checkbox" checked={draft.courses.includes(course)} onChange={(event) => setDraft((current) => ({ ...current, courses: event.target.checked ? [...current.courses, course] : current.courses.filter((value) => value !== course) }))} />
                  <span>Course {course}</span>
                </label>
              ))}
            </div>
          </fieldset>
          <AdminV2Field label="Tiêu đề"><input value={draft.title} maxLength={200} onChange={(event) => setDraft({ ...draft, title: event.target.value })} /></AdminV2Field>
          <div className={styles.formGrid}>
            <AdminV2Field label="Loại bài">
              <select value={draft.taskType} onChange={(event) => { const taskType = event.target.value as TaskType; setDraft({ ...draft, taskType }); if (taskType !== 'task1_academic') { setImageFile(null); setRemoveImage(true); } }}>
                <option value="task2">Task 2</option><option value="task1_academic">Task 1 Academic</option><option value="task1_general">Task 1 General</option>
              </select>
            </AdminV2Field>
            <AdminV2Field label="Độ khó">
              <select value={draft.difficulty} onChange={(event) => setDraft({ ...draft, difficulty: event.target.value as PromptDraft['difficulty'] })}>
                <option value="">Chưa phân loại</option><option value="beginner">Cơ bản</option><option value="intermediate">Trung cấp</option><option value="advanced">Nâng cao</option>
              </select>
            </AdminV2Field>
          </div>
          <AdminV2Field label="Đề bài" hint={`${draft.promptText.length}/5000`}><textarea rows={8} maxLength={5000} value={draft.promptText} onChange={(event) => setDraft({ ...draft, promptText: event.target.value })} /></AdminV2Field>
          <AdminV2Field label="Thẻ nội dung" hint="Phân cách bằng dấu phẩy; tối đa 20 thẻ."><input value={draft.tags} onChange={(event) => setDraft({ ...draft, tags: event.target.value })} /></AdminV2Field>
          {draft.taskType === 'task1_academic' ? (
            <section className={styles.imageField}>
              <div className={styles.imageHead}><strong>Hình Task 1 Academic</strong><span id="awp-image-help">PNG, JPG hoặc WebP · tối đa 5 MB. Tệp chỉ tải lên khi bạn bấm Lưu.</span></div>
              {!removeImage && (localImagePreview || draft.imageUrl) ? (
                <div className={styles.imagePreview}>
                  {localImagePreview ? <img src={localImagePreview} alt="Xem trước hình mới" /> : <img src={draft.imageUrl} alt="Hình hiện tại" />}
                  <div className={styles.imagePreviewMeta}>
                    <strong>{imageFile?.name || 'Hình đang sử dụng'}</strong>
                    {imageFile && <span>{(imageFile.size / 1024 / 1024).toFixed(2)} MB</span>}
                    <Button variant="secondary" size="sm" onClick={() => { setImageFile(null); setRemoveImage(true); if (imageInputRef.current) imageInputRef.current.value = ''; }}>Bỏ hình</Button>
                  </div>
                </div>
              ) : !removeImage && draft.imagePublicId ? (
                <p className={styles.imageFailed} role="status">Không tải được hình hiện tại. Ảnh vẫn được giữ khi lưu; chọn ảnh khác để thay.</p>
              ) : null}
              <label
                className={cx(styles.upload, imageDragActive && styles.uploadDragging)}
                onDragEnter={(event) => { event.preventDefault(); if (!busy) setImageDragActive(true); }}
                onDragOver={(event) => { event.preventDefault(); if (!busy) { event.dataTransfer.dropEffect = 'copy'; setImageDragActive(true); } }}
                onDragLeave={(event) => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setImageDragActive(false); }}
                onDrop={(event) => { if (busy) { event.preventDefault(); return; } dropImage(event); }}
              >
                <span aria-hidden="true">↑</span>
                <strong>{localImagePreview || (!removeImage && draft.imageUrl) ? 'Kéo thả ảnh khác để thay' : 'Kéo thả ảnh vào đây'}</strong>
                <span>hoặc bấm để chọn từ máy</span>
                <input ref={imageInputRef} type="file" accept="image/png,image/jpeg,image/webp" aria-describedby="awp-image-help" disabled={busy} onChange={(event) => selectImage(event.target.files?.[0] || null)} />
              </label>
            </section>
          ) : null}
          {formError && <Notice kind="error" className={styles.notice}>{formError}</Notice>}
        </div>
      </AdminV2Dialog>

      <AdminV2Dialog
        open={analysisEditor !== null}
        size="md"
        title="Duyệt answer key hình"
        onClose={() => !busy && setAnalysisEditor(null)}
        busy={busy}
        actions={(
          <div className={styles.dialogActions}>
            <Button variant="secondary" size="sm" onClick={() => setAnalysisEditor(null)} disabled={busy}>Hủy</Button>
            <Button variant="primary" size="sm" loading={busy} loadingLabel="Đang đối chiếu…" onClick={() => void saveAnalysis()}>Lưu & duyệt</Button>
          </div>
        )}
      >
        <div className={styles.form}>
          {analysisEditor && <p>Đáp án này chỉ hợp lệ cho ảnh {analysisEditor.imagePublicId}.</p>}
          <div className={styles.formGrid}>
            <AdminV2Field label="Dạng hình">
              <select value={analysisDraft.chartType} onChange={(event) => setAnalysisDraft({ ...analysisDraft, chartType: event.target.value as AnalysisDraft['chartType'] })}>
                {['line', 'bar', 'pie', 'table', 'map', 'process', 'mixed'].map((type) => <option value={type} key={type}>{type}</option>)}
              </select>
            </AdminV2Field>
            <AdminV2Field label="Model phân tích"><input value={analysisEditor?.analysisModel || 'Không rõ'} disabled /></AdminV2Field>
          </div>
          <AdminV2Field label="Tổng quan"><textarea rows={3} value={analysisDraft.overview} onChange={(event) => setAnalysisDraft({ ...analysisDraft, overview: event.target.value })} /></AdminV2Field>
          <AdminV2Field label="Trục, danh mục hoặc khung thời gian"><textarea rows={3} value={analysisDraft.axesOrCategories} onChange={(event) => setAnalysisDraft({ ...analysisDraft, axesOrCategories: event.target.value })} /></AdminV2Field>
          <AdminV2Field label="Đặc điểm chính" hint="Mỗi dòng một ý."><textarea rows={5} value={analysisDraft.keyFeatures} onChange={(event) => setAnalysisDraft({ ...analysisDraft, keyFeatures: event.target.value })} /></AdminV2Field>
          <AdminV2Field label="Số liệu đáng chú ý" hint="Mỗi dòng: Nhãn | Giá trị | Đơn vị"><textarea rows={6} value={analysisDraft.notableData} onChange={(event) => setAnalysisDraft({ ...analysisDraft, notableData: event.target.value })} /></AdminV2Field>
          <AdminV2Field label="Ghi chú chấm"><textarea rows={3} value={analysisDraft.gradingNote} onChange={(event) => setAnalysisDraft({ ...analysisDraft, gradingNote: event.target.value })} /></AdminV2Field>
          {analysisError && <Notice kind="error" className={styles.notice}>{analysisError}</Notice>}
        </div>
      </AdminV2Dialog>

      <AdminV2Dialog
        open={confirming !== null}
        title={copy.title}
        onClose={() => !busy && setConfirming(null)}
        busy={busy}
        actions={(
          <div className={styles.dialogActions}>
            <Button variant="secondary" size="sm" onClick={() => setConfirming(null)} disabled={busy}>Hủy</Button>
            <Button variant={copy.danger ? 'danger' : 'primary'} size="sm" loading={busy} loadingLabel="Đang đối chiếu…" onClick={() => void runAction()}>{copy.button}</Button>
          </div>
        )}
      >
        <p>{copy.description}</p>
      </AdminV2Dialog>
    </AdminV2Page>
  );
}
