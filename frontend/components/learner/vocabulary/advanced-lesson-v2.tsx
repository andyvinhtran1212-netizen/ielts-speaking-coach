'use client';

// v2 of /course/vocabulary (sheet TuVungHocVien, "Advanced Vocabulary"): six
// required steps in order, then Writing and Speaking as reference.
import {
  STAGES, useAdvancedVocabularyLesson,
  type Stage,
} from '@/app/(authed-advanced-vocab)/course/vocabulary/advanced-vocabulary-lesson';
import { Button } from '@/components/ui/button';
import { cx } from '@/components/ui/cx';
import { Notice } from '@/components/ui/notice';
import { useLocationSearch } from '@/components/learner/skill-hub/use-learner-v2';

import { ListLoading, PracticeListFrame } from '../practice-list/practice-list';
import {
  ListeningStage, PracticeQuestions, PracticeStart, ReadingStage, RewriteStage, SpeakingStage, WordsStage, WritingStage,
} from './advanced-lesson-stages';
import { useFocusOnChange, VocabSection } from './vocab-section';
import styles from './vocabulary-v2.module.css';

type Lesson = ReturnType<typeof useAdvancedVocabularyLesson>;

const COURSE = { label: 'Lộ trình', href: '/course' };
const CLASS = { label: 'Lớp của tôi', href: '/course/assigned' };
const REFERENCE: Partial<Record<Stage, string>> = { writing: 'Phân tích Writing', speaking: 'Gợi ý Speaking' };
const STEPS = STAGES.filter((item) => !REFERENCE[item.id]);
const NAMES: Partial<Record<Stage, string>> = { vocabulary: 'Học từ', controlled_rewrite: 'Viết lại câu' };
const nameOf = (id: Stage) => REFERENCE[id] || NAMES[id] || STAGES.find((item) => item.id === id)?.label || '';

function StepNav({ lesson }: { lesson: Lesson }) {
  const { stage, setStage, completed, isUnlocked } = lesson;
  return (
    <nav aria-label="Các bước của bài học" className={styles.steps}>
      <ol className={styles.stepList}>
        {STEPS.map((item, index) => {
          const open = isUnlocked(item.id);
          const state = completed.has(item.id) ? 'Xong' : open ? 'Đang mở' : 'Chưa mở';
          return (
            <li key={item.id}>
              <button
                type="button"
                className={cx(styles.step, stage === item.id && styles.stepOn)}
                aria-current={stage === item.id ? 'step' : undefined}
                disabled={!open}
                onClick={() => setStage(item.id)}
              >
                <span className={styles.stepName}>{index + 1}. {nameOf(item.id)}</span>
                <span className={styles.stepState}>{state}</span>
              </button>
            </li>
          );
        })}
      </ol>
      {isUnlocked('writing') ? (
        <p className={styles.reference}>
          <span className={styles.note}>Tham khảo, không nộp bài:</span>
          {(Object.keys(REFERENCE) as Stage[]).map((id) => (
            <Button key={id} variant="text" aria-current={stage === id ? 'step' : undefined} onClick={() => setStage(id)}>{nameOf(id)}</Button>
          ))}
        </p>
      ) : (
        <p className={styles.note}>Xong đủ sáu bước thì mở thêm phần tham khảo Writing và Speaking.</p>
      )}
    </nav>
  );
}

function StageBody({ lesson }: { lesson: Lesson }) {
  const { data, stage, setStage, completed, savedSection } = lesson;
  if (!data) return null;
  const { activities, practice } = data.lesson;
  const readOnly = data.assignment.accepting === false;
  switch (stage) {
    case 'vocabulary':
      return <WordsStage data={data} readOnly={readOnly} onDone={lesson.completeVocabulary} />;
    case 'practice_1':
    case 'practice_2':
      return practice[stage]?.length ? (
        <PracticeQuestions
          stage={stage}
          data={data}
          onAnswer={lesson.answerPractice(stage)}
          onDone={() => setStage(stage === 'practice_1' ? 'practice_2' : 'reading')}
        />
      ) : <PracticeStart readOnly={readOnly} onStart={() => lesson.startPractice(stage)} />;
    case 'reading':
      return (
        <ReadingStage
          content={activities.reading}
          completed={completed.has('reading')}
          saved={savedSection('reading')}
          draft={lesson.drafts.reading}
          onSubmit={lesson.submitReading}
          onContinue={() => setStage('controlled_rewrite')}
        />
      );
    case 'controlled_rewrite':
      return (
        <RewriteStage
          activity={activities.controlled_rewrite}
          completed={completed.has('controlled_rewrite')}
          draft={lesson.drafts.controlled_rewrite}
          onReveal={lesson.revealRewrite}
          onRefresh={lesson.refreshCanonicalLesson}
          onContinue={() => setStage('listening')}
        />
      );
    case 'listening':
      return (
        <ListeningStage
          content={activities.listening}
          completed={completed.has('listening')}
          saved={savedSection('listening')}
          draft={lesson.drafts.listening}
          retryDraft={lesson.drafts.listening_retry}
          onSubmit={lesson.submitListening}
          onRetry={lesson.retryListening}
          onContinue={() => setStage('writing')}
        />
      );
    case 'writing':
      return <WritingStage activity={activities.writing} onContinue={() => setStage('speaking')} />;
    default:
      return <SpeakingStage activity={activities.speaking} />;
  }
}

export function AdvancedLessonV2() {
  const lesson = useAdvancedVocabularyLesson();
  const { status, phase, data, stage, error, errorHeadingRef, inlineErrorRef, load, completed } = lesson;
  const ready = status === 'signed-in' && phase === 'ready' && data ? data : null;
  const top = useFocusOnChange(ready ? stage : null);
  const done = STEPS.filter((item) => completed.has(item.id)).length;
  const step = STEPS.findIndex((item) => item.id === stage);

  return (
    <PracticeListFrame
      title={ready ? ready.lesson.title : 'Bài học từ vựng nâng cao'}
      lede={ready ? `Đã xong ${done} trên ${STEPS.length} bước. Mỗi bước được lưu riêng; bài này không có điểm tổng.` : ''}
      section={COURSE}
      parents={[CLASS]}
      path={`/course/vocabulary${useLocationSearch()}`}
    >
      {!ready && phase !== 'error' ? <ListLoading title="Đang mở bài học" /> : null}
      {status === 'signed-in' && phase === 'error' ? (
        <div className={styles.sections}>
          <div ref={errorHeadingRef} tabIndex={-1} className={styles.swap}>
            <Notice
              kind="error"
              live="alert"
              title="Chưa mở được bài học."
              action={<Button variant="secondary" size="sm" onClick={() => void load()}>Thử lại</Button>}
            >
              {error}
            </Notice>
          </div>
          <p className={styles.actions}><Button variant="secondary" href={CLASS.href}>Về lớp của tôi</Button></p>
        </div>
      ) : null}
      {ready ? (
        <div className={styles.sections}>
          <StepNav lesson={lesson} />
          {ready.assignment.accepting === false ? (
            <Notice title="Bài này chỉ còn xem lại.">Bài đã đóng, bạn không làm thêm được. Phần đã lưu vẫn còn nguyên.</Notice>
          ) : null}
          {error ? (
            <div ref={inlineErrorRef} tabIndex={-1} className={styles.swap}>
              <Notice
                kind="error"
                live="alert"
                title="Thao tác vừa rồi chưa lưu được."
                action={<Button variant="secondary" size="sm" onClick={() => void load()}>Tải lại phần đã lưu</Button>}
              >
                {error}
              </Notice>
            </div>
          ) : null}
          <div ref={top} tabIndex={-1} className={styles.swap}>
            <VocabSection title={nameOf(stage)} count={step < 0 ? undefined : `Bước ${step + 1} trên ${STEPS.length}`}>
              <StageBody key={stage} lesson={lesson} />
            </VocabSection>
          </div>
        </div>
      ) : null}
    </PracticeListFrame>
  );
}
