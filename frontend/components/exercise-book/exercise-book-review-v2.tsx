'use client';

// SachBaiTap §3: self-check after submit. Never a right/wrong verdict or a
// score (Q-1); a scoring mode this page does not know shows no result.
import { useEffect, useRef, useState } from 'react';

import { Notice } from '@/components/ui';
import type { ActivityAudio, ActivityReview, ReviewItem } from '@/lib/exercise-book/contract';
import { PROVENANCE_LABEL, SOURCE_STATUS_LABEL, VERDICT_LABEL, displayValue, errorText, formatVnTime } from '@/lib/exercise-book/model';

import { ExerciseBookAudioV2 } from './exercise-book-audio-v2';
import styles from './exercise-book-v2.module.css';

/** Where the reference comes from, and any doubt about it; a confirmed source needs no extra word. */
function sourceNotes(item: ReviewItem): string[] {
  const notes: string[] = [];
  if (item.reference != null) notes.push(PROVENANCE_LABEL[item.reference_provenance]);
  if (item.source_status !== 'CONFIRMED') notes.push(SOURCE_STATUS_LABEL[item.source_status]);
  if (item.academic_verdict !== 'CONFIRMED') notes.push(VERDICT_LABEL[item.academic_verdict]);
  return notes.filter(Boolean);
}

function ReviewRow({ item, label }: { item: ReviewItem; label: string }) {
  const known = (item.scoring_mode as string) === 'SELF-CHECK';
  return (
    <div role="row" className={styles.reviewRow}>
      <span role="cell" className={styles.reviewNum}>{label}</span>
      <div role="cell">
        <span className={styles.cellLabel} aria-hidden="true">Bạn trả lời</span>
        {item.blank ? <span className={styles.muted}>để trống</span> : displayValue(item.saved_response)}
      </div>
      <div role="cell">
        <span className={styles.cellLabel} aria-hidden="true">Đáp án tham chiếu</span>
        {known ? (
          <>
            {item.reference == null
              ? <span className={styles.muted}>chưa có</span>
              : <strong className={styles.reference}>{displayValue(item.reference)}</strong>}
            {sourceNotes(item).map((note) => <span className={styles.sourceNote} key={note}>{note}</span>)}
          </>
        ) : <span className={styles.muted}>không hiển thị</span>}
      </div>
      <div role="cell">
        <span className={styles.cellLabel} aria-hidden="true">Giải thích</span>
        {known ? item.explanation_vi || 'chưa có' : 'Chế độ chấm của câu này chưa được hỗ trợ trên trang này; không có kết quả chấm.'}
        {known && item.limitation_vi ? <p className={styles.limitation}><strong>Lưu ý:</strong> {item.limitation_vi}</p> : null}
      </div>
    </div>
  );
}

export function ReviewV2({ review, title, labels, loadAudio }: {
  review: ActivityReview;
  /** Activity title once the player answered; the book code until then. */
  title?: string;
  labels?: Map<number, string>;
  /** A fresh link to the recording; the rest of the page stays as the learner left it. */
  loadAudio: () => Promise<ActivityAudio>;
}) {
  const [audio, setAudio] = useState({ url: review.audio.url, version: 0 });
  const [audioFailed, setAudioFailed] = useState(false);
  const [audioNote, setAudioNote] = useState('');
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const reloading = useRef(false);
  const reloadAudio = async () => {
    if (reloading.current) return;
    reloading.current = true;
    try {
      const { url } = await loadAudio();
      if (!mounted.current) return;
      if (!url) { setAudioNote('Bài này hiện không có audio.'); return; }
      setAudio((prev) => ({ url, version: prev.version + 1 }));
      setAudioFailed(false);
      setAudioNote('');
    } catch (caught) {
      if (mounted.current) setAudioNote(`Không tải lại được audio. ${errorText(caught)}`);
    } finally {
      reloading.current = false;
    }
  };
  const summary = review.attempt.result_summary;
  return (
    <>
      <header className={styles.header}>
        <p className={styles.eyebrow}>Tự đối chiếu · không chấm điểm tự động</p>
        <h1 className={styles.title}>{title || `Bài ${review.attempt.binding.activity_id}`}</h1>
        <p className={styles.subtitle}>
          Nộp lúc {formatVnTime(review.attempt.submitted_at)}
          {summary ? ` · ${summary.item_count} câu · ${summary.blank_count} câu để trống` : ''}
        </p>
      </header>
      <Notice live="none">So câu trả lời của bạn với đáp án tham chiếu và đọc giải thích. Câu nào khác đáp án thì nghe lại đoạn đó.</Notice>
      {audio.url ? (
        <section aria-label="Audio" className={styles.reviewAudio}>
          <ExerciseBookAudioV2 src={audio.url} version={audio.version} title={title || review.attempt.binding.activity_id} label="Audio của bài tập đã nộp"
            failed={audioFailed} onError={() => setAudioFailed(true)} onRetry={() => void reloadAudio()} />
          {audioNote ? <p className={styles.rowMeta} role="status">{audioNote}</p> : null}
        </section>
      ) : null}
      <div role="table" aria-label="Từng câu của lượt đã nộp">
        <div role="row" className={styles.reviewHead}>
          <span role="columnheader">Câu</span>
          <span role="columnheader">Bạn trả lời</span>
          <span role="columnheader">Đáp án tham chiếu</span>
          <span role="columnheader">Giải thích</span>
        </div>
        {review.items.map((item) => <ReviewRow key={item.source_item_id} item={item} label={labels?.get(item.q_num) || `Câu ${item.q_num}`} />)}
      </div>
      <details className={styles.transcript}>
        <summary>Lời thoại của bài</summary>
        <div lang={review.transcript.length ? 'en' : undefined}>
          {review.transcript.length ? review.transcript.map((line, index) => <p key={index}>{line.text}</p>) : <p>Chưa có</p>}
        </div>
      </details>
    </>
  );
}
