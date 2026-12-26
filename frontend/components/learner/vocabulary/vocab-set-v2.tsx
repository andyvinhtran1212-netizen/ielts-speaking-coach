'use client';

// v2 of /vocabulary/sets/[setId] (sheet TuVungHocVien, frame 2): due words
// first, four ways to study, then every word with how the learner knows it.
import { useVocabularySet } from '@/app/(authed-vocabulary-hub)/vocabulary/sets/[setId]/set-detail';
import { InlineBold } from '@/components/learner/inline-bold';
import { ReviewVocabSaveButton } from '@/components/review-vocab-save';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { VocabularyAccount, modeLabels, type StudyMode, type VocabSet } from '@/components/vocabulary-workspace';
import { wordCardSavePayload } from '@/lib/review-vocab-save.mjs';

import { ListError, ListLoading, PracticeListFrame } from '../practice-list/practice-list';
import own from './vocab-hub-v2.module.css';
import { learnerMessage, useErrorFocus } from './use-error-focus';
import { VOCABULARY_PARENT, VocabSection } from './vocab-section';
import styles from './vocabulary-v2.module.css';

type Card = NonNullable<VocabSet['cards']>[number];
type Progress = NonNullable<VocabSet['progress']>[number];

const MODES: ReadonlyArray<{ mode: StudyMode; about: string; unit: string }> = [
  { mode: 'flashcards', about: 'Lật thẻ, nghe phát âm và tự đánh giá độ nhớ.', unit: 'thẻ' },
  { mode: 'learn', about: 'Xem nghĩa rồi gõ từ, nhận sửa sau mỗi câu.', unit: 'câu' },
  { mode: 'cloze', about: 'Điền từ vào ví dụ có sẵn trong bộ.', unit: 'câu' },
  { mode: 'test', about: 'Trả lời hết rồi nộp một lần. Kết quả được lưu.', unit: 'câu' },
];

/** What is recorded for a word, in words; the server gives no "mastered" level. */
function knownAs(progress: Progress | undefined): string {
  if (progress?.is_due) return 'Đến hạn ôn';
  const facts = [
    progress?.familiar ? 'Tự đánh giá nhớ' : null,
    progress && progress.recall_correct > 0 ? 'Đã trả lời đúng' : null,
  ].filter(Boolean);
  if (facts.length) return facts.join(' · ');
  return progress && (progress.review_count > 0 || progress.recall_attempts > 0) ? 'Đang học' : 'Chưa học';
}

function Word({ card, progress, bank }: { card: Card; progress: Progress | undefined; bank: ReturnType<typeof useVocabularySet>['vocabBank'] }) {
  const save = wordCardSavePayload(card);
  return (
    <li className={own.word}>
      <div>
        <p className={own.headword}><strong lang="en">{card.headword}</strong></p>
        <p className={styles.note}>{[card.pronunciation, card.part_of_speech, card.level].filter(Boolean).join(' · ')}</p>
      </div>
      <div>
        <p className={styles.text}>{card.gloss_vi || card.definition_en}</p>
        {card.example ? <p className={styles.note} lang="en"><InlineBold text={card.example} /></p> : null}
      </div>
      <p className={styles.note}>{knownAs(progress)}</p>
      <div className={own.wordActions}>
        <span className={own.legacy}><ReviewVocabSaveButton bank={bank} entry={save.entry} contextSentence={save.contextSentence} /></span>
        <a
          className={own.link}
          href={`/vocabulary?cat=${encodeURIComponent(card.category)}&slug=${encodeURIComponent(card.slug)}`}
          aria-label={`Tra từ: ${card.headword}`}
        >
          Tra từ
        </a>
      </div>
    </li>
  );
}

function SetPage({ setId, account }: { setId: string; account: string }) {
  const { resource, set, cards, vocabBank, due, busy, error, start, retryStart } = useVocabularySet(setId, account);
  const errorBox = useErrorFocus(error);
  const blocked = busy || Boolean(error);
  const progress = new Map((set?.progress ?? []).map((item) => [item.card_id, item]));
  return (
    <PracticeListFrame
      title={set?.title ?? 'Bộ từ'}
      lede={set
        ? [set.library ? 'Thư viện chung' : 'Bộ từ của lớp', `${set.card_ids.length} từ`, set.description].filter(Boolean).join(' · ')
        : 'Bộ từ giáo viên chuẩn bị cho lớp.'}
      parents={[VOCABULARY_PARENT]}
      path={`/vocabulary/sets/${encodeURIComponent(setId)}`}
    >
      {resource.error ? <ListError title="Chưa tải được bộ từ." onRetry={resource.retry} /> : null}
      {!set && !resource.error ? <ListLoading title="Đang tải bộ từ" /> : null}
      {set ? (
        <div className={styles.sections}>
          {error ? (
            <div ref={errorBox} tabIndex={-1} className={own.swap}>
              <Notice kind="error" live="alert" title="Chưa mở được phiên học." action={<Button variant="secondary" size="sm" disabled={busy} onClick={retryStart}>Thử lại</Button>}>
                {learnerMessage(error)}
              </Notice>
            </div>
          ) : null}
          {due > 0 ? (
            <VocabSection title="Ôn hôm nay" count={`${due} từ đến hạn`}>
              <p className={styles.actions}>
                <Button disabled={blocked} onClick={() => void start('flashcards', true)}>Ôn {due} từ đến hạn</Button>
              </p>
            </VocabSection>
          ) : null}
          <VocabSection title="Chọn cách học">
            <ul className={own.modes}>
              {MODES.map(({ mode, about, unit }) => {
                const count = set.mode_counts?.[mode] || 0;
                return (
                  <li key={mode} className={own.mode}>
                    <h3 className={own.modeName}>{modeLabels[mode]}</h3>
                    <p className={styles.text}>{about}</p>
                    <p className={styles.note}>
                      {count ? `${count} ${unit}` : 'Bộ này chưa đủ nội dung cho cách học này.'}
                      {count && count < set.card_ids.length ? `, trong ${set.card_ids.length} từ của bộ` : ''}
                    </p>
                    {count ? (
                      <Button
                        variant={mode === 'flashcards' && !due ? 'primary' : 'secondary'}
                        disabled={blocked}
                        aria-label={`Bắt đầu ${modeLabels[mode].toLowerCase()}`}
                        onClick={() => void start(mode)}
                      >
                        {busy ? 'Đang mở…' : 'Bắt đầu'}
                      </Button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </VocabSection>
          <VocabSection title="Các từ trong bộ" count={`${cards.length} từ`}>
            {cards.length ? (
              <ul className={own.words}>
                {cards.map((card) => <Word key={card.id} card={card} progress={progress.get(card.id)} bank={vocabBank} />)}
              </ul>
            ) : <p className={styles.text}>Bộ này chưa có từ nào.</p>}
          </VocabSection>
        </div>
      ) : null}
    </PracticeListFrame>
  );
}

export function VocabSetV2({ setId }: { setId: string }) {
  return <VocabularyAccount>{(account) => <SetPage key={`${account}:${setId}`} setId={setId} account={account} />}</VocabularyAccount>;
}
