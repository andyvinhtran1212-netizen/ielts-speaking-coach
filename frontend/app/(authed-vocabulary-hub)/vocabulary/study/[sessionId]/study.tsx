'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Fragment, useEffect, useRef, useState } from 'react';
import { getBrowserJsonAt, postBrowserJsonAt } from '@/lib/browser-api';
import { useReviewVocabBank } from '@/lib/use-review-vocab-bank';
import { InlineBold } from '@/components/learner/inline-bold';
import { ReviewVocabSaveButton } from '@/components/review-vocab-save';
import { VocabularyAudioButton } from '@/components/vocabulary-audio-button';
import { VocabularyAccount, VocabularyNav, useVocabularyResource, useAlive, VocabError, modeLabels, messageOf } from '@/components/vocabulary-workspace';
import { SRS_RATINGS, srsRatingLabel } from '@/lib/learning-labels.mjs';
import { EXAM_TEXT_INPUT_PROPS, hasVietnameseLetters, TELEX_WARNING_TEXT } from '@/lib/exam-text-input';
import type { components } from '@/types/api';
type AnswerRequest = components['schemas']['StudyAnswer'];
type TestRequest = components['schemas']['TestSubmit'];
/** What the learner sends, before it gets its client ID. */
type AnswerBody = Omit<AnswerRequest, 'client_id'> | Omit<TestRequest, 'client_id'>;
type SessionStartRequest = components['schemas']['SessionStart'];

type WrongEntry = {
  index: number;
  cardId: string;
  headword: string;
  definitionVi: string | null;
  example: string | null;
  yourAnswer: string;
};

function sameAnswer(request: AnswerRequest | TestRequest, body: AnswerBody) {
  if ('answers' in request || 'answers' in body) {
    return 'answers' in request && 'answers' in body
      && request.answers.length === body.answers.length && request.answers.every((answer, i) => answer === body.answers[i]);
  }
  return request.index === body.index && request.answer === body.answer && (request.rating ?? null) === (body.rating ?? null);
}

function collectWrongEntries(session: components['schemas']['SessionOut'] | null): WrongEntry[] {
  if (!session?.completed) return [];
  const entries: WrongEntry[] = [];
  for (const ans of session.answers) {
    const missed = session.mode === 'flashcards' ? ans.rating === 'again' : ans.correct === false;
    if (!missed) continue;
    const item = session.items[ans.index];
    const card = item?.card;
    const headword = card?.headword?.trim() || ans.expected.trim();
    if (!headword) continue;
    entries.push({
      index: ans.index,
      cardId: item?.card_id ?? '',
      headword,
      definitionVi: card?.gloss_vi?.trim() || card?.definition_en?.trim() || null,
      example: card?.example?.trim() || null,
      yourAnswer: ans.answer,
    });
  }
  return entries;
}

export function VocabularyStudy({ sessionId }: { sessionId: string }) {
  return <VocabularyAccount>{key => <Study key={`${key}:${sessionId}`} sessionId={sessionId} account={key} />}</VocabularyAccount>;
}

/** One study session: saved answers, the tab draft and lost acknowledgements; shared by both trees. */
export function useVocabularyStudy(sessionId: string, account: string) {
  const router = useRouter();
  const resource = useVocabularyResource('/api/vocabulary-sets/sessions/{session_id}', `/api/vocabulary-sets/sessions/${encodeURIComponent(sessionId)}`);
  const session = resource.data;
  const [flipped, setFlipped] = useState(false);
  const [inputs, setInputs] = useState<Record<number, string>>({});
  const [feedbackIndex, setFeedbackIndex] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<AnswerRequest | TestRequest | null>(null);
  const pendingWrongReview = useRef<SessionStartRequest | null>(null);
  const refreshAfterConflict = useRef(false);
  const alive = useAlive();
  const isCompletedSummary = Boolean(session?.completed && feedbackIndex === null);
  const wrongEntries = isCompletedSummary ? collectWrongEntries(session) : [];
  const wrongCardIds = Array.from(new Set(wrongEntries.map(w => w.cardId).filter(Boolean)));
  const vocabBank = useReviewVocabBank(isCompletedSummary && wrongEntries.length > 0, account);
  const key = `vocab-study:${account}:${sessionId}`;
  useEffect(() => {
    try { const value = JSON.parse(sessionStorage.getItem(key) || '{}'); setInputs(value.inputs || {}); pending.current = value.pending || null; } catch { /* not canonical */ }
  }, [key]);
  useEffect(() => {
    if (!session || !pending.current) return;
    const request = pending.current;
    // Reload reconciles a lost ACK with canonical accepted work before sending
    // a new answer. Never replace newer session state with an older receipt.
    const accepted = 'answers' in request ? session.completed : session.answers.some(a => a.index === request.index);
    if (accepted) {
      pending.current = null;
      try { sessionStorage.setItem(key, JSON.stringify({ inputs, pending: null })); } catch {}
    }
  }, [session, key, inputs]);
  function remember(next: Record<number, string>, request = pending.current) {
    try { sessionStorage.setItem(key, JSON.stringify({ inputs: next, pending: request })); } catch { /* server ACK remains authoritative */ }
  }
  function input(index: number, value: string) { const next = { ...inputs, [index]: value }; setInputs(next); remember(next); }
  async function send(rating?: AnswerRequest['rating']) {
    if (!session || busy) return;
    const body: AnswerBody = session.mode === 'test'
      ? { answers: session.items.map((_, i) => inputs[i] || '') }
      : { index: session.answers.length, answer: inputs[session.answers.length] || '', rating: rating || null };
    // A request kept from before a reload is sent again only for the same answer. An edited one
    // needs its own client ID: the server refuses a known ID with different content.
    const kept = pending.current;
    await post(kept && sameAnswer(kept, body) ? kept : { client_id: crypto.randomUUID(), ...body });
  }
  async function post(request: AnswerRequest | TestRequest) {
    if (!session || busy) return;
    setBusy(true); setError('');
    try {
      pending.current = request;
      remember(inputs, request);
      const result = 'answers' in request
        ? await postBrowserJsonAt('/api/vocabulary-sets/sessions/{session_id}/submit', `/api/vocabulary-sets/sessions/${sessionId}/submit`, request)
        : await postBrowserJsonAt('/api/vocabulary-sets/sessions/{session_id}/answers', `/api/vocabulary-sets/sessions/${sessionId}/answers`, request);
      if (!alive.current) return;
      resource.setData(result); pending.current = null; remember(inputs, null); setFlipped(false);
      if (session.mode !== 'test' && session.mode !== 'flashcards' && 'index' in request) setFeedbackIndex(request.index);
    } catch (e) {
      if (alive.current) {
        refreshAfterConflict.current = typeof e === 'object' && e !== null && 'status' in e && e.status === 409;
        setError(messageOf(e));
      }
    }
    finally { if (alive.current) setBusy(false); }
  }
  async function startWrongReview() {
    if (!session || busy || wrongCardIds.length === 0) return;
    setBusy(true); setError('');
    try {
      const reviewMode = session.mode === 'test' ? 'learn' : session.mode;
      const request = (pendingWrongReview.current ||= {
        client_id: crypto.randomUUID(),
        mode: reviewMode,
        review_only: false,
        card_ids: wrongCardIds,
      });
      const nextSession = await postBrowserJsonAt(
        '/api/vocabulary-sets/{set_id}/sessions',
        `/api/vocabulary-sets/${encodeURIComponent(session.set_id)}/sessions`,
        request,
      );
      if (!alive.current) return;
      pendingWrongReview.current = null;
      router.push(`/vocabulary/study/${nextSession.id}`);
    } catch (e) {
      if (alive.current) setError(messageOf(e));
    } finally {
      if (alive.current) setBusy(false);
    }
  }
  async function retry() {
    if (busy) return;
    if (pendingWrongReview.current) { void startWrongReview(); return; }
    if (!refreshAfterConflict.current) {
      // The kept request as it was: rebuilding it here would lose the rating of a card.
      if (pending.current) void post(pending.current);
      return;
    }
    setBusy(true);
    try {
      const canonical = await getBrowserJsonAt('/api/vocabulary-sets/sessions/{session_id}', `/api/vocabulary-sets/sessions/${encodeURIComponent(sessionId)}`);
      if (!alive.current) return;
      const request = pending.current;
      const accepted = request && ('answers' in request ? canonical.completed : canonical.answers.some(a => a.index === request.index));
      resource.setData(canonical);
      refreshAfterConflict.current = false;
      if (accepted) {
        pending.current = null; remember(inputs, null); setFeedbackIndex(null); setFlipped(false); setError('');
      } else {
        // Preserve the original client ID when the server has not accepted it.
        setError('Phiên chưa ghi yêu cầu này. Thử lại để lưu cùng yêu cầu.');
      }
    } catch (e) { if (alive.current) setError(messageOf(e)); }
    finally { if (alive.current) setBusy(false); }
  }
  const feedback = session?.answers.find(a => a.index === feedbackIndex);
  const index = feedbackIndex ?? session?.answers.length ?? 0;
  const item = session?.items[index];
  const lock = busy || !!error;
  const next = () => { setFeedbackIndex(null); setFlipped(false); };
  return {
    resource, session, flipped, setFlipped, inputs, input, busy, error, lock, send, retry, startWrongReview,
    isCompletedSummary, wrongEntries, wrongCardIds, vocabBank, feedback, index, item, next,
  };
}

function Study({ sessionId, account }: { sessionId: string; account: string }) {
  const {
    resource, session, flipped, setFlipped, inputs, input, busy, error, lock, send, retry, startWrongReview,
    isCompletedSummary, wrongEntries, wrongCardIds, vocabBank, feedback, index, item, next,
  } = useVocabularyStudy(sessionId, account);
  return <main className="vs-workspace"><VocabularyNav active="sets" /><div className="vs-player">
    {resource.error ? <VocabError message={resource.error} retry={resource.retry} /> : !session ? <p role="status">Đang tải phiên học…</p> : <>
      <Link href={`/vocabulary/sets/${session.set_id}`}>← Trở về bộ từ</Link><header className="vs-section"><p className="vs-eyebrow">{modeLabels[session.mode]} · bản {session.revision}</p><h1>{session.title}</h1><p className="vs-meta">Đã lưu {session.answers.length}/{session.items.length} {session.mode === 'flashcards' ? 'thẻ' : 'câu'}</p></header>
      {error && <VocabError message={error} retry={() => void retry()} />}
      {isCompletedSummary ? <>
        <section className="vs-hero" role="status">
          <h2>Phiên học đã hoàn tất</h2>
          <p>{session.mode === 'flashcards' ? `${session.items.length} thẻ đã tự đánh giá; mức độ nhớ tách riêng với kết quả trả lời.` : `${session.correct}/${session.items.length} câu đúng. Kết quả đã lưu vào tài khoản.`}</p>
          <div className="vs-actions">
            {wrongCardIds.length > 0 && <button type="button" className="av-button-primary" disabled={lock} onClick={() => void startWrongReview()}>{busy ? 'Đang mở phiên…' : 'Ôn lại từ sai'}</button>}
            <Link className={wrongCardIds.length > 0 ? 'av-button' : 'av-button av-button-primary'} href={`/vocabulary/sets/${session.set_id}`}>Chọn cách học tiếp</Link>
            <Link className="av-button" href="/vocabulary/hub?view=sets">Về bộ từ</Link>
          </div>
        </section>
        {wrongEntries.length > 0 && <section className="vs-panel" aria-labelledby="vs-wrong-words">
          <h3 id="vs-wrong-words">{session.mode === 'flashcards' ? `Thẻ cần ôn lại (${wrongEntries.length})` : `Từ cần ôn lại (${wrongEntries.length})`}</h3>
          <ul className="vs-card-list">
            {wrongEntries.map(entry => <li key={`${entry.index}:${entry.cardId || entry.headword}`}>
              <div className="vs-word">
                <strong>{entry.headword}</strong>
                {entry.definitionVi && <p>{entry.definitionVi}</p>}
                {session.mode !== 'flashcards' && <p className="vs-meta">Bạn trả lời: {entry.yourAnswer || '(bỏ trống)'}</p>}
                {entry.example && <p className="vs-meta"><InlineBold text={entry.example} /></p>}
              </div>
              <ReviewVocabSaveButton
                bank={vocabBank}
                entry={{ raw: entry.headword, headword: entry.headword, definitionVi: entry.definitionVi }}
                contextSentence={entry.example}
              />
            </li>)}
          </ul>
        </section>}
      </> : session.mode === 'test' ? <form onSubmit={e => { e.preventDefault(); void send(); }} className="vs-panel"><h2>Trả lời các câu sau</h2><p className="vs-meta">Nhập từ tiếng Anh tương ứng. Nộp toàn bộ để nhận đáp án và kết quả.</p>{session.items.map((q, i) => <Fragment key={q.card_id}><label><span translate="no">{i + 1}. {q.prompt}</span><input {...EXAM_TEXT_INPUT_PROPS} value={inputs[i] || ''} onChange={e => input(i, e.target.value)} maxLength={200} disabled={lock} /></label><p className="lr-telex-hint" role="status">{hasVietnameseLetters(inputs[i] || '') ? TELEX_WARNING_TEXT : ''}</p></Fragment>)}<button type="submit" className="av-button-primary" disabled={lock}>{busy ? 'Đang lưu bài…' : 'Nộp bài kiểm tra'}</button></form> : item && <section aria-label={`Câu ${index + 1}`}>
        {session.mode === 'flashcards' ? <>
          <button type="button" className="vs-flip" aria-label={flipped ? 'Xem mặt từ' : 'Lật thẻ xem nghĩa'} onClick={() => setFlipped(v => !v)} disabled={lock}>
            {/* Each side is drawn whole: on a translated page React cannot take single text nodes out. */}
            {flipped ? <Fragment key="meaning"><strong>{item.card?.gloss_vi || item.card?.definition_en || 'Chưa có nghĩa'}</strong>{item.card?.example && <span><InlineBold text={item.card.example} /></span>}</Fragment> : <Fragment key="word"><strong>{item.card?.headword}</strong><span>{item.card?.pronunciation}</span><span className="vs-meta">Nhấn để lật thẻ</span></Fragment>}
          </button>
          <div className="vs-actions">
            <VocabularyAudioButton url={item.card?.audio_headword} say={item.card?.headword} label="Nghe phát âm từ" className="av-button">Nghe từ</VocabularyAudioButton>
            {item.card?.example && <VocabularyAudioButton url={item.card.audio_example} say={item.card.example} label="Nghe câu ví dụ" className="av-button">Nghe câu ví dụ</VocabularyAudioButton>}
          </div>
          <p className="vs-meta">Tự đánh giá để lưu lịch ôn. Đây không phải điểm kiểm tra.</p><div className="vs-actions">{SRS_RATINGS.map((rating) => <button key={rating} disabled={lock || !flipped} onClick={() => void send(rating)}>{srsRatingLabel(rating)}</button>)}</div>
        </> : <form className="vs-panel" onSubmit={e => { e.preventDefault(); void send(); }}><label>{/* Keyed by question: a translated page replaces the text nodes React would update. */}<span key={index} translate="no">{index + 1}. {item.prompt}</span><input {...EXAM_TEXT_INPUT_PROPS} autoFocus value={inputs[index] || ''} onChange={e => input(index, e.target.value)} disabled={lock || !!feedback} maxLength={200} /></label><p className="lr-telex-hint" role="status">{hasVietnameseLetters(inputs[index] || '') ? TELEX_WARNING_TEXT : ''}</p>{!feedback && <button type="submit" className="av-button-primary" disabled={lock || !inputs[index]?.trim()}>{busy ? 'Đang lưu…' : 'Kiểm tra và lưu'}</button>}</form>}
        {feedback && <div className="vs-feedback" role="status"><strong>{feedback.correct ? 'Đúng' : 'Chưa đúng'}</strong><p>Đáp án: {feedback.expected}</p><button className="av-button-primary" onClick={next}>{session.completed ? 'Xem kết quả' : 'Câu tiếp theo'}</button></div>}
      </section>}
      {session.answers.length > 0 && <details className="vs-section"><summary>Các câu/thẻ đã lưu ({session.answers.length})</summary><ul className="vs-card-list">{session.answers.map(a => <li key={a.index}><div><strong>{a.index + 1}. {a.expected}</strong><p className="vs-meta">{a.rating ? `Tự đánh giá: ${srsRatingLabel(a.rating)}` : `${a.correct ? 'Đúng' : 'Chưa đúng'} · câu trả lời: ${a.answer || '(bỏ trống)'}`}</p></div></li>)}</ul></details>}
    </>}
  </div></main>;
}
