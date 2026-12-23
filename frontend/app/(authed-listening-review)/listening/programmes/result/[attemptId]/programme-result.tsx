'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'next/navigation';

import { useAuth } from '@/lib/auth/auth-provider';
import type { AuthStatus } from '@/lib/auth/auth-provider';
import { useReviewV2 } from '@/components/review-v2/review-v2-context';
import { ReviewV2Head } from '@/components/review-v2/review-v2-head';
import { ListeningSourceExplanation } from '@/components/listening-source-explanation';
import { displaySourceAnswer, displaySourceReferenceAnswer } from '@/lib/listening-source-responses.mjs';
import { programmeLibraryPath } from '@/lib/listening-programme-navigation.mjs';
import type { ListeningSourceExplanationWire, ListeningSourceResponseFieldWire } from '@/lib/listening-source-collection-api';
import { listeningProgrammeFormHref, listeningProgrammeReturnHref } from '@/lib/listening-library-context.mjs';
import { createProgrammeReplayController } from '@/lib/listening-programme-replay.mjs';
import { canRetryProgrammeForm, programmeResultNotice } from '@/lib/listening-programme-result-model.mjs';
import type { ListeningProgrammeReviewWire } from '@/lib/listening-programmes-api';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

interface ReviewItem { qNum: number; state: string; correct: boolean | null; userAnswer: string; firstAnswer: string | null; expected: string | string[]; prompt: string; responseType: string; fields: ListeningSourceResponseFieldWire[]; audioWindow?: { start?: number; end?: number }; solution: Record<string, unknown>; selfReview: Record<string, unknown>; sourceLabel?: string; explanation?: ListeningSourceExplanationWire; reviewStatus?: string; provenance?: string; audioGranularity?: string }
interface Result { title: string; programmeId: string; formId: string; lessonId: string; audioUrl: string; audioGranularity: string; replayPolicy: string; assisted: boolean; summary: Record<string, number>; review: ReviewItem[]; transcripts: Record<string, Array<Record<string, unknown>>> }
type ErrorKind = 'retry' | 'missing' | 'blocked' | 'not-programme';
type State = { status: 'loading' } | { status: 'error'; kind: ErrorKind } | { status: 'ready'; result: Result };
class ResultError extends Error { constructor(readonly kind: ErrorKind) { super(kind); } }
/** D-440: 404/422 = no such attempt; 403/409 = not viewable yet; anything else (network, 5xx, no status) can be retried. */
function resultErrorKind(error: unknown): ErrorKind {
  if (error instanceof ResultError) return error.kind;
  const code = Number((error as { status?: unknown } | null)?.status);
  if (code === 404 || code === 422) return 'missing';
  if (code === 403 || code === 409) return 'blocked';
  return 'retry';
}
function row(value: unknown): Record<string, unknown> { return value && typeof value === 'object' ? value as Record<string, unknown> : {}; }
function list(value: unknown): string[] { return Array.isArray(value) ? value.map(String).filter(Boolean) : []; }

const LISTENING_BACK = { href: '/listening', label: '← Trang Luyện nghe' };

/** Item 491: a state without data in the new tree (LearnerShell owns <main>). */
function ProgrammeResultState({ role, message, children }: { role: 'status' | 'alert'; message: string; children?: ReactNode }) {
  return <>
    <ReviewV2Head skill="Listening" skillHref="/listening" page="Phiếu kết quả" title={null} back={LISTENING_BACK} />
    <div className="rv-state" role={role}><p>{message}</p>{children ? <div className="rv-state__actions">{children}</div> : null}</div>
  </>;
}

export function ProgrammeResult({ attemptId }: { attemptId: string }) {
  const { status, user } = useAuth();
  return <ProgrammeResultView key={JSON.stringify([status, user?.id ?? null, attemptId])} attemptId={attemptId} status={status} userId={user?.id ?? null} />;
}

function ProgrammeResultView({ attemptId, status, userId }: { attemptId: string; status: AuthStatus; userId: string | null }) {
  const params = useSearchParams();
  const v2 = useReviewV2().enabled;
  const [state, setState] = useState<State>({ status: 'loading' }); const [retryToken, setRetryToken] = useState(0); const [audioError, setAudioError] = useState(''); const audio = useRef<HTMLAudioElement | null>(null);
  const audioSource = useRef(''); const mediaGeneration = useRef(0); const mounted = useRef(true);
  audioSource.current = state.status === 'ready' ? state.result.audioUrl : '';
  const replayController = useRef<ReturnType<typeof createProgrammeReplayController> | null>(null);
  if (!replayController.current) replayController.current = createProgrammeReplayController(() => audio.current);
  const bindAudio = useCallback((element: HTMLAudioElement | null) => {
    const previous = audio.current;
    if (previous === element) return;
    mediaGeneration.current += 1;
    if (previous) {
      replayController.current?.dispose();
      previous.pause();
      previous.removeAttribute('src');
      previous.load();
    }
    audio.current = element;
    // React may detach and reattach the same ref in Strict Mode.
    if (element && audioSource.current && element.getAttribute('src') !== audioSource.current) element.setAttribute('src', audioSource.current);
  }, []);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; replayController.current?.dispose(); }; }, []);
  useEffect(() => {
    if (status === 'signed-out') window.location.replace('/login');
    if (status !== 'signed-in' || !userId) return;
    const controller = new AbortController(); let active = true;
    (async () => {
      const ready = await whenGlobalReady(() => !!window.api?.getWith, 'window.api (programme result)'); if (!ready || !active) throw new ResultError('retry');
      const payload = row(await window.api.getWith<ListeningProgrammeReviewWire>(`/api/listening/tests/attempts/${encodeURIComponent(attemptId)}/review`, undefined, { signal: controller.signal }));
      const policy = payload.scoring_policy;
      if (typeof policy === 'string' && policy && policy !== 'report_only') throw new ResultError('not-programme');
      if (policy !== 'report_only') throw new ResultError('blocked');
      const review = (Array.isArray(payload.review) ? payload.review : []).map((value) => { const item = row(value); return { qNum: Number(item.q_num), state: String(item.state || (item.correct == null ? 'unscored' : 'checked')), correct: typeof item.correct === 'boolean' ? item.correct : null, userAnswer: String(item.user_answer || ''), firstAnswer: item.first_answer == null ? null : String(item.first_answer), expected: item.expected as string | string[], prompt: String(item.prompt || ''), responseType: String(item.question_type || ''), fields: Array.isArray(item.fields) ? item.fields as ListeningSourceResponseFieldWire[] : [], audioWindow: row(item.audio_window) as ReviewItem['audioWindow'], solution: row(item.solution), selfReview: row(item.self_review), sourceLabel: item.source_display_number ? String(item.source_display_number) : undefined, explanation: item.explanation ? item.explanation as ListeningSourceExplanationWire : undefined, reviewStatus: item.review_status ? String(item.review_status) : undefined, provenance: item.answer_provenance ? String(item.answer_provenance) : undefined, audioGranularity: item.audio_granularity ? String(item.audio_granularity) : undefined }; });
      const summaryRaw = row(payload.result_summary); const summary: Record<string, number> = {}; for (const [key, value] of Object.entries(summaryRaw)) summary[key] = Number(value || 0);
      if (active) setState({ status: 'ready', result: { title: String(payload.title || 'Kết quả luyện nghe'), programmeId: String(payload.programme_id || ''), formId: String(payload.form_id || ''), lessonId: String(payload.listening_lesson_id || ''), audioUrl: String(payload.audio_url || ''), audioGranularity: String(payload.audio_granularity || ''), replayPolicy: String(payload.replay_policy || ''), assisted: payload.assisted === true, summary, review, transcripts: row(payload.controlled_transcripts) as Result['transcripts'] } });
    })().catch((error: unknown) => { if (active && !(error instanceof DOMException && error.name === 'AbortError')) setState({ status: 'error', kind: resultErrorKind(error) }); });
    return () => { active = false; controller.abort(); };
  }, [attemptId, retryToken, status, userId]);
  function replay(item: ReviewItem) {
    setAudioError('');
    const generation = mediaGeneration.current;
    replayController.current?.dispose();
    const controller = createProgrammeReplayController(() => audio.current);
    replayController.current = controller;
    void controller.replay(item.audioWindow).then((started) => {
      if (mounted.current && generation === mediaGeneration.current && replayController.current === controller && !started) setAudioError('Không phát được đoạn nghe. Bạn có thể thử lại.');
    });
  }
  if (v2 && state.status === 'loading') return <ProgrammeResultState role="status" message="Đang tải phần tự đối chiếu…" />;
  if (state.status === 'loading') return <main className="programme-result programme-result-state" role="status">Đang tải phần tự đối chiếu…</main>;
  if (state.status === 'error') {
    const home = <a href="/listening">Về trang Luyện nghe</a>;
    const reload = () => { setState({ status: 'loading' }); setRetryToken((value) => value + 1); };
    if (v2) {
      if (state.kind === 'missing') return <ProgrammeResultState role="alert" message="Không tìm thấy kết quả này." />;
      if (state.kind === 'blocked') return <ProgrammeResultState role="alert" message="Kết quả chưa xem được lúc này."><button type="button" onClick={reload}>Thử lại</button></ProgrammeResultState>;
      if (state.kind === 'not-programme') return <ProgrammeResultState role="alert" message="Kết quả này thuộc bài nghe thường."><a href={`/listening/review?attempt_id=${encodeURIComponent(attemptId)}`}>Xem chữa bài</a></ProgrammeResultState>;
      return <ProgrammeResultState role="alert" message="Không tải được kết quả."><button type="button" onClick={reload}>Thử lại</button></ProgrammeResultState>;
    }
    if (state.kind === 'missing') return <main className="programme-result programme-result-state is-error" role="alert"><p>Không tìm thấy kết quả này.</p>{home}</main>;
    if (state.kind === 'blocked') return <main className="programme-result programme-result-state is-error" role="alert"><p>Kết quả chưa xem được lúc này.</p>{home}</main>;
    if (state.kind === 'not-programme') return <main className="programme-result programme-result-state is-error" role="alert"><p>Kết quả này thuộc bài nghe thường.</p><a href={`/listening/review?attempt_id=${encodeURIComponent(attemptId)}`}>Xem chữa bài</a></main>;
    return <main className="programme-result programme-result-state is-error" role="alert"><p>Không tải được kết quả.</p><button type="button" onClick={reload}>Thử lại</button>{home}</main>;
  }
  const { result } = state; const summary = result.summary;
  // A count is shown only when something was counted: never "0/0" (FR-02-005).
  const itemTotal = summary.item_count || result.review.length; const checkedCount = summary.checked_count || 0;
  const allSelfReview = result.review.length > 0 && result.review.every((item) => item.state === 'unscored');
  const wholeDayReplay = result.programmeId === 'ielts-80-days-listening' && result.replayPolicy === 'allowed' && result.audioGranularity === 'whole_day' && !!result.audioUrl;
  const libraryPath = result.programmeId === 'ielts-80-days-listening'
    ? programmeLibraryPath(result.programmeId)
    : listeningProgrammeReturnHref(result.programmeId, params || undefined);
  const retryHref = canRetryProgrammeForm({ assisted: result.assisted, programmeId: result.programmeId, formId: result.formId })
    ? listeningProgrammeFormHref(result.programmeId, result.formId, params || undefined)
    : null;
  // The new tree sits inside LearnerShell, which owns the page's <main>.
  const MainTag = v2 ? 'div' : 'main';
  const notice = programmeResultNotice({ assisted: result.assisted, checkedCount, programmeId: result.programmeId });
  return <MainTag className="programme-result">
    {v2 ? <>
      <ReviewV2Head
        skill="Listening"
        skillHref="/listening"
        page="Phiếu kết quả"
        title={result.title}
        back={{ href: libraryPath, label: '← Thư viện chương trình' }}
      />
      <section className="rv-result" aria-label="Tóm tắt kết quả">
        <div>
          <p className="rv-result__label">{result.assisted ? 'Hoàn thành có hỗ trợ' : 'Kết quả'}</p>
          <p className="rv-result__score">{checkedCount > 0
            ? `Đúng ${summary.correct_count || 0} trên ${checkedCount} câu`
            : allSelfReview || !itemTotal ? 'Tự đối chiếu' : `Hoàn thành ${summary.completion_count || 0} trên ${itemTotal} câu`}</p>
        </div>
        <div className="rv-result__more">
          <p>{[
            itemTotal > 0 && (checkedCount > 0 || allSelfReview) ? `Hoàn thành ${summary.completion_count || 0}/${itemTotal} câu` : null,
            `tự đối chiếu ${summary.unscored_count || 0} câu`,
            `để trống ${summary.blank_count || 0} câu`,
            summary.technical_error_count ? `lỗi kỹ thuật ${summary.technical_error_count} câu` : null,
          ].filter(Boolean).join(' · ')}</p>
          <p>Đây không phải điểm IELTS. {notice}</p>
        </div>
      </section>
    </> : null}
    {result.programmeId === 'ielts-80-days-listening' ? <link rel="stylesheet" href="/css/listening-source-collection.css" /> : null}
    <audio ref={bindAudio} src={result.audioUrl} controls={wholeDayReplay} aria-label={wholeDayReplay ? 'Bản ghi gốc của buổi' : 'Audio bài luyện'} className={wholeDayReplay ? 'programme-result__whole-day-audio' : undefined} preload="metadata" onError={() => setAudioError('Không tải được audio. Hãy thử lại sau.')} />
    {wholeDayReplay ? <p className="programme-result__audio-note">Bản ghi gốc để đối chiếu; chưa có mốc nghe riêng từng câu hoặc phần.</p> : null}
    {audioError ? <p className="programme-result__audio-error" role="alert">{audioError}</p> : null}
    {v2 ? null : <>
    <header className="programme-result__hero"><p>{result.assisted ? 'Hoàn thành có hỗ trợ' : 'Tự đối chiếu sau bài luyện'}</p><h1>{result.title}</h1><div><a href={libraryPath}>← Thư viện chương trình</a>{itemTotal > 0 ? <span>Hoàn thành {summary.completion_count || 0}/{itemTotal} câu</span> : null}</div></header>
    <section className="programme-result__notice"><strong>Đây không phải điểm IELTS.</strong><span>{notice}</span></section>
    <section className="programme-result__summary" aria-label="Tóm tắt kết quả">{checkedCount > 0 ? <div><strong>{summary.correct_count || 0}/{checkedCount}</strong><span>{result.assisted ? 'Câu đúng trong bản cuối có hỗ trợ' : 'Câu được kiểm tra đúng'}</span></div> : allSelfReview ? <div><span>Bài này để bạn tự đối chiếu, không chấm đúng/sai tự động.</span></div> : null}<div><strong>{summary.unscored_count || 0}</strong><span>Câu tự đối chiếu</span></div><div><strong>{summary.blank_count || 0}</strong><span>Câu để trống</span></div>{summary.technical_error_count ? <div className="is-error"><strong>{summary.technical_error_count}</strong><span>Lỗi kỹ thuật</span></div> : null}</section>
    </>}
    <section className="programme-result__items"><h2>Đối chiếu từng câu</h2>{result.review.map((item) => { const references = item.responseType === 'multi_gap_completion' ? [displaySourceReferenceAnswer(item.explanation?.answer, item.fields)].filter(Boolean) : list(item.selfReview.reference_answers); const facts = list(item.selfReview.required_facts); const expected = item.responseType === 'multi_gap_completion' ? [] : Array.isArray(item.expected) ? item.expected : item.expected ? [String(item.expected)] : list(item.solution.expected); return <article className="programme-review-item" data-state={item.state} data-correct={v2 && item.state === 'checked' ? String(Boolean(item.correct)) : undefined} key={item.qNum}><header><span>{item.sourceLabel || item.qNum}</span><div><h3>{item.prompt}</h3><p>{item.state === 'checked' ? item.correct ? 'Đúng' : 'Chưa đúng' : item.state === 'unscored' ? 'Tự đối chiếu' : item.state === 'blank' ? 'Để trống' : 'Cần thử lại sau'}</p></div>{item.audioWindow?.start != null ? <button type="button" onClick={() => replay(item)}>▶ {item.audioGranularity === 'whole_day' ? 'Nghe toàn ngày' : item.audioGranularity === 'whole_part' ? 'Nghe lại phần này' : 'Nghe đoạn liên quan'}</button> : null}</header>{item.firstAnswer !== null ? <div className="programme-review-item__first"><span>Câu trả lời đầu trước đối chiếu</span><p>{displaySourceAnswer(item.firstAnswer, item.responseType, item.fields)}</p></div> : null}<div className="programme-review-item__answer"><span>{item.firstAnswer !== null ? 'Bản cuối sau khi sửa' : 'Câu trả lời của bạn'}</span><p>{displaySourceAnswer(item.userAnswer, item.responseType, item.fields)}</p></div>{!item.explanation && expected.length ? <div className="programme-review-item__reference"><span>Đáp án đối chiếu</span><p>{expected.join(' · ')}</p>{item.solution.rationale ? <small>{String(item.solution.rationale)}</small> : null}</div> : null}{!item.explanation && item.state === 'unscored' ? <div className="programme-review-item__reference"><span>Gợi ý tự kiểm tra</span>{references.length ? <p>{references.join(' · ')}</p> : null}{facts.length ? <ul>{facts.map((fact) => <li key={fact}>{fact}</li>)}</ul> : null}{item.selfReview.rationale ? <small>{String(item.selfReview.rationale)}</small> : null}</div> : null}{item.explanation ? <ListeningSourceExplanation explanation={item.explanation} reviewStatus={item.reviewStatus} provenance={item.provenance} fields={item.responseType === 'multi_gap_completion' ? item.fields : undefined} showSourceReferences={result.programmeId !== 'ielts-80-days-listening'} /> : null}</article>; })}</section>
    {result.programmeId !== 'ielts-80-days-listening' && Object.keys(result.transcripts).length ? <details className="programme-transcript"><summary>Transcript tham khảo sau khi nộp</summary>{Object.entries(result.transcripts).map(([id, segments], passage, passages) => <section key={id}>{passages.length > 1 ? <h3>{`Đoạn ${passage + 1}`}</h3> : null}{segments.map((segment, index) => <p key={`${id}-${index}`}><span>{segment.speaker_id ? `${String(segment.speaker_id)}: ` : ''}</span>{String(segment.text || '')}</p>)}</section>)}</details> : null}
    <section className="programme-result__next" aria-labelledby="programme-next-title">
      <div>
        {v2 ? null : <p className="programme-result__next-eyebrow">Bước tiếp theo</p>}
        <h2 id="programme-next-title">Làm gì tiếp</h2>
        {retryHref ? <p className="programme-result__next-note">Muốn có kết quả tự làm: nộp xong rồi mới bấm đối chiếu.</p> : null}
      </div>
      <div className="programme-result__next-actions">
        {retryHref ? <a className="programme-result__next-primary" href={retryHref}>Làm lại bài này <span aria-hidden="true">→</span></a> : null}
        <a className={retryHref ? 'programme-result__next-secondary' : 'programme-result__next-primary'} href={libraryPath}>Chọn bài khác <span aria-hidden="true">→</span></a>
        <a className="programme-result__next-secondary" href="/listening/skills">Luyện theo dạng câu hỏi</a>
        <a className="programme-result__next-secondary" href="/listening">Về trang Luyện nghe</a>
      </div>
    </section>
  </MainTag>;
}
