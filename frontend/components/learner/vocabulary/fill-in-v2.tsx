'use client';

// v2 of /vocabulary/fill-in (sheet BaiTapTuVungNguPhap: one question per
// screen, the result in words right after each answer). The session, its saves
// and its retry id come from the same hook as the old page.
import type { ReactNode } from 'react';

import {
  D1_RETURN_HREF, D1_START_KICKER, shortSessionNotice, useD1Exercise,
} from '@/app/(authed-d1-exercise)/vocabulary/fill-in/d1-exercise-player';
import { Button } from '@/components/ui/button';
import { cx } from '@/components/ui/cx';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { ProgressBar } from '@/components/ui/progress-bar';

import { ListLoading, PracticeListFrame } from '../practice-list/practice-list';
import { useFocusOnChange, VOCABULARY_PARENT, VocabSection } from './vocab-section';
import styles from './vocabulary-v2.module.css';

type D1 = ReturnType<typeof useD1Exercise>;

const backToVocabulary = <Button variant="secondary" href={D1_RETURN_HREF}>Về Từ vựng</Button>;

function saveLine({ reviewMode, attemptAck, busy }: D1): string {
  if (reviewMode) return 'Đây là lượt ôn tập, không ghi nhận thêm lượt làm.';
  if (attemptAck?.srsUpdated) {
    return attemptAck.srsRating === 'good' ? 'Đã ghi nhận vào lịch ôn tập.' : 'Đã điều chỉnh cho lần ôn tới.';
  }
  if (attemptAck) return 'Đã lưu bài.';
  return busy ? 'Đang lưu bài…' : '';
}

function Question({ d1 }: { d1: D1 }) {
  const { exercise, exercises, index, choice, answered, localCorrect, reviewMode, busy } = d1;
  const [before, ...after] = exercise.sentence.split('___');
  const last = index + 1 >= exercises.length;
  return (
    <div className={styles.sections}>
      {d1.shortSession ? <Notice live="status">{shortSessionNotice(d1.session.exercises.length)}</Notice> : null}
      <ProgressBar
        label={reviewMode ? 'Ôn tập' : 'Phiên luyện tập'}
        value={index}
        total={exercises.length}
        unit="câu"
        note={d1.sourceLabel}
      />
      <VocabSection title={`Câu ${index + 1} trên ${exercises.length}`}>
        <p className={styles.sentence} lang="en">
          {before}
          {after.length ? <><span className={styles.blank} aria-hidden="true" /><span className={styles.hidden}> chỗ trống </span></> : null}
          {after.join('___')}
        </p>
        <div role="group" aria-label="Chọn từ điền vào chỗ trống" className={styles.words}>
          {exercise.options.map((option: string) => {
            const right = answered && option.toLocaleLowerCase('en') === exercise.answer.toLocaleLowerCase('en');
            const wrong = answered && option === choice && !right;
            return (
              <button
                type="button"
                key={option}
                lang="en"
                className={cx(styles.word, right && styles.wordRight, wrong && styles.wordWrong)}
                disabled={answered}
                onClick={() => d1.select(option)}
              >
                {option}
                {right ? <span lang="vi" className={styles.wordNote}>đáp án đúng</span> : null}
                {wrong ? <span lang="vi" className={styles.wordNote}>bạn chọn, sai</span> : null}
              </button>
            );
          })}
        </div>
        <div role="status">
          {answered ? (
            <div className={cx(styles.result, localCorrect ? styles.right : styles.wrong)}>
              <p className={styles.text}>
                <strong>{localCorrect ? 'Đúng.' : 'Sai.'}</strong>
                {localCorrect ? null : <> Đáp án: <strong lang="en">{exercise.answer}</strong></>}
              </p>
              {saveLine(d1) ? <p className={styles.note}>{saveLine(d1)}</p> : null}
            </div>
          ) : null}
        </div>
        {d1.saveError ? <Notice kind="error" live="alert">{d1.saveError}</Notice> : null}
        <p className={styles.actions}>
          <Button disabled={!d1.canAdvance} onClick={d1.advance}>
            {last ? (reviewMode ? 'Kết thúc ôn tập' : 'Xem kết quả') : 'Câu tiếp theo'}
          </Button>
          {d1.saveError && choice && d1.attemptKey ? (
            <Button variant="secondary" disabled={busy} onClick={d1.retrySave}>Thử lưu lại</Button>
          ) : null}
          {d1.attemptRateLimited ? <Button variant="text" href={D1_RETURN_HREF}>Rời phiên</Button> : null}
        </p>
      </VocabSection>
    </div>
  );
}

function Summary({ d1 }: { d1: D1 }) {
  const { summary } = d1;
  return (
    <div className={styles.sections}>
      <VocabSection title={`Đúng ${summary.correctCount} trên ${summary.totalCount} câu`} note="Kết quả phiên này đã được lưu.">
        {summary.wrong.length ? null : <p className={styles.text}>Bạn trả lời đúng tất cả các câu.</p>}
        <p className={styles.actions}>
          {summary.wrong.length ? <Button onClick={d1.reviewWrong}>{`Ôn lại ${summary.wrong.length} câu sai`}</Button> : null}
          <Button variant={summary.wrong.length ? 'secondary' : 'primary'} onClick={d1.restart}>Phiên mới</Button>
          {backToVocabulary}
        </p>
      </VocabSection>
      {summary.wrong.length ? (
        <VocabSection title="Câu sai" count={`${summary.wrong.length} câu`}>
          <ul className={styles.examples}>
            {summary.wrong.map((item: any) => (
              <li key={item.exerciseId}>
                <p className={styles.conceptHead} lang="en">{item.sentence}</p>
                <p className={styles.text}>Bạn chọn <strong lang="en">{item.userAnswer}</strong> · Đáp án <strong lang="en">{item.correctAnswer}</strong></p>
              </li>
            ))}
          </ul>
        </VocabSection>
      ) : null}
      {summary.correct.length ? (
        <VocabSection title="Câu đúng" count={`${summary.correct.length} câu`}>
          <ul className={styles.examples}>
            {summary.correct.map((item: any) => (
              <li key={item.exerciseId}>
                <p className={styles.conceptHead} lang="en">{item.sentence}</p>
                <p className={styles.text}>Đáp án <strong lang="en">{item.answer}</strong></p>
              </li>
            ))}
          </ul>
        </VocabSection>
      ) : null}
    </div>
  );
}

function body(d1: D1): ReactNode {
  const { phase, message, busy } = d1;
  switch (phase) {
    case 'loading':
      return <ListLoading title="Đang tải phiên luyện tập" />;
    case 'disabled':
      return <PageState kind="locked" label="Chưa mở" title="Điền từ chưa mở cho tài khoản của bạn" action={backToVocabulary} />;
    case 'empty':
      return (
        <PageState
          kind="empty"
          title="Chưa có câu nào để luyện"
          body="Kho bài luyện hiện chưa có câu phù hợp với bạn."
          action={<Button variant="secondary" disabled={busy} onClick={() => void d1.start()}>Thử lại</Button>}
        />
      );
    case 'rate_limited':
      return (
        <div className={styles.sections}>
          <Notice kind="warning" live="status" title="Bạn đã dùng hết lượt hôm nay.">{message}</Notice>
          <p className={styles.actions}>
            <Button variant="secondary" disabled={busy} onClick={() => void d1.start()}>Thử lại</Button>
            {backToVocabulary}
          </p>
        </div>
      );
    case 'error':
      return (
        <Notice
          kind="error"
          live="alert"
          title="Chưa tải được phiên luyện tập."
          action={<Button variant="secondary" size="sm" onClick={() => window.location.reload()}>Tải lại</Button>}
        >
          {message}
        </Notice>
      );
    case 'start':
      return (
        <div className={styles.sections}>
          <VocabSection title="Điền từ đúng vào ngữ cảnh" note={D1_START_KICKER}>
            <p className={styles.text}>Mỗi màn một câu. Chọn từ xong bạn thấy ngay đúng hay sai; câu đã lưu mới chuyển sang câu tiếp theo.</p>
            {message ? <Notice kind="error" live="alert">{message}</Notice> : null}
            <p className={styles.actions}>
              <Button disabled={busy} onClick={() => void d1.start()}>{busy ? 'Đang tạo phiên…' : 'Bắt đầu phiên mới'}</Button>
            </p>
          </VocabSection>
        </div>
      );
    case 'completing':
      return message ? (
        <Notice
          kind="error"
          live="alert"
          title="Chưa xác nhận được kết quả."
          action={<Button variant="secondary" size="sm" disabled={busy} onClick={d1.retryComplete}>Thử lại</Button>}
        >
          {message}
        </Notice>
      ) : <ListLoading title="Đang xác nhận kết quả" />;
    case 'summary':
      return d1.summary ? <Summary d1={d1} /> : null;
    default:
      return d1.exercise ? <Question d1={d1} /> : null;
  }
}

export function FillInV2() {
  const d1 = useD1Exercise();
  const top = useFocusOnChange(d1.phase === 'loading' ? null : `${d1.phase}:${d1.index}:${d1.reviewMode}`);
  return (
    <PracticeListFrame
      title="Điền từ"
      lede="Chọn từ đúng cho chỗ trống trong câu."
      parents={[VOCABULARY_PARENT]}
      path="/vocabulary/fill-in"
    >
      <div ref={top} tabIndex={-1} className={styles.swap}>{body(d1)}</div>
    </PracticeListFrame>
  );
}
