'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import DOMPurify from 'dompurify';
import { marked } from 'marked';
import type { ApiGetJson, ApiPostJson } from '@/lib/openapi-contract';
import type { components } from '@/types/api';
import { useAuth } from '@/lib/auth/auth-provider';
import { GrammarLessonFeedback, GrammarText, type GrammarLessonQuestion } from '@/components/grammar-lesson-feedback';
import { draftKey, keepDraft, removeDraft, settleDrafts, sweepDrafts } from '@/lib/grammar-lesson-draft.mjs';
import { learnerErrorMessage } from '@/lib/learner-error-message.mjs';
import { grammarLessonLabel, grammarQuestionFormatLabel } from '@/lib/learning-labels.mjs';
import { registerNavigationGuard } from '@/lib/navigation-guard';
import { leaveForParent } from '@/lib/redirect-notice-model.mjs';

export type Lesson = ApiGetJson<'/api/grammar/lessons/items/{item_id}'>;
type Started = ApiPostJson<'/api/grammar/lessons/items/{item_id}/start'>;
type Answered = ApiPostJson<'/api/grammar/lessons/items/{item_id}/answers'>;

const NO_CONNECTION = 'Không thể kết nối. Vui lòng thử lại.';

function errorText(error: unknown) {
  return learnerErrorMessage(error, NO_CONNECTION) || NO_CONNECTION;
}

export const DRAFT_RESTORED = 'Đã lấy lại phần bạn viết dở.';
export const DRAFT_DIFFERS = 'Máy này còn giữ bản bạn viết khác với bản đã lưu.';

/** The line under a writing box that holds unsent text: is it safe to leave, can it still be sent? */
export function draftNote(kept: boolean, canSubmit: boolean) {
  if (canSubmit) {
    return kept
      ? 'Chưa lưu vào bài. Chữ đang được giữ trên máy này.'
      : 'Máy này không giữ được chữ viết dở. Hãy bấm Lưu và đối chiếu trước khi rời trang.';
  }
  return kept
    ? 'Phần này chưa được nộp. Chữ còn giữ trên máy này, bạn có thể chép lại.'
    : 'Phần này chưa được nộp và máy này không giữ được chữ. Hãy chép lại trước khi rời trang.';
}

export function LessonNotes({ value }: { value: string }) {
  const [html, setHtml] = useState('');
  useEffect(() => {
    setHtml(DOMPurify.sanitize(marked.parse(value, { async: false }) as string));
  }, [value]);
  return html
    ? <div className="agl-notes md-body" dangerouslySetInnerHTML={{ __html: html }} />
    : <div className="agl-notes agl-notes-loading">{value}</div>;
}

/** The assigned lesson: load, start, answers and unsent drafts, for both trees. */
export function useAssignedGrammarLesson() {
  const { status: authStatus, user } = useAuth();
  const itemId = useSearchParams()?.get('assignment_item') || '';
  const requestSequence = useRef(0);
  const [lesson, setLesson] = useState<Lesson | null>(null);
  // The account and assignment `lesson` was loaded for: they change one render before `lesson` does.
  const [loadedFor, setLoadedFor] = useState('');
  const [choices, setChoices] = useState<Record<string, number>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  // Mirrors `drafts` for answers that arrive after more typing.
  const draftsNow = useRef(drafts);
  // Questions whose text could not be read back from this device.
  const [notKept, setNotKept] = useState<Record<string, boolean>>({});
  const keptHere = useRef<Record<string, string>>({});
  const [restored, setRestored] = useState<string[]>([]);
  const draftContext = useRef('');
  const feedbackFocus = useRef('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const putDrafts = useCallback((next: Record<string, string>) => { draftsNow.current = next; setDrafts(next); }, []);
  const clearDrafts = useCallback(() => { putDrafts({}); keptHere.current = {}; setNotKept({}); setRestored([]); }, [putDrafts]);

  /** Take a lesson from the server and settle this device's unsent writing against it. */
  const acceptLesson = useCallback((value: Lesson) => {
    if (user?.id) {
      const userId = user.id;
      const onPage = draftsNow.current;
      const settled = settleDrafts(value.questions, onPage, (id) => draftKey(userId, itemId, id), keptHere.current);
      putDrafts(settled.drafts);
      setNotKept((before) => Object.fromEntries(Object.entries(before).filter(([id]) => settled.drafts[id] && settled.drafts[id] === onPage[id])));
      setRestored((before) => [...before.filter((id) => settled.drafts[id]), ...settled.restored]);
      setLoadedFor(`${userId}:${itemId}`);
    }
    setLesson(value);
  }, [user?.id, itemId, putDrafts]);

  const setDraft = (questionId: string, text: string) => {
    if (!user?.id || loadedFor !== `${user.id}:${itemId}`) return;
    const kept = keepDraft(draftKey(user.id, itemId, questionId), text);
    if (kept) keptHere.current[questionId] = text;
    putDrafts({ ...draftsNow.current, [questionId]: text });
    setNotKept((before) => ({ ...before, [questionId]: !kept }));
    setRestored((before) => before.filter((id) => id !== questionId));
  };

  const dropDraft = (questionId: string) => {
    if (!user?.id) return;
    removeDraft(draftKey(user.id, itemId, questionId));
    const { [questionId]: _dropped, ...rest } = draftsNow.current;
    putDrafts(rest);
    document.getElementById(`feedback-${questionId}`)?.focus();
  };

  useEffect(() => { sweepDrafts(); }, []);

  // Only text this device could not keep is lost on leaving, so only that asks.
  const wouldLose = Object.keys(drafts).some((id) => notKept[id] && drafts[id].trim());
  useEffect(() => {
    if (!wouldLose) return undefined;
    return registerNavigationGuard((event) => { event.preventDefault(); event.returnValue = ''; });
  }, [wouldLose]);

  const reload = useCallback(async () => {
    if (authStatus !== 'signed-in') return;
    const requestId = ++requestSequence.current;
    // G02-T11: a link without its assignment item goes back to My class.
    if (!itemId) { leaveForParent('/course/assigned'); return; }
    setLoading(true); setLesson(null); setBusy(false); setError('');
    try {
      const value = await window.api.get<Lesson>(`/api/grammar/lessons/items/${encodeURIComponent(itemId)}`);
      if (requestId === requestSequence.current) acceptLesson(value);
    } catch (caught) { if (requestId === requestSequence.current) setError(errorText(caught)); }
    finally { if (requestId === requestSequence.current) setLoading(false); }
  }, [authStatus, user?.id, itemId, acceptLesson]);

  useEffect(() => {
    if (authStatus === 'signed-in') {
      const context = `${user?.id}:${itemId}`;
      // This also runs when Back shows the page again: same lesson, so what is not sent yet stays.
      if (draftContext.current !== context) { clearDrafts(); setChoices({}); draftContext.current = context; }
      void reload();
    }
    else {
      ++requestSequence.current;
      setLesson(null); setChoices({}); clearDrafts(); draftContext.current = ''; setBusy(false); setError('');
      setLoading(authStatus === 'initial-loading');
    }
  }, [authStatus, reload, clearDrafts]);

  useEffect(() => {
    if (!feedbackFocus.current) return;
    document.getElementById(`feedback-${feedbackFocus.current}`)?.focus();
    feedbackFocus.current = '';
  }, [lesson]);

  const start = async () => {
    if (busy || !itemId) return;
    const requestId = requestSequence.current;
    setBusy(true); setError('');
    try {
      const value = await window.api.post<Started>(`/api/grammar/lessons/items/${encodeURIComponent(itemId)}/start`);
      if (requestId === requestSequence.current) acceptLesson(value);
    } catch (caught) { if (requestId === requestSequence.current) setError(errorText(caught)); }
    finally { if (requestId === requestSequence.current) setBusy(false); }
  };

  const answer = async (question: GrammarLessonQuestion) => {
    const questionId = question.id;
    const writing = question.type === 'writing';
    if (busy || !itemId || (writing ? !drafts[questionId]?.trim() : choices[questionId] == null)) return;
    const requestId = requestSequence.current;
    setBusy(true); setError('');
    try {
      const payload: components['schemas']['AnswerBody'] = {
        question_id: questionId, ...(writing ? { answer_text: drafts[questionId] } : { selected_index: choices[questionId] }),
      };
      const value = await window.api.post<Answered>(`/api/grammar/lessons/items/${encodeURIComponent(itemId)}/answers`, payload);
      if (requestId === requestSequence.current) { feedbackFocus.current = questionId; acceptLesson(value); }
    } catch (caught) {
      if (requestId === requestSequence.current) setError(`${errorText(caught)}${writing ? ' Chữ bạn viết vẫn còn trên trang.' : ''}`);
    }
    finally { if (requestId === requestSequence.current) setBusy(false); }
  };

  return {
    authStatus, userId: user?.id || '', itemId, lesson, loadedFor, choices, setChoices, loading, busy, error, reload, start, answer,
    drafts, setDraft, dropDraft, notKept, restored,
  };
}

/** Where a learner reviews this lesson in the Grammar Wiki, and what is left to do. */
export function lessonLinks(lesson: Lesson) {
  const article = lesson.article;
  const articleHref = article ? `/grammar/${encodeURIComponent(article.category)}/${encodeURIComponent(article.slug)}` : null;
  const wikiSearchQuery = (lesson.title || lesson.focus || '').trim();
  const wikiReviewHref = articleHref || (wikiSearchQuery ? `/grammar/search?q=${encodeURIComponent(wikiSearchQuery)}` : '/grammar');
  const wikiReviewLabel = articleHref
    ? `Ôn lại bài ${article?.title || 'Grammar Wiki'}`
    : wikiSearchQuery
      ? 'Tìm bài trong Grammar Wiki'
      : 'Mở Grammar Wiki';
  const quizPracticeHref = '/grammar/exercises';
  const remaining = lesson.question_count - lesson.answered_count;
  const hasTeaching = Boolean(lesson.lesson_notes || articleHref);
  const objectiveCount = lesson.objective_count ?? lesson.question_count;
  return {
    article, articleHref, wikiReviewHref, wikiReviewLabel, quizPracticeHref, remaining, hasTeaching, objectiveCount,
  };
}

export function AssignedGrammarLesson() {
  const {
    authStatus, itemId, lesson, choices, setChoices, loading, busy, error, reload, start, answer,
    drafts, setDraft, dropDraft, notKept, restored,
  } = useAssignedGrammarLesson();

  if (authStatus === 'initial-loading' || loading) return <main className="agl-shell" role="status">Đang tải bài Grammar…</main>;
  if (authStatus === 'signed-out') return <main className="agl-shell"><p>Đăng nhập để mở bài Grammar được giao.</p><a href="/login">Đăng nhập</a></main>;
  // U-16: without ?assignment_item there is nothing to load or retry.
  // G02-T11: the loader sends a link without its item back to My class;
  // this card is only what shows while the browser leaves.
  if (!itemId) return <main className="agl-shell"><div className="agl-alert" role="alert">Đường dẫn này chưa cho biết bài Grammar nào được giao. Hãy mở bài từ trang Lớp của tôi.</div><a className="av-button av-button-primary" href="/course/assigned">← Về Lớp của tôi</a></main>;
  if (!lesson) return <main className="agl-shell"><a href="/course/assigned">← Lớp của tôi</a><div className="agl-alert" role="alert">{error || 'Không tìm thấy bài này.'}</div><button type="button" onClick={() => void reload()}>Thử lại</button></main>;

  const {
    article, articleHref, wikiReviewHref, wikiReviewLabel, quizPracticeHref, remaining, hasTeaching, objectiveCount,
  } = lessonLinks(lesson);
  return <main className="agl-shell">
    <a className="agl-back" href="/course/assigned">← Lớp của tôi</a>
    <header className="agl-hero"><p>BÀI NGỮ PHÁP ĐƯỢC GIAO</p><h1>{grammarLessonLabel(lesson.lesson_id)} · {lesson.title}</h1><p>{lesson.focus}</p>
      <div className="agl-meta"><span>{lesson.answered_count}/{lesson.question_count} câu đã làm</span>{lesson.due_at && <span>Hạn: {new Intl.DateTimeFormat('vi-VN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date(lesson.due_at))}</span>}</div>
      {Boolean(lesson.writing_count) && <p>{objectiveCount} câu trắc nghiệm · {lesson.writing_count} câu viết{Boolean(lesson.supplementary_count) && ` (gồm ${lesson.supplementary_count} câu viết bổ sung)`}.</p>}
    </header>
    {lesson.instructions && <section className="agl-card"><h2>Dặn dò của giáo viên</h2><p>{lesson.instructions}</p></section>}
    <section className="agl-card"><h2>1. Ôn bài học</h2><p>Đọc lý thuyết và ví dụ trước khi làm phần luyện tập. Có thể quay lại bài học bất kỳ lúc nào.</p>
      {lesson.learning_objectives?.length ? <><h3>Mục tiêu luyện tập</h3><ul>{lesson.learning_objectives.map((objective) => <li key={objective}>{objective}</li>)}</ul></> : null}
      {lesson.lesson_notes && <LessonNotes key={lesson.lesson_notes} value={lesson.lesson_notes} />}
      {articleHref && <a className="av-button av-button-primary" href={articleHref} target="_blank" rel="noopener noreferrer">Mở {article?.title} ↗</a>}
      {!hasTeaching && <p role="alert">Tài liệu bài học hiện chưa sẵn sàng.</p>}
    </section>
    <section className="agl-card" aria-labelledby="practice-title"><h2 id="practice-title">2. Luyện tập</h2>
      {lesson.status === 'scheduled' && <p role="status">Bài chưa đến giờ mở.</p>}
      {lesson.status === 'paused' && <p role="status">Bài đang tạm khoá. Tiến độ đã lưu vẫn được giữ lại.</p>}
      {lesson.status === 'expired' && <p role="status">Bài đã hết hạn. Những câu đã làm vẫn được giữ để xem lại.</p>}
      {lesson.status === 'completed' && <p className="agl-result" role="status">Đã hoàn thành: {lesson.correct_count}/{objectiveCount} câu đúng ({Math.round(lesson.correct_count / objectiveCount * 100)}%){Boolean(lesson.writing_count) && ` phần trắc nghiệm. Phần viết: đã lưu ${lesson.writing_answered_count}/${lesson.writing_count} câu, chưa chấm điểm`}. Xem lại phần chữa bài bên dưới.</p>}
      {lesson.status === 'not_started' && <button className="av-button av-button-primary" type="button" onClick={() => void start()} disabled={busy || !hasTeaching}>{busy ? 'Đang mở…' : 'Bắt đầu luyện tập'}</button>}
      {lesson.status === 'in_progress' && <p role="status">Còn {remaining} câu. Mỗi câu được lưu khi bạn kiểm tra đáp án hoặc lưu bài viết.</p>}
      {error && <div className="agl-alert" role="alert">{error} <button type="button" onClick={() => void reload()}>Tải lại</button></div>}
      <div className="agl-questions">{lesson.questions.map((question, index) => {
        const writing = question.type === 'writing';
        const answered = writing ? question.answer_text != null : question.selected_index != null;
        const draft = writing ? drafts[question.id] || '' : '';
        const describedBy = [question.output_requirements && `requirements-${question.id}`, draft && `draft-${question.id}`].filter(Boolean).join(' ');
        return <article className="agl-question" key={question.id}>
          <h3>Câu {index + 1}{question.supplementary ? ' · Viết bổ sung' : ''}</h3>
          {lesson.content_version === 'v3' && <p className="agl-source-id">{grammarQuestionFormatLabel(question.supplementary ? { ...question, supplementary: false } : question)}</p>}
          <GrammarText value={question.prompt} />
          {writing ? <>
            {question.output_requirements && <div id={`requirements-${question.id}`}><strong>Yêu cầu bài viết</strong><GrammarText value={question.output_requirements} /></div>}
            {!answered && <><label className="agl-writing">Bài viết câu {index + 1}<textarea maxLength={8000} rows={5} aria-describedby={describedBy || undefined} disabled={busy || (!lesson.can_submit && !draft)} readOnly={!lesson.can_submit} value={draft} onChange={(event) => setDraft(question.id, event.target.value)} /></label>
              {draft && <p id={`draft-${question.id}`}>{draftNote(!notKept[question.id], lesson.can_submit)}</p>}
              <div role="status">{restored.includes(question.id) ? <p>{DRAFT_RESTORED}</p> : null}</div></>}
          </> : <fieldset disabled={answered || busy || !lesson.can_submit}><legend className="sr-only">Chọn đáp án câu {index + 1}</legend>
            {question.options.map((option, optionIndex) => <label className="agl-option" key={optionIndex}><input type="radio" name={question.id} checked={(answered ? question.selected_index : choices[question.id]) === optionIndex} onChange={() => setChoices((prev) => ({ ...prev, [question.id]: optionIndex }))} /><span>{String.fromCharCode(65 + optionIndex)}. {option}</span></label>)}
          </fieldset>}
          {!answered && lesson.can_submit && <button className="av-button av-button-primary" type="button" disabled={busy || (writing ? !drafts[question.id]?.trim() : choices[question.id] == null)} onClick={() => void answer(question)}>{busy ? 'Đang lưu…' : writing ? 'Lưu và đối chiếu' : 'Kiểm tra câu này'}</button>}
          {answered && <div id={`feedback-${question.id}`} tabIndex={-1}><GrammarLessonFeedback question={question} wikiHref={wikiReviewHref} wikiLabel={wikiReviewLabel} quizHref={quizPracticeHref} /></div>}
          {answered && draft && <div className="agl-alert"><p id={`differs-${question.id}`}>{DRAFT_DIFFERS}</p>
            <label className="agl-writing">Bản trên máy này, câu {index + 1}<textarea rows={5} readOnly value={draft} aria-describedby={`differs-${question.id}`} /></label>
            <button className="av-button av-button-secondary" type="button" onClick={() => dropDraft(question.id)}>Bỏ bản này</button></div>}
        </article>;
      })}</div>
      {lesson.status === 'completed' && (
        <div className="agl-next" aria-label="Bước tiếp theo">
          <h3>Làm gì tiếp?</h3>
          <div className="agl-next__actions">
            <a className="av-button av-button-primary" href={wikiReviewHref}>{wikiReviewLabel}</a>
            <a className="av-button av-button-secondary" href={quizPracticeHref}>Luyện quiz ngữ pháp</a>
            <a className="av-button av-button-secondary" href="/course/assigned">← Lớp của tôi</a>
          </div>
        </div>
      )}
    </section>
  </main>;
}
