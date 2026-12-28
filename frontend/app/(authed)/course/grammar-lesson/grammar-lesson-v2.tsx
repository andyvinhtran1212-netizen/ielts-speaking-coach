'use client';

// `/course/grammar-lesson` for learner_v2 (sheet NguPhapHocVien, screen 2).
// Same lesson, answers and unsent drafts as the old page through
// `useAssignedGrammarLesson`.
import { GrammarLessonFeedback, GrammarText } from '@/components/grammar-lesson-feedback';
import { LearnerPage, PageBlock, RetryNotice } from '@/components/learner/learner-page';
import page from '@/components/learner/learner-page.module.css';
import sheet from '@/components/learner/learner-result.module.css';
import work from '@/components/learner/learner-work.module.css';
import { Button } from '@/components/ui/button';
import { ChoiceGroup } from '@/components/ui/choice-group';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { ProgressBar } from '@/components/ui/progress-bar';
import { TextArea } from '@/components/ui/text-area';
import { grammarLessonLabel, grammarQuestionFormatLabel } from '@/lib/learning-labels.mjs';

import styles from './grammar-lesson-v2.module.css';
import { useUnsentAnswers } from './use-unsent-answers';
import {
  DRAFT_DIFFERS, DRAFT_RESTORED, LessonNotes, draftNote, lessonLinks, useAssignedGrammarLesson, type Lesson,
} from './workspace';

type Work = ReturnType<typeof useAssignedGrammarLesson>;

const CRUMBS = [{ label: 'Lớp của tôi', href: '/course/assigned' }, { label: 'Bài ngữ pháp' }];
const dueText = (value: string) => new Intl.DateTimeFormat('vi-VN', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Ho_Chi_Minh',
}).format(new Date(value));

function statusLine(lesson: Lesson, remaining: number, objectiveCount: number) {
  switch (lesson.status) {
    case 'scheduled': return 'Bài chưa đến giờ mở.';
    case 'paused': return 'Bài đang tạm khoá. Tiến độ đã lưu vẫn được giữ lại.';
    case 'expired': return 'Bài đã hết hạn. Những câu đã làm vẫn được giữ để xem lại.';
    case 'in_progress': return `Còn ${remaining} câu. Mỗi câu được lưu khi bạn kiểm tra đáp án hoặc lưu bài viết.`;
    case 'completed': return `Đã hoàn thành: đúng ${lesson.correct_count} trên ${objectiveCount} câu${lesson.writing_count
      ? ` trắc nghiệm. Phần viết: đã lưu ${lesson.writing_answered_count} trên ${lesson.writing_count} câu, chưa chấm điểm`
      : ''}. Xem lại phần chữa bài bên dưới.`;
    default: return '';
  }
}

function Question({ work: run, lesson, question, index }: {
  work: Work; lesson: Lesson; question: Lesson['questions'][number]; index: number;
}) {
  const links = lessonLinks(lesson);
  const writing = question.type === 'writing';
  const answered = writing ? question.answer_text != null : question.selected_index != null;
  const locked = run.busy || !lesson.can_submit;
  const choice = answered ? question.selected_index : run.choices[question.id];
  const draft = writing ? run.drafts[question.id] || '' : '';
  const note = draft ? draftNote(!run.notKept[question.id], lesson.can_submit) : undefined;
  const ready = writing ? Boolean(draft.trim()) : run.choices[question.id] != null;
  return (
    <li className={work.question} data-question={question.id}>
      <div className={page.rowText}>
        <h3 className={page.itemTitle}>Câu {index + 1}{question.supplementary ? ' · Viết bổ sung' : ''}</h3>
        {lesson.content_version === 'v3' ? (
          <p className={page.meta}>{grammarQuestionFormatLabel(question.supplementary ? { ...question, supplementary: false } : question)}</p>
        ) : null}
      </div>
      <div className={`${work.markdown} ${styles.prewrap}`}><GrammarText value={question.prompt} /></div>
      {writing ? (
        <>
          {question.output_requirements ? (
            <div className={`${work.markdown} ${styles.prewrap}`}><p><strong>Yêu cầu bài viết</strong></p><GrammarText value={question.output_requirements} /></div>
          ) : null}
          {answered ? null : (
            <div>
              <TextArea label={`Bài viết câu ${index + 1}`} rows={5} maxLength={8000} disabled={run.busy || (!lesson.can_submit && !draft)}
                hint={note} readOnlyReason={lesson.can_submit ? undefined : note}
                value={draft} onChange={(value) => run.setDraft(question.id, value)} />
              <div role="status">{run.restored.includes(question.id) ? <p className={page.meta}>{DRAFT_RESTORED}</p> : null}</div>
            </div>
          )}
        </>
      ) : (
        <ChoiceGroup mode="single" name={`answer-${question.id}`} legend={answered ? 'Bạn đã chọn' : 'Chọn một đáp án'}
          value={choice == null ? '' : String(choice)}
          onChange={(value) => run.setChoices((prev) => ({ ...prev, [question.id]: Number(value) }))}
          options={question.options.map((option, optionIndex) => ({
            value: String(optionIndex), label: `${String.fromCharCode(65 + optionIndex)}. ${option}`, disabled: answered || locked,
          }))} />
      )}
      {!answered && lesson.can_submit ? (
        <div className={sheet.actions}>
          <Button variant="secondary" disabled={run.busy || !ready} onClick={() => void run.answer(question)}>
            {run.busy ? 'Đang lưu…' : writing ? 'Lưu và đối chiếu' : 'Kiểm tra câu này'}
          </Button>
        </div>
      ) : null}
      {answered ? (
        <div id={`feedback-${question.id}`} tabIndex={-1} className={`${work.markdown} ${styles.feedback}`}>
          <GrammarLessonFeedback question={question} wikiHref={links.wikiReviewHref} wikiLabel={links.wikiReviewLabel} quizHref={links.quizPracticeHref} />
        </div>
      ) : null}
      {answered && draft ? (
        <>
          <TextArea label={`Bản trên máy này, câu ${index + 1}`} rows={5} value={draft} readOnlyReason={DRAFT_DIFFERS} />
          <div className={sheet.actions}>
            <Button variant="secondary" onClick={() => run.dropDraft(question.id)}>Bỏ bản này</Button>
          </div>
        </>
      ) : null}
    </li>
  );
}

function LessonView({ work: run, lesson }: { work: Work; lesson: Lesson }) {
  const {
    article, articleHref, wikiReviewHref, wikiReviewLabel, quizPracticeHref, remaining, hasTeaching, objectiveCount,
  } = lessonLinks(lesson);
  const status = statusLine(lesson, remaining, objectiveCount);
  return (
    <LearnerPage title={`${grammarLessonLabel(lesson.lesson_id)} · ${lesson.title}`} lead={lesson.focus} crumbs={CRUMBS}>
      <div className={work.form}>
        <ProgressBar label="Đã làm" value={lesson.answered_count} total={lesson.question_count} unit="câu"
          note={[
            lesson.due_at ? `Hạn: ${dueText(lesson.due_at)}` : '',
            lesson.writing_count
              ? `${objectiveCount} câu trắc nghiệm, ${lesson.writing_count} câu viết${lesson.supplementary_count ? ` (gồm ${lesson.supplementary_count} câu viết bổ sung)` : ''}`
              : '',
          ].filter(Boolean).join(' · ') || undefined} />
        {lesson.instructions ? (
          <section className={page.rowText} aria-labelledby="instructions">
            <h2 id="instructions" className={page.groupTitle}>Lời dặn của giáo viên</h2>
            <p className={sheet.prose}>{lesson.instructions}</p>
          </section>
        ) : null}
      </div>

      <PageBlock id="read" title="1. Đọc bài ngữ pháp" note="Mở lại bất kỳ lúc nào">
        {lesson.learning_objectives?.length ? (
          <div className={sheet.column}>
            <h3 className={page.groupTitle}>Mục tiêu luyện tập</h3>
            <ul className={sheet.points}>{lesson.learning_objectives.map((objective) => <li key={objective}>{objective}</li>)}</ul>
          </div>
        ) : null}
        {lesson.lesson_notes ? <div className={work.markdown}><LessonNotes key={lesson.lesson_notes} value={lesson.lesson_notes} /></div> : null}
        {articleHref ? (
          <div className={sheet.actions}>
            <Button href={articleHref} target="_blank" rel="noopener noreferrer" variant="secondary">Mở {article?.title} (tab mới)</Button>
          </div>
        ) : null}
        {hasTeaching ? null : <Notice kind="warning" title="Tài liệu bài học hiện chưa sẵn sàng." />}
      </PageBlock>

      <PageBlock id="practice" title="2. Luyện tập">
        {status ? <p role="status" className={work.narrow}>{status}</p> : null}
        {lesson.status === 'not_started' ? (
          <div className={sheet.actions}>
            <Button onClick={() => void run.start()} disabled={!hasTeaching} loading={run.busy} loadingLabel="Đang mở…">Bắt đầu luyện tập</Button>
          </div>
        ) : null}
        {run.error ? (
          <Notice kind="error" title="Chưa gửi được."
            action={<Button variant="secondary" size="sm" onClick={() => void run.reload()}>Tải lại bài</Button>}>
            {run.error}
          </Notice>
        ) : null}
        {lesson.questions.length ? (
          <ol className={page.list}>
            {lesson.questions.map((question, index) => (
              <Question key={question.id} work={run} lesson={lesson} question={question} index={index} />
            ))}
          </ol>
        ) : null}
      </PageBlock>

      {lesson.status === 'completed' ? (
        <PageBlock id="next" title="Làm gì tiếp">
          <div className={sheet.actions}>
            <Button href={wikiReviewHref}>{wikiReviewLabel}</Button>
            <Button href={quizPracticeHref} variant="secondary">Luyện quiz ngữ pháp</Button>
            <Button href="/course/assigned" variant="secondary">Về Lớp của tôi</Button>
          </div>
        </PageBlock>
      ) : null}
    </LearnerPage>
  );
}

export function GrammarLessonV2() {
  const run = useAssignedGrammarLesson();
  useUnsentAnswers(run);
  if (run.lesson && run.authStatus === 'signed-in' && !run.loading) return <LessonView work={run} lesson={run.lesson} />;
  const waiting = run.authStatus === 'initial-loading' || run.loading;
  return (
    <LearnerPage title="Bài ngữ pháp được giao" crumbs={CRUMBS}>
      {waiting ? <PageState kind="loading" title="Đang tải bài ngữ pháp" />
        : run.authStatus === 'signed-out' ? (
          <PageState kind="empty" label="Cần đăng nhập" title="Đăng nhập để mở bài ngữ pháp được giao."
            action={<Button href="/login">Đăng nhập</Button>} />
        ) : !run.itemId ? (
          <PageState kind="empty" title="Đường dẫn này chưa cho biết bài nào được giao."
            body="Hãy mở bài từ trang Lớp của tôi." action={<Button href="/course/assigned">Về Lớp của tôi</Button>} />
        ) : (
          <>
            <RetryNotice title="Chưa mở được bài này." onRetry={() => void run.reload()}>{run.error || 'Không tìm thấy bài này.'}</RetryNotice>
            <div className={sheet.actions}><Button href="/course/assigned" variant="secondary">Về Lớp của tôi</Button></div>
          </>
        )}
    </LearnerPage>
  );
}
