'use client';

// SachBaiTap §2: one activity being answered. `AttemptForm` keeps the save
// ledger, audio refresh and submit; this file only draws and passes edits up.
import { Button, ConfirmDialog, Notice, Select, TextArea } from '@/components/ui';
import { cx } from '@/components/ui/cx';
import type { ActivityAudio, PublicItem } from '@/lib/exercise-book/contract';
import { encodeKeepChange, isBlank, itemContext, itemLabel, parseKeepChange } from '@/lib/exercise-book/model';

import { ExerciseBookAudioV2 } from './exercise-book-audio-v2';
import { BackToListV2 } from './exercise-book-states-v2';
import styles from './exercise-book-v2.module.css';

type Change = (item: PublicItem, value: string, immediate: boolean) => void;

const fieldId = (item: PublicItem) => `exercise-book-q${item.q_num}`;
const numbers = (items: PublicItem[]) => items.map((item) => item.source_display_number).join(', ');

/** Neighbouring items of one group with the same instruction share one heading, as in the book. */
export function itemSections(items: PublicItem[]): PublicItem[][] {
  const sections: PublicItem[][] = [];
  for (const item of items) {
    const last = sections[sections.length - 1]?.[0];
    if (last && last.group_id === item.group_id && last.instruction === item.instruction && last.interaction === item.interaction) {
      sections[sections.length - 1].push(item);
    } else sections.push([item]);
  }
  return sections;
}

function sectionTitle(items: PublicItem[]): string {
  const first = items[0].source_display_number;
  const last = items[items.length - 1].source_display_number;
  return first === last ? `Câu ${first}` : `Câu ${first}–${last}`;
}

function AnswerRow({ item, value, disabled, onChange }: { item: PublicItem; value: string; disabled: boolean; onChange: Change }) {
  const label = itemLabel(item);
  const context = itemContext(item);
  const id = fieldId(item);
  const pair = item.interaction === 'keep_change' ? parseKeepChange(value) : null;
  // A correction typed earlier stays reachable until the learner picks KEEP.
  const needsText = pair !== null && (pair.action === 'CHANGE' || (!pair.action && Boolean(pair.correction_text)));
  return (
    <fieldset className={styles.question} disabled={disabled}>
      <legend className={styles.hidden}>{label}</legend>
      <span className={styles.questionNum} aria-hidden="true">{item.source_display_number}</span>
      <div className={styles.questionText}>
        {context ? <p className={styles.rowMeta}>{context}</p> : null}
        {item.prompt ? <p>{item.prompt}</p> : null}
        {item.givens.map((given, index) => <p className={styles.rowMeta} key={index}>{given}</p>)}
      </div>
      <div className={styles.questionAnswer}>
        {pair ? (
          <>
            <Select id={id} label="Giữ hay sửa" aria-label={`${label} · Giữ hay sửa`} value={pair.action || ''}
              options={[{ value: '', label: 'Chưa chọn' }, { value: 'KEEP', label: 'Giữ nguyên (KEEP)' }, { value: 'CHANGE', label: 'Sửa (CHANGE)' }]}
              onChange={(action) => onChange(item, encodeKeepChange({ ...pair, action: (action || null) as typeof pair.action }), true)} />
            {needsText
              ? <TextArea id={`${id}-text`} label="Từ đúng" aria-label={`${label} · Từ đúng`} rows={1} maxLength={1800} value={pair.correction_text}
                autoComplete="off" autoCapitalize="none" spellCheck={false}
                onChange={(text) => onChange(item, encodeKeepChange({ ...pair, correction_text: text }), false)} />
              : null}
          </>
        ) : (
          <TextArea id={id} label="Câu trả lời" aria-label={`${label} · Câu trả lời`} rows={1} maxLength={2000} value={value}
            autoComplete="off" autoCapitalize="none" spellCheck={false}
            onChange={(text) => onChange(item, text, false)} />
        )}
      </div>
    </fieldset>
  );
}

/** The browser leaves a field alone once part of it shows, even with its edge under a bar: move it clear. */
function showWholeField(event: { target: EventTarget }) {
  const field = event.target as HTMLElement;
  if (field.tagName === 'TEXTAREA') field.scrollIntoView?.({ block: 'nearest' });
}

export function AttemptV2({
  title, items, answers, audio, audioVersion, audioFailed, audioNote, saveState, saveError, savedAt, unsavedItems,
  frozen, submitting, submitError, confirming, onAudioError, onPlay, onReloadAudio, onChange, onRetrySave, onSubmit, onConfirm, onCancelConfirm,
}: {
  title: string;
  items: PublicItem[];
  answers: Record<number, string>;
  audio: ActivityAudio;
  audioVersion: number;
  audioFailed: boolean;
  audioNote: string;
  saveState: 'saved' | 'saving' | 'error';
  saveError: string;
  /** "21:40", once something was saved on this visit. */
  savedAt: string;
  unsavedItems: PublicItem[];
  frozen: string;
  submitting: boolean;
  submitError: string;
  confirming: boolean;
  onAudioError: () => void;
  onPlay: () => void;
  onReloadAudio: () => void;
  onChange: Change;
  onRetrySave: () => void;
  onSubmit: () => void;
  onConfirm: () => void;
  onCancelConfirm: () => void;
}) {
  const locked = Boolean(frozen) || submitting;
  const blanks = items.filter((item) => isBlank(item, answers[item.q_num]));
  const saved = savedAt ? `Đã lưu lúc ${savedAt}` : 'Đã lưu';
  return (
    <>
      <header className={cx(styles.header, styles.headerSplit)}>
        <div>
          <p className={styles.eyebrow}>Sách bài tập · tự đối chiếu, không chấm điểm</p>
          <h1 className={styles.title}>{title}</h1>
          <p className={styles.subtitle}>{items.length} câu · không giới hạn số lần nghe · không có đồng hồ</p>
        </div>
        <p className={styles.saveStatus} data-state={saveState} role="status" aria-live="polite">
          {saveState === 'saving' ? 'Đang lưu…' : saveState === 'saved' ? saved : 'Chưa lưu'}
        </p>
      </header>

      {/* The region has no box of its own, so the one-line player can stay in view down the whole exercise. */}
      <section aria-label="Audio" className={styles.audioRegion}>
        {audio.url ? (
          <ExerciseBookAudioV2 src={audio.url} version={audioVersion} title={title} label="Audio của bài tập" failed={audioFailed} dock
            onError={onAudioError} onPlay={onPlay} onRetry={onReloadAudio} />
        ) : <Notice live="none">Chưa có audio cho bài tập này.</Notice>}
        {audioNote ? <p className={styles.rowMeta} role="status">{audioNote}</p> : null}
      </section>

      {frozen ? <Notice kind="error" title="Bài này không sửa hay nộp được nữa.">{frozen}</Notice> : null}

      <div className={styles.columns}>
        <div className={styles.stack} onFocus={showWholeField}>
          {itemSections(items).map((section) => (
            <section key={section[0].source_item_id} aria-labelledby={`${fieldId(section[0])}-head`}>
              <h2 className={styles.sectionTitle} id={`${fieldId(section[0])}-head`}>{sectionTitle(section)}</h2>
              {section[0].instruction ? <p className={styles.instruction}>{section[0].instruction}</p> : null}
              {section.map((item) => (
                <AnswerRow key={item.source_item_id} item={item} value={answers[item.q_num] || ''} disabled={locked} onChange={onChange} />
              ))}
            </section>
          ))}
        </div>
        <aside className={styles.aside} aria-label="Câu đã trả lời">
          <section className={cx(styles.panel, styles.sticky)}>
            <h2 className={styles.panelTitle}>Câu đã trả lời</h2>
            <p className={styles.count}>{items.length - blanks.length} trên {items.length}</p>
            <ul className={styles.map}>
              {items.map((item) => {
                const blank = blanks.includes(item);
                return (
                  <li key={item.source_item_id}>
                    <button type="button" className={cx(styles.mapCell, !blank && styles.mapDone)}
                      aria-label={`${itemLabel(item)}, ${blank ? 'còn trống' : 'đã trả lời'}`}
                      onClick={() => document.getElementById(fieldId(item))?.focus()}>
                      {item.source_display_number}
                    </button>
                  </li>
                );
              })}
            </ul>
            <p className={styles.rowMeta}>Ô chưa tô màu là câu còn trống.</p>
          </section>
        </aside>
      </div>

      {saveState === 'error' && !frozen ? (
        <Notice kind="warning" title={unsavedItems.length ? `Chưa lưu được câu ${numbers(unsavedItems)}.` : 'Chưa lưu được câu trả lời.'}
          action={<Button variant="secondary" onClick={onRetrySave}>Thử lưu lại</Button>}>
          {saveError} Câu trả lời vẫn nằm trên trang; chưa nộp được cho tới khi lưu xong.
        </Notice>
      ) : null}
      {submitError ? <Notice kind="error" title="Chưa nộp được bài.">{submitError}</Notice> : null}

      <div className={styles.submitBar}>
        <BackToListV2 />
        <div className={styles.actionRow}>
          <span className={styles.rowMeta}>{blanks.length ? `Còn ${blanks.length} câu trống` : 'Đã trả lời hết các câu'}</span>
          <Button disabled={Boolean(frozen)} loading={submitting} loadingLabel="Đang nộp…" onClick={onSubmit}>Nộp bài</Button>
        </div>
      </div>
      <ConfirmDialog open={confirming} emphasis="cancel" title={`Còn ${blanks.length} câu chưa trả lời`}
        body={`Các câu còn trống: ${numbers(blanks)}. Nộp rồi thì lượt này không sửa được nữa.`}
        cancelLabel="Tiếp tục làm" confirmLabel={`Nộp với ${blanks.length} câu trống`} onCancel={onCancelConfirm} onConfirm={onConfirm} />
    </>
  );
}
