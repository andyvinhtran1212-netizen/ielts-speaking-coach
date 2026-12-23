'use client';

import Link from 'next/link';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useSearchParams } from 'next/navigation';

import { getCurrentUser } from '@/lib/auth-api';
import { useAuth } from '@/lib/auth/auth-provider';
import { vocabDimensionLabel, vocabMasteryStateLabel } from '@/lib/learning-labels.mjs';
import { nextCuratedUnitHref, pickNextCuratedUnit, type NextCuratedUnit } from '@/lib/vocab-unit-next.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';
import { EXAM_TEXT_INPUT_PROPS, hasVietnameseLetters, TELEX_WARNING_TEXT } from '@/lib/exam-text-input';

export interface Task {
  id: string;
  sequence: number;
  task_type: string;
  dimension: string;
  prompt: string;
  options: Array<string | { value?: string; label?: string }>;
}

export interface UnitPayload {
  unit_slug: string;
  display_headword: string;
  target_level: string;
  title_vi: string;
  learning_goal_vi: string;
  content: Record<string, unknown>;
  sources: Array<{ title?: string; url?: string }>;
  tasks: Task[];
}

interface AttemptResult {
  correct: boolean;
  score: number;
  duplicate: boolean;
  feedback_vi?: string | null;
  model_answer?: string | null;
  explanation_vi?: string | null;
  mastery?: { state?: string; next_review_at?: string } | null;
}

function newAttemptId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function text(content: Record<string, unknown>, key: string): string {
  return typeof content[key] === 'string' ? String(content[key]) : '';
}

function Examples({ value }: { value: unknown }) {
  if (!Array.isArray(value)) return null;
  return <div className="vc-examples">{value.map((item, index) => {
    if (!item || typeof item !== 'object') return null;
    const example = item as { en?: unknown; vi?: unknown; note_vi?: unknown };
    return <article key={index}><strong>{String(example.en || '')}</strong><p>{String(example.vi || '')}</p>{example.note_vi ? <small>{String(example.note_vi)}</small> : null}</article>;
  })}</div>;
}

/** One exercise: the typed answer, the graded result and the retry id. Shared by the old and the v2 tree. */
export function useVocabTask(task: Task) {
  const [answer, setAnswer] = useState('');
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<AttemptResult | null>(null);
  const [error, setError] = useState('');
  const retryAttempt = useRef<{ answer: string; attemptId: string } | null>(null);
  const options = useMemo(() => Array.isArray(task.options) ? task.options.map((option) => typeof option === 'string'
    ? { value: option, label: option }
    : { value: String(option?.value || ''), label: String(option?.label || option?.value || '') }).filter((option) => option.value) : [], [task.options]);

  function changeAnswer(nextAnswer: string) {
    setAnswer(nextAnswer);
    setResult(null);
    setError('');
    if (retryAttempt.current?.answer !== nextAnswer.trim()) retryAttempt.current = null;
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!answer.trim() || pending) return;
    const responseAnswer = answer.trim();
    if (!retryAttempt.current || retryAttempt.current.answer !== responseAnswer) {
      retryAttempt.current = { answer: responseAnswer, attemptId: newAttemptId() };
    }
    setPending(true); setError('');
    try {
      const ready = await whenGlobalReady(() => !!window.api?.post, 'window.api (vocab unit attempt)');
      if (!ready) throw new Error('api unavailable');
      const payload = await window.api.post<AttemptResult>(
        `/api/vocabulary/tasks/${encodeURIComponent(task.id)}/attempt`,
        { attempt_id: retryAttempt.current.attemptId, response: { answer: responseAnswer } },
      );
      setResult(payload);
    } catch (submissionError: unknown) {
      const status = submissionError && typeof submissionError === 'object' && 'status' in submissionError
        ? Number((submissionError as { status?: unknown }).status) : null;
      if (status === 404) {
        setError('Bài học vừa được cập nhật. Hãy tải lại trang trước khi làm tiếp.');
      } else if (status === 403 || status === 503) {
        setError('Học từ có chủ đích vừa tạm đóng. Câu trả lời chưa được lưu.');
      } else {
        setError('Chưa lưu được câu trả lời. Hãy thử lại.');
      }
    } finally {
      setPending(false);
    }
  }

  return { answer, pending, result, error, options, changeAnswer, submit };
}

function TaskCard({ task }: { task: Task }) {
  const { answer, pending, result, error, options, changeAnswer, submit } = useVocabTask(task);
  const promptId = `vc-task-prompt-${task.id}`;

  return <article className="vc-task">
    <div className="vc-task-label"><span>Bước {task.sequence}</span><span>{vocabDimensionLabel(task.dimension)}</span></div>
    <h3 id={promptId}>{task.prompt}</h3>
    <form onSubmit={submit}>
      {options.length ? <div className="vc-options" role="group" aria-labelledby={promptId}>{options.map((option) => <label key={option.value}><input type="radio" name={`task-${task.id}`} value={option.value} checked={answer === option.value} disabled={pending} onChange={() => changeAnswer(option.value)} /> <span>{option.label}</span></label>)}</div>
        : task.task_type === 'productive_transfer' ? <textarea autoCorrect="off" autoCapitalize="off" aria-labelledby={promptId} value={answer} onChange={(event) => changeAnswer(event.target.value)} disabled={pending} maxLength={1200} rows={4} placeholder="Viết hoặc nhập câu bạn sẽ nói…" />
          : <><input {...EXAM_TEXT_INPUT_PROPS} aria-labelledby={promptId} value={answer} onChange={(event) => changeAnswer(event.target.value)} disabled={pending} maxLength={1200} placeholder="Câu trả lời của bạn" /><p className="lr-telex-hint" role="status">{hasVietnameseLetters(answer) ? TELEX_WARNING_TEXT : ''}</p></>}
      <button className="av-button av-button-primary" type="submit" disabled={!answer.trim() || pending}>{pending ? 'Đang chấm…' : 'Kiểm tra'}</button>
    </form>
    {error ? <p className="vc-task-result is-error" role="alert">{error}</p> : null}
    {result ? <div className={`vc-task-result ${result.correct ? 'is-correct' : 'is-retry'}`} role="status">
      <strong>{result.correct ? 'Đã dùng đúng' : 'Chưa ổn — sửa ngay lúc này'}</strong>
      <p>{result.feedback_vi || result.explanation_vi}</p>
      {!result.correct && result.model_answer ? <p><b>Mẫu tham khảo:</b> {result.model_answer}</p> : null}
      {result.mastery?.state ? <small>Trạng thái: {vocabMasteryStateLabel(result.mastery.state)}</small> : null}
    </div> : null}
  </article>;
}

/** Loads one lesson for the signed-in learner. Shared by the old and the v2 tree. */
export function useVocabUnit(unitSlug: string) {
  const { status, user } = useAuth();
  const accountKey = status === 'signed-in' ? user?.id : null;
  const searchParams = useSearchParams();
  const recommendationId = searchParams?.get('recommendation') || '';
  const [unit, setUnit] = useState<UnitPayload | null>(null);
  const [nextUnit, setNextUnit] = useState<NextCuratedUnit | null>(null);
  const [error, setError] = useState('');
  const [locked, setLocked] = useState(false);
  const [reloadVersion, setReloadVersion] = useState(0);

  useEffect(() => {
    setUnit(null);
    setError('');
    if (status === 'signed-out') { window.location.replace('/login'); return; }
    setNextUnit(null);
    setLocked(false);
    if (!accountKey) return;
    const controller = new AbortController();
    let disposed = false;
    (async () => {
      const ready = await whenGlobalReady(() => !!window.api?.getWith, 'window.api (vocab unit)');
      if (!ready || disposed) return;
      try {
        const [me, payload] = await Promise.all([
          getCurrentUser(controller.signal),
          window.api.getWith<UnitPayload>(`/api/vocabulary/units/${encodeURIComponent(unitSlug)}`, undefined, { signal: controller.signal }),
        ]);
        if (disposed) return;
        if (me?.vocab_curated_enabled !== true) { setLocked(true); setError('Bài học từ vựng này chưa mở cho tài khoản của bạn.'); return; }
        setUnit(payload);
        void Promise.allSettled([
          window.api.getWith<{ pathways?: unknown[] }>('/api/vocabulary/pathways', undefined, { signal: controller.signal }),
          window.api.getWith<Record<string, unknown>>('/api/me/vocabulary/today', undefined, { signal: controller.signal }),
        ]).then(([pathwaysRes, todayRes]) => {
          if (disposed) return;
          const pathways = pathwaysRes.status === 'fulfilled' && Array.isArray(pathwaysRes.value?.pathways)
            ? pathwaysRes.value.pathways
            : [];
          const today = todayRes.status === 'fulfilled' && todayRes.value && typeof todayRes.value === 'object'
            ? todayRes.value
            : {};
          setNextUnit(pickNextCuratedUnit(unitSlug, { pathways, today }));
        });
        if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(recommendationId)) {
          void window.api.post(
            `/api/me/vocabulary/recommendations/${encodeURIComponent(recommendationId)}/open`,
            { unit_slug: unitSlug },
          ).catch(() => {
            // Opening telemetry is retryable and must never block lesson access.
          });
        }
      } catch (caught: unknown) {
        if (!disposed && !(caught instanceof DOMException && caught.name === 'AbortError')) setError('Không tải được bài học từ vựng này.');
      }
    })();
    return () => { disposed = true; controller.abort(); };
  }, [accountKey, recommendationId, reloadVersion, status, unitSlug]);

  return { unit, nextUnit, error, locked, reload: () => setReloadVersion((value) => value + 1) };
}

export function VocabUnitLesson({ unitSlug }: { unitSlug: string }) {
  const { unit, nextUnit, error } = useVocabUnit(unitSlug);

  if (error) return <section className="vc-state is-error" role="alert"><h1>Chưa thể mở bài học</h1><p>{error}</p><Link className="av-button av-button-primary" href="/vocabulary/learn">Quay lại</Link></section>;
  if (!unit) return <section className="vc-state" aria-live="polite">Đang tải bài học từ vựng…</section>;
  const content = unit.content || {};
  return <div className="vc-lesson">
    <header className="vc-lesson-hero"><div><p>{unit.target_level} · Bài học từ vựng</p><h1>{unit.title_vi || unit.display_headword}</h1><strong>{unit.learning_goal_vi}</strong></div><span>{unit.display_headword}</span></header>
    <section className="vc-concept-grid">
      <article><span>Nghĩa</span><h2>{text(content, 'meaning_vi')}</h2><p>{text(content, 'sense')}</p></article>
      <article><span>Cấu trúc</span><h2>{text(content, 'construction')}</h2><p>{text(content, 'usage_vi')}</p></article>
      <article className="is-problem"><span>Lỗi người Việt hay mắc</span><h2>Vì sao dễ dùng sai?</h2><p>{text(content, 'why_vietnamese_learners_struggle')}</p></article>
      <article><span>Phân biệt</span><h2>Đừng chỉ nhớ nghĩa tiếng Việt</h2><p>{text(content, 'contrast_vi')}</p></article>
    </section>
    <section className="vc-lesson-section"><p className="vc-eyebrow">Đa dạng ngữ cảnh</p><h2>Nhìn cấu trúc hoạt động trong nhiều ngữ cảnh</h2><Examples value={content.examples} /></section>
    <section className="vc-lesson-section"><p className="vc-eyebrow">Luyện tập chủ động</p><h2>Gọi lại → kiểm soát → tự tạo câu</h2><div className="vc-task-list">{unit.tasks.map((task) => <TaskCard task={task} key={task.id} />)}</div></section>
    <aside className="vc-memory"><span>Mẹo ghi nhớ</span><p>{text(content, 'memory_hook_vi')}</p></aside>
    <section className="vc-next" aria-labelledby="vc-next-heading">
      <div>
        <p className="vc-eyebrow">Bước tiếp theo</p>
        <h2 id="vc-next-heading">{nextUnit ? 'Tiếp tục lộ trình học từ' : 'Hoàn thành bài học này'}</h2>
      </div>
      <div className="vc-next-actions">
        <Link className="av-button av-button-secondary" href="/vocabulary/learn">Về danh sách</Link>
        {nextUnit ? (
          <>
            <Link className="av-button av-button-secondary" href="/vocabulary/hub">Kho từ vựng</Link>
            <Link className="av-button av-button-primary" href={nextCuratedUnitHref(nextUnit)}>
              Bài kế: {nextUnit.label} →
            </Link>
          </>
        ) : (
          <Link className="av-button av-button-primary" href="/vocabulary/hub">Luyện tiếp ở Kho từ vựng →</Link>
        )}
      </div>
    </section>
    {unit.sources?.length ? <footer className="vc-sources"><strong>Nguồn biên tập</strong>{unit.sources.map((source, index) => source.url?.startsWith('https://') ? <a href={source.url} target="_blank" rel="noreferrer" key={`${source.url}:${index}`}>{source.title || source.url}</a> : null)}</footer> : null}
  </div>;
}
