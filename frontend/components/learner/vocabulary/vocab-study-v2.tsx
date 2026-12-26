'use client';

// v2 of /vocabulary/study/[sessionId] (sheets BaiTapTuVungNguPhap and
// TuVungHocVien frame 4). Saved answers, the tab draft and the retry of a lost
// save belong to `useVocabularyStudy`, shared with the old page, so a session
// left half way opens again at the same card.
import { Fragment, useEffect, useRef } from 'react';

import { useVocabularyStudy } from '@/app/(authed-vocabulary-hub)/vocabulary/study/[sessionId]/study';
import { InlineBold } from '@/components/learner/inline-bold';
import { ReviewVocabSaveButton } from '@/components/review-vocab-save';
import { Button } from '@/components/ui/button';
import { cx } from '@/components/ui/cx';
import { Notice } from '@/components/ui/notice';
import { ProgressBar } from '@/components/ui/progress-bar';
import { TextField } from '@/components/ui/text-field';
import { VocabularyAudioButton } from '@/components/vocabulary-audio-button';
import { VocabularyAccount, modeLabels, type VocabSession } from '@/components/vocabulary-workspace';
import { EXAM_TEXT_INPUT_PROPS, TELEX_WARNING_TEXT, hasVietnameseLetters } from '@/lib/exam-text-input';
import { SRS_RATINGS, srsRatingLabel } from '@/lib/learning-labels.mjs';

import { ListError, ListLoading, PracticeListFrame } from '../practice-list/practice-list';
import own from './vocab-hub-v2.module.css';
import { learnerMessage, useErrorFocus } from './use-error-focus';
import { VOCABULARY_PARENT, VocabSection } from './vocab-section';
import styles from './vocabulary-v2.module.css';

type Study = ReturnType<typeof useVocabularyStudy>;

const MAX_ANSWER = 200;
const setHref = (session: VocabSession) => `/vocabulary/sets/${session.set_id}`;
const telexHint = (value: string) => (hasVietnameseLetters(value) ? TELEX_WARNING_TEXT : undefined);

/** Focus follows the learner to the next step; the first step keeps the page's own focus. */
function useStepFocus<T extends HTMLElement>(step: string) {
  const target = useRef<T>(null);
  const shown = useRef(step);
  useEffect(() => {
    if (shown.current === step) return;
    shown.current = step;
    target.current?.focus();
  }, [step]);
  return target;
}

function Flashcard({ study }: { study: Study }) {
  const { item, index, flipped, setFlipped, lock, send } = study;
  const card = item?.card;
  const face = useStepFocus<HTMLButtonElement>(String(index));
  return (
    <div className={own.stage}>
      <button
        ref={face}
        type="button"
        className={own.card}
        aria-label={flipped ? 'Xem mặt từ' : 'Lật thẻ xem nghĩa'}
        // The ratings lock while a save is out; the card keeps the keyboard focus.
        aria-disabled={lock || undefined}
        onClick={() => { if (!lock) setFlipped((value) => !value); }}
      >
        {/* Each side is drawn whole: on a translated page React cannot take single text nodes out. */}
        {flipped ? (
          <Fragment key="meaning">
            <span className={own.cardMeaning}>{card?.gloss_vi || card?.definition_en || 'Chưa có nghĩa'}</span>
            {card?.example ? <span className={own.cardExample} lang="en"><InlineBold text={card.example} /></span> : null}
          </Fragment>
        ) : (
          <Fragment key="word">
            <span className={own.cardWord} lang="en">{card?.headword}</span>
            {card?.pronunciation ? <span className={own.cardNote}>{card.pronunciation}</span> : null}
            <span className={own.cardNote}>Bấm để lật thẻ</span>
          </Fragment>
        )}
      </button>
      <div className={cx(styles.actions, own.legacy)}>
        <VocabularyAudioButton url={card?.audio_headword} say={card?.headword} label="Nghe phát âm từ" className={own.listen}>Nghe từ</VocabularyAudioButton>
        {card?.example ? <VocabularyAudioButton url={card.audio_example} say={card.example} label="Nghe câu ví dụ" className={own.listen}>Nghe câu ví dụ</VocabularyAudioButton> : null}
      </div>
      <div role="group" aria-label="Bạn nhớ từ này tới đâu?" className={own.ratings}>
        {SRS_RATINGS.map((rating) => (
          <Button key={rating} variant="secondary" disabled={lock || !flipped} onClick={() => void send(rating)}>{srsRatingLabel(rating)}</Button>
        ))}
      </div>
      <p className={styles.note}>{flipped ? 'Bạn tự đánh giá để xếp lịch ôn. Đây không phải điểm kiểm tra.' : 'Lật thẻ rồi chọn mức nhớ của bạn.'}</p>
    </div>
  );
}

function TypedQuestion({ study, session }: { study: Study; session: VocabSession }) {
  const { item, index, inputs, input, feedback, busy, lock, send, next } = study;
  const box = useRef<HTMLDivElement>(null);
  const step = `${index}:${feedback ? 'result' : 'answer'}`;
  const shown = useRef(step);
  const value = inputs[index] || '';
  useEffect(() => {
    if (shown.current === step) return;
    shown.current = step;
    box.current?.querySelector<HTMLElement>(feedback ? '[data-result] button' : 'input')?.focus();
  }, [feedback, step]);
  return (
    <div ref={box} className={own.stage}>
      <form className={styles.form} onSubmit={(event) => { event.preventDefault(); void send(); }}>
        <div translate="no">
          <TextField
            {...EXAM_TEXT_INPUT_PROPS}
            label={`${index + 1}. ${item?.prompt ?? ''}`}
            hint={telexHint(value)}
            value={value}
            maxLength={MAX_ANSWER}
            disabled={lock || Boolean(feedback)}
            onChange={(text) => input(index, text)}
          />
        </div>
        {feedback ? null : (
          <Button type="submit" className={styles.submit} disabled={lock || !value.trim()}>{busy ? 'Đang lưu…' : 'Kiểm tra và lưu'}</Button>
        )}
      </form>
      <div role="status">
        {feedback ? (
          <div data-result className={cx(styles.result, feedback.correct ? styles.right : styles.wrong)}>
            <p className={styles.text}><strong>{feedback.correct ? 'Đúng.' : 'Chưa đúng.'}</strong> Đáp án: <strong lang="en">{feedback.expected}</strong></p>
            <p className={styles.actions}><Button onClick={next}>{session.completed ? 'Xem kết quả' : 'Câu tiếp theo'}</Button></p>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function Test({ study, session }: { study: Study; session: VocabSession }) {
  const { inputs, input, busy, lock, send } = study;
  const filled = session.items.filter((_, index) => inputs[index]?.trim()).length;
  return (
    <VocabSection title="Trả lời các câu sau" count={`Đã điền ${filled} trên ${session.items.length} câu`} note="Gõ từ tiếng Anh ứng với mỗi nghĩa. Nộp một lần rồi mới xem đáp án.">
      <form className={styles.form} onSubmit={(event) => { event.preventDefault(); void send(); }}>
        {session.items.map((item, index) => (
          <div key={item.card_id} translate="no">
            <TextField
              {...EXAM_TEXT_INPUT_PROPS}
              label={`${index + 1}. ${item.prompt}`}
              hint={telexHint(inputs[index] || '')}
              value={inputs[index] || ''}
              maxLength={MAX_ANSWER}
              disabled={lock}
              onChange={(text) => input(index, text)}
            />
          </div>
        ))}
        <Button type="submit" className={styles.submit} disabled={lock}>{busy ? 'Đang nộp…' : 'Nộp bài kiểm tra'}</Button>
      </form>
    </VocabSection>
  );
}

function resultLine(session: VocabSession): string {
  if (session.mode !== 'flashcards') return `Đúng ${session.correct ?? 0} trên ${session.items.length} câu`;
  const counts = [...SRS_RATINGS].reverse()
    .map((rating) => ({ rating, count: session.answers.filter((answer) => answer.rating === rating).length }))
    .filter(({ count }) => count);
  return [`Bạn đã ôn ${session.items.length} thẻ`, ...counts.map(({ rating, count }) => `${srsRatingLabel(rating)} ${count}`)].join(' · ');
}

function Summary({ study, session }: { study: Study; session: VocabSession }) {
  const { wrongEntries, wrongCardIds, vocabBank, busy, lock, startWrongReview } = study;
  const cards = session.mode === 'flashcards';
  const top = useRef<HTMLDivElement>(null);
  // The last answer's button is gone; a session opened already finished keeps the page's focus.
  useEffect(() => { if (document.activeElement === document.body) top.current?.focus({ preventScroll: true }); }, []);
  return (
    <>
      <div ref={top} tabIndex={-1} className={own.swap}>
        <VocabSection title="Đã xong phiên học">
          <p role="status" className={own.score}>{resultLine(session)}</p>
          <p className={styles.note}>Kết quả đã lưu, mở lại vẫn như lúc này.</p>
          <div className={styles.actions}>
            {wrongCardIds.length ? (
              <Button disabled={lock} onClick={() => void startWrongReview()}>
                {busy ? 'Đang mở phiên…' : cards ? `Ôn lại ${wrongCardIds.length} thẻ chưa nhớ` : `Luyện ${wrongCardIds.length} từ sai`}
              </Button>
            ) : null}
            <Button variant={wrongCardIds.length ? 'secondary' : 'primary'} href={setHref(session)}>Chọn cách học khác</Button>
            <Button variant="secondary" href={VOCABULARY_PARENT.href}>Về Từ vựng</Button>
          </div>
        </VocabSection>
      </div>
      {wrongEntries.length ? (
        <VocabSection title={cards ? 'Thẻ chưa nhớ' : 'Từ trả lời sai'} count={`${wrongEntries.length} từ`}>
          <ul className={own.words}>
            {wrongEntries.map((entry) => (
              <li key={`${entry.index}:${entry.cardId || entry.headword}`} className={own.word}>
                <p className={own.headword}><strong lang="en">{entry.headword}</strong></p>
                <div>
                  <p className={styles.text}>{entry.definitionVi || session.items[entry.index]?.prompt}</p>
                  {entry.example ? <p className={styles.note} lang="en"><InlineBold text={entry.example} /></p> : null}
                </div>
                <p className={styles.note}>{cards ? null : <>Bạn trả lời: {entry.yourAnswer || 'bỏ trống'}</>}</p>
                <div className={cx(own.wordActions, own.legacy)}>
                  <ReviewVocabSaveButton
                    bank={vocabBank}
                    entry={{ raw: entry.headword, headword: entry.headword, definitionVi: entry.definitionVi }}
                    contextSentence={entry.example}
                  />
                </div>
              </li>
            ))}
          </ul>
        </VocabSection>
      ) : null}
    </>
  );
}

function Saved({ session }: { session: VocabSession }) {
  if (!session.answers.length) return null;
  return (
    <details className={styles.details}>
      <summary>Xem {session.answers.length} {session.mode === 'flashcards' ? 'thẻ' : 'câu'} đã lưu</summary>
      <ol className={own.saved}>
        {session.answers.map((answer) => (
          <li key={answer.index} value={answer.index + 1}>
            <strong lang="en">{answer.expected}</strong>{' '}
            {answer.rating
              ? `· ${srsRatingLabel(answer.rating)}`
              : `· ${answer.correct ? 'Đúng' : 'Chưa đúng'} · bạn trả lời: ${answer.answer || 'bỏ trống'}`}
          </li>
        ))}
      </ol>
    </details>
  );
}

function StudyPage({ sessionId, account }: { sessionId: string; account: string }) {
  const study = useVocabularyStudy(sessionId, account);
  const { resource, session, error, busy, retry, isCompletedSummary, item, index } = study;
  const errorBox = useErrorFocus(error);
  const unit = session?.mode === 'flashcards' ? 'thẻ' : 'câu';
  return (
    <PracticeListFrame
      title={session?.title ?? 'Phiên học từ vựng'}
      lede={session ? modeLabels[session.mode] : 'Câu trả lời được lưu sau mỗi bước.'}
      parents={[VOCABULARY_PARENT, ...(session ? [{ label: 'Bộ từ', href: setHref(session) }] : [])]}
      path={`/vocabulary/study/${encodeURIComponent(sessionId)}`}
    >
      {resource.error ? <ListError title="Chưa tải được phiên học." onRetry={resource.retry} /> : null}
      {!session && !resource.error ? <ListLoading title="Đang tải phiên học" /> : null}
      {session ? (
        <div className={styles.sections}>
          {error ? (
            <div ref={errorBox} tabIndex={-1} className={own.swap}>
              <Notice kind="error" live="alert" title={isCompletedSummary ? 'Chưa mở được phiên học.' : 'Chưa lưu được.'} action={<Button variant="secondary" size="sm" disabled={busy} onClick={() => void retry()}>{isCompletedSummary ? 'Thử lại' : 'Lưu lại'}</Button>}>
                {learnerMessage(error)}{isCompletedSummary ? null : ' Câu trả lời của bạn vẫn còn trên máy.'}
              </Notice>
            </div>
          ) : null}
          {isCompletedSummary ? <Summary study={study} session={session} /> : null}
          {!isCompletedSummary && session.mode === 'test' ? <Test study={study} session={session} /> : null}
          {!isCompletedSummary && session.mode !== 'test' && item ? (
            <VocabSection title={`${session.mode === 'flashcards' ? 'Thẻ' : 'Câu'} ${index + 1} trên ${session.items.length}`}>
              <ProgressBar label="Đã lưu" value={session.answers.length} total={session.items.length} unit={unit} />
              {session.mode === 'flashcards' ? <Flashcard study={study} /> : <TypedQuestion study={study} session={session} />}
            </VocabSection>
          ) : null}
          <Saved session={session} />
        </div>
      ) : null}
    </PracticeListFrame>
  );
}

export function VocabStudyV2({ sessionId }: { sessionId: string }) {
  return <VocabularyAccount>{(account) => <StudyPage key={`${account}:${sessionId}`} sessionId={sessionId} account={account} />}</VocabularyAccount>;
}
