'use client';

// v2 of one lesson (/vocabulary/learn/[unitSlug], sheets TuVungHocVien and
// BaiTapTuVungNguPhap "Sau khi chấm"). Loading, grading and the retry id come
// from the same hooks as the old lesson, so an answer is saved the same way.
import {
  text, useVocabTask, useVocabUnit,
  type Task, type UnitPayload,
} from '@/app/(authed-vocab-curated)/vocabulary/learn/[unitSlug]/vocab-unit-lesson';
import { Button } from '@/components/ui/button';
import { ChoiceGroup } from '@/components/ui/choice-group';
import { cx } from '@/components/ui/cx';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { TextArea } from '@/components/ui/text-area';
import { TextField } from '@/components/ui/text-field';
import { EXAM_TEXT_INPUT_PROPS, hasVietnameseLetters, TELEX_WARNING_TEXT } from '@/lib/exam-text-input';
import { vocabDimensionLabel, vocabMasteryStateLabel } from '@/lib/learning-labels.mjs';
import { nextCuratedUnitHref, type NextCuratedUnit } from '@/lib/vocab-unit-next.mjs';

import { ListError, ListLoading, PracticeListFrame } from '../practice-list/practice-list';
import { VOCABULARY_PARENT, VocabSection } from './vocab-section';
import styles from './vocabulary-v2.module.css';

const LEARN = { label: 'Học từ có chủ đích', href: '/vocabulary/learn' };
const MAX_ANSWER = 1200;

function TaskItem({ task, step, total }: { task: Task; step: number; total: number }) {
  const { answer, pending, result, error, options, changeAnswer, submit } = useVocabTask(task);
  const field = { label: task.prompt, value: answer, disabled: pending, maxLength: MAX_ANSWER, onChange: (value: string) => changeAnswer(value) };
  return (
    <li className={styles.task}>
      <p className={styles.note}>Bước {step} trên {total} · {vocabDimensionLabel(task.dimension)}</p>
      <form className={styles.form} onSubmit={submit}>
        {options.length ? (
          <ChoiceGroup
            mode="single"
            legend={task.prompt}
            options={options.map((option) => ({ ...option, disabled: pending }))}
            value={answer}
            onChange={changeAnswer}
          />
        ) : task.task_type === 'productive_transfer' ? (
          <TextArea {...field} {...EXAM_TEXT_INPUT_PROPS} spellCheck rows={4} placeholder="Viết câu bạn sẽ nói" />
        ) : (
          <TextField {...field} {...EXAM_TEXT_INPUT_PROPS} hint={hasVietnameseLetters(answer) ? TELEX_WARNING_TEXT : undefined} />
        )}
        <Button type="submit" variant="secondary" disabled={!answer.trim() || pending} className={styles.submit}>
          {pending ? 'Đang chấm…' : 'Kiểm tra'}
        </Button>
      </form>
      {error ? <Notice kind="error" live="alert">{error}</Notice> : null}
      <div role="status">
        {result ? (
          <div className={cx(styles.result, result.correct ? styles.right : styles.wrong)}>
            <p className={styles.text}><strong>{result.correct ? 'Đúng.' : 'Chưa đúng.'}</strong> {result.feedback_vi || result.explanation_vi}</p>
            {!result.correct && result.model_answer ? <p className={styles.text}>Mẫu tham khảo: <strong>{result.model_answer}</strong></p> : null}
            {result.mastery?.state ? <p className={styles.note}>Mức thuộc: {vocabMasteryStateLabel(result.mastery.state)}</p> : null}
          </div>
        ) : null}
      </div>
    </li>
  );
}

function Concept({ label, head, body }: { label: string; head: string; body: string }) {
  if (!head && !body) return null;
  return (
    <div>
      <dt>{label}</dt>
      <dd>
        {head ? <p className={styles.conceptHead}>{head}</p> : null}
        {body ? <p className={styles.text}>{body}</p> : null}
      </dd>
    </div>
  );
}

function Examples({ value }: { value: unknown }) {
  const examples = Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    : [];
  if (!examples.length) return null;
  return (
    <VocabSection title="Ví dụ">
      <ul className={styles.examples}>
        {examples.map((example, index) => (
          <li key={index}>
            <p className={styles.conceptHead} lang="en">{String(example.en || '')}</p>
            <p className={styles.text}>{String(example.vi || '')}</p>
            {example.note_vi ? <p className={styles.note}>{String(example.note_vi)}</p> : null}
          </li>
        ))}
      </ul>
    </VocabSection>
  );
}

function Lesson({ unit, nextUnit }: { unit: UnitPayload; nextUnit: NextCuratedUnit | null }) {
  const content = unit.content || {};
  const sources = (unit.sources || []).filter((source) => source.url?.startsWith('https://'));
  const memory = text(content, 'memory_hook_vi');
  return (
    <div className={styles.sections}>
      <VocabSection title={unit.display_headword} count={unit.target_level}>
        <dl className={styles.concepts}>
          <Concept label="Nghĩa" head={text(content, 'meaning_vi')} body={text(content, 'sense')} />
          <Concept label="Cấu trúc" head={text(content, 'construction')} body={text(content, 'usage_vi')} />
          <Concept label="Lỗi hay gặp" head="" body={text(content, 'why_vietnamese_learners_struggle')} />
          <Concept label="Phân biệt" head="" body={text(content, 'contrast_vi')} />
          <Concept label="Mẹo ghi nhớ" head="" body={memory} />
        </dl>
      </VocabSection>
      <Examples value={content.examples} />
      <VocabSection title="Luyện tập" count={`${unit.tasks.length} bước`}>
        <ol className={styles.tasks}>
          {unit.tasks.map((task, index) => <TaskItem key={task.id} task={task} step={index + 1} total={unit.tasks.length} />)}
        </ol>
      </VocabSection>
      <VocabSection title="Bước tiếp theo">
        <p className={styles.actions}>
          {nextUnit
            ? <Button href={nextCuratedUnitHref(nextUnit)}>{`Bài kế: ${nextUnit.label}`}</Button>
            : <Button href={VOCABULARY_PARENT.href}>Về Từ vựng</Button>}
          <Button variant="secondary" href={LEARN.href}>Về danh sách bài học</Button>
        </p>
      </VocabSection>
      {sources.length ? (
        <p className={styles.sources}>
          Nguồn biên tập:{' '}
          {sources.map((source, index) => (
            <a href={source.url} target="_blank" rel="noreferrer" key={`${source.url}:${index}`}>{source.title || source.url}</a>
          ))}
        </p>
      ) : null}
    </div>
  );
}

export function VocabUnitV2({ unitSlug }: { unitSlug: string }) {
  const { unit, nextUnit, error, locked, reload } = useVocabUnit(unitSlug);
  return (
    <PracticeListFrame
      title={unit ? unit.title_vi || unit.display_headword : 'Bài học từ vựng'}
      lede={unit?.learning_goal_vi ?? ''}
      parents={[VOCABULARY_PARENT, LEARN]}
      path={`/vocabulary/learn/${encodeURIComponent(unitSlug)}`}
    >
      {unit ? <Lesson unit={unit} nextUnit={nextUnit} /> : null}
      {!unit && !error ? <ListLoading title="Đang tải bài học từ vựng" /> : null}
      {!unit && error && locked ? (
        <PageState
          kind="locked"
          label="Chưa mở"
          title={error}
          action={<Button variant="secondary" href={VOCABULARY_PARENT.href}>Về Từ vựng</Button>}
        />
      ) : null}
      {!unit && error && !locked ? <ListError title="Chưa tải được bài học này." onRetry={reload} /> : null}
    </PracticeListFrame>
  );
}
