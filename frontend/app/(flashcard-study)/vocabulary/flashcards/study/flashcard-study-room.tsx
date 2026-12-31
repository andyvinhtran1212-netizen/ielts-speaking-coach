'use client';

// EXAMDRILL-0073 T001 (G08-T20): the flashcard study run inside the shared
// practice room, behind examRoomEnabled('drill'). Drawing only: loading, the
// SRS review request (same client_review_id), public marks and the keyboard
// stay in flashcard-study-player.tsx (FR-001). Rating opens only after the
// card was turned (FR-003); the card scrolls inside while the flip and rating
// buttons stay on the first screen (FR-004).
import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';

// Tokens, base.css and fonts come from LegacyRoomRoot (lazyLegacyRoom in the player).
import { ExamRoomShell } from '@/components/exam-room/exam-room-shell';
import { trackExamRoomEvent } from '@/components/exam-room/track';
import type { ExamRoomSaveStatus, ExamRoomSession } from '@/components/exam-room/types';
import { InlineBold } from '@/components/learner/inline-bold';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { VocabularyAudioButton as AudioButton } from '@/components/vocabulary-audio-button';
import { DUE_BATCH_SIZE, dueRemainingCount, nextIntervalLabel } from '@/lib/flashcard-study-model.mjs';
import { useIsPhoneWidth } from '@/lib/use-phone-width';
import { SRS_RATINGS, SRS_RATING_LABELS } from '@/lib/learning-labels.mjs';

import styles from './flashcard-study-room.module.css';

type Rating = 'again' | 'hard' | 'good' | 'easy';
type PublicMark = 'review' | 'known';
type Phase = 'loading' | 'active' | 'summary' | 'empty' | 'disabled' | 'error';

export const DRILL_RATINGS: Rating[] = SRS_RATINGS;
export const DRILL_RATING_LABEL: Record<Rating, string> = SRS_RATING_LABELS;
export const DRILL_SOURCE_LABEL: Record<string, string> = {
  used_well: 'Dùng tốt',
  needs_review: 'Cần ôn',
  upgrade_suggested: 'Có thể nâng cấp',
  manual: 'Tự thêm',
};

/** FR-006: only names from the table; an unknown source never shows its code. */
export function drillSourceLabel(sourceType: unknown): string {
  return typeof sourceType === 'string' && Object.hasOwn(DRILL_SOURCE_LABEL, sourceType)
    ? DRILL_SOURCE_LABEL[sourceType]
    : 'Từ vựng cá nhân';
}

/**
 * FR-006: why a rating was not saved. It decides the words and the way on.
 * - retry: no answer, a server fault or an answer nobody can read: the same rating can go again.
 * - gone: the word was deleted. - quota: no reviews left today. - refused: any other 4xx.
 */
export type DrillSaveFailure = 'retry' | 'gone' | 'quota' | 'refused';

export const DRILL_SAVE_ERROR = 'Chưa lưu được đánh giá. Kiểm tra mạng rồi bấm Thử lưu lại.';
/** The next card waits for this one's rating, so the shared "vẫn có thể làm tiếp" would be untrue here. */
export const DRILL_OFFLINE = 'Mất kết nối mạng. Đánh giá sẽ được lưu khi có mạng, rồi bạn học tiếp.';
export const DRILL_BACK_ONLINE = 'Đã kết nối lại.';
/** The network is back, but the server did not take the resend: only the card's button sends it now. */
export const DRILL_NOT_RESENT = 'Đã có mạng lại nhưng chưa lưu được đánh giá. Bấm “Thử lưu lại” trên thẻ.';
export const DRILL_SAVE_COPY: Record<DrillSaveFailure, string> = {
  retry: DRILL_SAVE_ERROR,
  gone: 'Từ này không còn trong sổ từ của bạn.',
  quota: 'Bạn đã dùng hết lượt ôn hôm nay. Đánh giá thẻ này chưa được lưu; các đánh giá trước đó đã lưu. Lượt mới có từ 0 giờ.',
  refused: 'Máy chủ không nhận đánh giá này.',
};

export interface FlashcardStudyRoomProps {
  phase: Phase;
  title: string;
  message: string;
  cards: any[];
  index: number;
  flipped: boolean;
  /** The current card was turned at least once (FR-003). */
  revealed: boolean;
  publicMode: boolean;
  busy: boolean;
  saveFailure: DrillSaveFailure | null;
  hasPending: boolean;
  storageOkay: boolean;
  previousMark: PublicMark | null;
  breakdown: Record<Rating, number>;
  publicBreakdown: Record<PublicMark, number>;
  returnHref: string;
  ownerKey: string;
  attemptKey: string;
  session: ExamRoomSession;
  onFlip(): void;
  onRate(rating: Rating): void;
  onMark(mark: PublicMark): void;
  onRetrySave(): void;
  /** Leaves a card the server will not take a rating for. */
  onSkipCard(): void;
  onRestart(): void;
  totalDue?: number | null;
  onLoadNextBatch?: () => void;
  /** Loads the stack again after a failed load; absent when trying again cannot help. */
  onReload?: () => void;
  onOpenSource(trigger: HTMLButtonElement): void;
  flush(): Promise<{ unsaved: number }>;
  sourceDialog?: ReactNode;
}

const trackDrill = (name: string, props: Record<string, string | number | boolean> = {}) =>
  trackExamRoomEvent(name, { ...props, kind: 'flashcard' });

function Relation({ label, items }: { label: string; items: string[] }) {
  if (!items?.length) return null;
  return (
    <div className={styles.relation}>
      <h3>{label}</h3>
      <ul>{items.map((item) => <li key={item}>{item}</li>)}</ul>
    </div>
  );
}

/**
 * The page keeps its own header and the site bar for the old branch; the room
 * has its own bar, so it hides them while it is shown and gives them back after.
 * `hidden` alone is not enough: components.css sets `aver-chrome { display:
 * block }`, which beats the attribute, so an inline `display: none` (important)
 * does the hiding and the previous inline value is restored afterwards.
 */
function useHidePageChrome() {
  useEffect(() => {
    const hidden = Array.from(document.querySelectorAll<HTMLElement>('aver-chrome, header.fcs-header'))
      .filter((element) => !element.hidden)
      .map((element) => ({
        element,
        display: element.style.getPropertyValue('display'),
        priority: element.style.getPropertyPriority('display'),
      }));
    hidden.forEach(({ element }) => {
      element.hidden = true;
      element.style.setProperty('display', 'none', 'important');
    });
    return () => {
      hidden.forEach(({ element, display, priority }) => {
        element.hidden = false;
        if (display) element.style.setProperty('display', display, priority);
        else element.style.removeProperty('display');
      });
    };
  }, []);
}

/**
 * FR-004: the stage takes exactly the height the window leaves after the room's
 * bars, banners and padding, so the flip and rating buttons are on the first
 * screen with no page scroll. Measured rather than guessed, because the bar is
 * taller on a phone and grows when a save row or banner appears.
 */
function useFitStage(active: boolean) {
  const ref = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const stage = ref.current;
    if (!active || !stage) return undefined;
    const fit = () => {
      // Make the stage one window tall first: the page then overflows by exactly
      // what sits around the stage (scrollHeight never reports less than the window).
      const viewport = window.innerHeight;
      stage.style.height = `${viewport}px`;
      const others = document.documentElement.scrollHeight - stage.offsetHeight;
      const height = Math.max(360, Math.floor(viewport - others));
      stage.style.height = `${height}px`;
    };
    fit();
    // The connection strip lengthens the page instead of shrinking the card: the rating
    // buttons never move under a finger, and the page scrolls to them.
    const refit = () => { if (!document.querySelector('[data-connection-banner]')) fit(); };
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(refit) : null;
    observer?.observe(document.body);
    window.addEventListener('resize', fit);
    return () => { observer?.disconnect(); window.removeEventListener('resize', fit); };
  }, [active]);
  return ref;
}

export function FlashcardStudyRoom(props: FlashcardStudyRoomProps) {
  useHidePageChrome();
  const { phase, cards, index, flipped, revealed, publicMode } = props;
  const card = cards[index] || null;
  const counter = phase === 'active' && cards.length ? `Thẻ ${index + 1} trên ${cards.length}` : undefined;
  // FR-005: on a phone the bar cuts the title with "…" and would take the counter with it.
  const phone = useIsPhoneWidth();
  const failure = props.busy ? null : props.saveFailure;
  const ratingLocked = !revealed || props.busy || props.hasPending || failure === 'quota';
  const canRetry = props.hasPending && (failure === 'retry' || failure === 'refused');
  const canSkip = failure === 'gone' || failure === 'refused';
  const stageRef = useFitStage(phase === 'active' && Boolean(card));

  let body: ReactNode = null;
  if (phase === 'loading') {
    body = <p className={styles.muted} role="status">Đang tải bộ thẻ…</p>;
  } else if (phase === 'error' || phase === 'disabled') {
    body = (
      <Notice
        kind="error"
        title="Chưa mở được bộ thẻ."
        action={(
          <span className={styles.actions}>
            {phase === 'error' && props.onReload ? <Button onClick={props.onReload}>Tải lại</Button> : null}
            <Button variant="secondary" href={props.returnHref}>Chọn bộ khác</Button>
          </span>
        )}
      >
        {props.message}
      </Notice>
    );
  } else if (phase === 'empty') {
    body = (
      <section className={styles.panel}>
        <h1 className={styles.heading}>Chưa có thẻ để học</h1>
        <p>Bộ thẻ này đang trống hoặc chưa có thẻ đến hạn.</p>
        <Button href={props.returnHref}>Chọn bộ khác</Button>
      </section>
    );
  } else if (phase === 'summary') {
    const isDueBatch = typeof props.totalDue === 'number';
    const remaining = isDueBatch ? dueRemainingCount(props.totalDue!, cards.length, props.breakdown.again) : 0;
    const nextLabel = remaining >= DUE_BATCH_SIZE ? 'Ôn 20 thẻ tiếp' : `Ôn ${remaining} thẻ còn lại`;
    body = (
      <section className={styles.panel} aria-labelledby="fsr-summary-title">
        <h1 id="fsr-summary-title" className={styles.heading} tabIndex={-1}>{isDueBatch
          ? (remaining > 0
            ? `Xong ${cards.length} thẻ. Còn ${remaining} thẻ đến hạn hôm nay.`
            : `Xong ${cards.length} thẻ. Hôm nay không còn thẻ đến hạn.`)
          : `Xong bộ thẻ: ${cards.length} thẻ`}</h1>
        <p>{publicMode
          ? (props.storageOkay ? 'Đánh dấu đã được lưu trên thiết bị này.' : 'Trình duyệt không cho phép lưu; kết quả chỉ còn trong phiên này.')
          : 'Mọi đánh giá trong tổng kết đã được máy chủ xác nhận.'}</p>
        <dl className={styles.breakdown}>
          {publicMode ? (
            <>
              <div><dt>Cần ôn</dt><dd>{props.publicBreakdown.review} thẻ</dd></div>
              <div><dt>Tự đánh giá nhớ</dt><dd>{props.publicBreakdown.known} thẻ</dd></div>
            </>
          ) : DRILL_RATINGS.map((rating) => (
            <div key={rating}><dt>{DRILL_RATING_LABEL[rating]}</dt><dd>{props.breakdown[rating]} thẻ</dd></div>
          ))}
        </dl>
        <div className={styles.actions}>
          {isDueBatch ? (
            remaining > 0 ? (
              <>
                <Button onClick={() => props.onLoadNextBatch?.()}>{nextLabel}</Button>
                <Button variant="secondary" href={props.returnHref}>Để mai</Button>
              </>
            ) : (
              <Button href={props.returnHref}>Chọn bộ khác</Button>
            )
          ) : (
            <>
              <Button onClick={props.onRestart}>Học lại</Button>
              <Button variant="secondary" href={props.returnHref}>Chọn bộ khác</Button>
            </>
          )}
        </div>
      </section>
    );
  } else if (card) {
    const personalContent = !publicMode && Boolean(card.definitionVi || card.definitionEn || card.example);
    body = (
      <div ref={stageRef} className={styles.stage}>
        {phone ? <p className={styles.counter}>{counter}</p> : null}
        {typeof props.totalDue === 'number' && props.totalDue > DUE_BATCH_SIZE ? (
          <p className={styles.muted}>Mẻ {DUE_BATCH_SIZE} thẻ trong tổng số {props.totalDue} thẻ đến hạn</p>
        ) : null}
        <div className={styles.card} data-flipped={flipped ? '' : undefined}>
          {!flipped ? (
            <div className={styles.frontSide}>
              <button type="button" className={styles.front} onClick={props.onFlip} aria-label={`${card.headword}. Lật thẻ để xem nghĩa`}>
                <span className={styles.pill}>{publicMode ? props.title : (card.topic || 'Từ vựng của bạn')}</span>
                {props.previousMark ? <span className={styles.memory}>{props.previousMark === 'known' ? 'Tự đánh giá nhớ' : 'Cần ôn'}</span> : null}
                <span className={styles.word} lang="en">{card.headword}</span>
                {card.pronunciation || card.ipa ? <span className={styles.ipa}>{card.pronunciation || card.ipa}</span> : null}
                <span className={styles.hint}>Bấm vào thẻ hoặc phím cách để lật</span>
              </button>
              {card.audioHeadword ? (
                <div className={styles.frontAudio}>
                  <AudioButton url={card.audioHeadword} say={card.headword} label={`Nghe phát âm ${card.headword}`} />
                </div>
              ) : null}
            </div>
          ) : (
            <div className={styles.back} tabIndex={0} role="region" aria-label={`Mặt sau của thẻ ${card.headword}`}>
              <div className={styles.backHead}>
                <h2 lang="en">{card.headword}</h2>
                {card.pronunciation || card.ipa ? <span className={styles.ipa}>{card.pronunciation || card.ipa}</span> : null}
                <AudioButton url={card.audioHeadword} say={card.headword} label={`Nghe phát âm ${card.headword}`} />
              </div>
              {publicMode && (card.partOfSpeech || card.level) ? <p className={styles.muted}>{[card.partOfSpeech, card.level].filter(Boolean).join(' · ')}</p> : null}
              {card.definitionVi ? <p className={styles.definition}>{card.definitionVi}</p> : null}
              {card.definitionEn ? <p lang="en">{card.definitionEn}</p> : null}
              {card.example ? (
                <div className={styles.example}>
                  <h3>Ví dụ {publicMode ? <AudioButton url={card.audioExample} say={card.example} label="Nghe câu ví dụ" /> : null}</h3>
                  <p lang="en"><InlineBold text={card.example} /></p>
                </div>
              ) : null}
              {!publicMode && !personalContent ? <p className={styles.muted}>Chưa có định nghĩa chi tiết. Bạn vẫn có thể xem câu gốc để nhớ ngữ cảnh.</p> : null}
              {publicMode ? <Relation label="Kết hợp thường gặp" items={card.collocations} /> : null}
              {publicMode ? <Relation label="Đồng nghĩa" items={card.synonyms} /> : null}
              {publicMode ? <Relation label="Trái nghĩa" items={card.antonyms} /> : null}
              {publicMode && card.memoryHook ? <Notice kind="info" title="Mẹo nhớ." live="none">{card.memoryHook}</Notice> : null}
              {publicMode && card.commonError ? <Notice kind="warning" title="Lỗi hay gặp." live="none">{card.commonError}</Notice> : null}
              {!publicMode && card.context ? <Button variant="text" aria-haspopup="dialog" onClick={(event) => props.onOpenSource(event.currentTarget as HTMLButtonElement)}>Xem câu gốc</Button> : null}
              {!publicMode ? <p className={styles.muted}>{drillSourceLabel(card.sourceType)} · {card.review ? `Đã ôn ${card.review.reviewCount} lần` : 'Chưa học'}</p> : null}
            </div>
          )}
        </div>
        <div className={styles.controls}>
          <Button variant="secondary" onClick={props.onFlip}>{flipped ? 'Xem mặt từ' : 'Lật thẻ'}</Button>
          <p className={styles.srOnly} aria-live="polite">{flipped ? `Mặt sau của thẻ ${card.headword}` : `Mặt trước của thẻ ${card.headword}`}</p>
          {!revealed ? <p className={styles.lockNote} id="fsr-rate-note">Lật thẻ để chấm mức nhớ.</p> : null}
          <div className={publicMode ? styles.ratingsTwo : styles.ratings} role="group" aria-label="Chấm mức nhớ" aria-describedby={!revealed ? 'fsr-rate-note' : undefined}>
            {publicMode ? (
              <>
                <button type="button" className={styles.rate} disabled={!revealed} onClick={() => props.onMark('review')}><span>Cần ôn</span><kbd aria-hidden="true">1</kbd></button>
                <button type="button" className={styles.rate} disabled={!revealed} onClick={() => props.onMark('known')}><span>Tự đánh giá nhớ</span><kbd aria-hidden="true">2</kbd></button>
              </>
            ) : DRILL_RATINGS.map((rating, ratingIndex) => (
              <button type="button" key={rating} className={styles.rate} data-rating={rating} disabled={ratingLocked} onClick={() => props.onRate(rating)}>
                <span>{DRILL_RATING_LABEL[rating]}</span>
                <small>{nextIntervalLabel(card, rating)}</small>
                <kbd aria-hidden="true">{ratingIndex + 1}</kbd>
              </button>
            ))}
          </div>
          <div aria-live="polite">
            {!publicMode && props.busy ? <p className={styles.muted}>Đang lưu đánh giá…</p> : null}
            {!publicMode && failure ? (
              <Notice
                kind={failure === 'quota' ? 'warning' : 'error'}
                live="none"
                action={canRetry || canSkip || failure === 'quota' ? (
                  <span className={styles.actions}>
                    {canRetry ? <Button variant="secondary" onClick={props.onRetrySave}>Thử lưu lại</Button> : null}
                    {canSkip ? <Button variant="secondary" onClick={props.onSkipCard}>Bỏ qua thẻ này</Button> : null}
                    {failure === 'quota' ? <Button variant="secondary" href={props.returnHref}>Chọn bộ khác</Button> : null}
                  </span>
                ) : undefined}
              >
                {DRILL_SAVE_COPY[failure]}
              </Notice>
            ) : null}
          </div>
        </div>
      </div>
    );
  }

  // A rating waiting for the server (sending, failed or behind an expired
  // session) is unsaved work: the bar says so and reload/leave are guarded.
  const unsaved = props.hasPending || props.busy ? 1 : 0;
  // A failed rating goes again by itself only once, when the network comes back (or on
  // sign-in after an expired session), so it says "Chưa lưu được." No retry button on
  // the bar: the card's own "Thử lưu lại" is the only one.
  const failed = props.hasPending && failure !== null && props.session === 'active';
  const saveStatus: ExamRoomSaveStatus = props.busy
    ? { state: 'saving' }
    // Nor for a rating the server turned down: only the card's notice explains that one.
    : unsaved > 0 && !canSkip ? { state: failed ? 'failed' : 'retrying', unsaved } : { state: 'idle' };
  return (
    <>
      <ExamRoomShell
        mode="practice"
        surface="drill"
        attemptKey={props.attemptKey}
        title={props.title}
        subtitle={phone ? undefined : counter}
        saveStatus={saveStatus}
        connectionCopy={!publicMode && phase === 'active' ? {
          offline: DRILL_OFFLINE,
          syncing: failed ? DRILL_NOT_RESENT : undefined,
          // The server answered but did not keep this rating: "đã được lưu" would be untrue.
          online: failure ? DRILL_BACK_ONLINE : undefined,
        } : undefined}
        layout={{ kind: 'single', body: <div className={styles.body}>{body}</div> }}
        exit={{ href: props.returnHref, flush: props.flush, losesWork: () => unsaved > 0 }}
        ownerKey={props.ownerKey}
        session={props.session}
        // The pending rating stays on the page; nothing is copied to the device.
        onSessionExpired={{ saveLocalCopy: () => false, returnUrl: typeof window === 'undefined' ? '/vocabulary/flashcards/study' : `${window.location.pathname}${window.location.search}` }}
        track={trackDrill}
      />
      {props.sourceDialog}
    </>
  );
}
