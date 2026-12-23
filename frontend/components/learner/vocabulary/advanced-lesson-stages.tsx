'use client';

// The steps of an Advanced Vocabulary lesson in the v2 look. State, saves and
// retries are the hooks of the old lesson; only the drawing is new.
import { useState } from 'react';

import {
  DRAFT_KEPT_TEXT, useControlledRewriteStage, useListeningStage, usePracticeStage, useReadingStage, useVocabularyStage,
  type Json,
} from '@/app/(authed-advanced-vocab)/course/vocabulary/advanced-vocabulary-lesson';
import type { PartDraft } from '@/app/(authed-advanced-vocab)/course/vocabulary/use-lesson-drafts';
import { Button } from '@/components/ui/button';
import { cx } from '@/components/ui/cx';
import { Notice } from '@/components/ui/notice';
import { ProgressBar } from '@/components/ui/progress-bar';
import { Tabs } from '@/components/ui/tabs';
import { TextField } from '@/components/ui/text-field';
import { VocabEntry } from '@/components/ui/vocab-entry';
import { VocabularyAudioButton } from '@/components/vocabulary-audio-button';
import { buildSpeakingLadders, readingSupportLines } from '@/lib/advanced-vocabulary-model.mjs';
import { EXAM_TEXT_INPUT_PROPS, hasVietnameseLetters, TELEX_WARNING_TEXT } from '@/lib/exam-text-input';

import { Blocks, BlockSections, Fold, isBlank, LessonQuestion, plainPrompt, Result } from './advanced-lesson-parts';
import { useFocusOnChange } from './vocab-section';
import styles from './vocabulary-v2.module.css';

/** A failed save: the lesson has already put the error above the step and moved the focus there. */
const shownAbove = (save: Promise<unknown>) => { save.catch(() => {}); };

type Answers = Record<string, any>;
type Practice = 'practice_1' | 'practice_2';

const filledCount = (questions: Json[], answers: Answers) => (
  questions.filter((question) => !isBlank(answers[String(question.question_number)])).length
);
const rowOf = (rows: Json[] | undefined, id: string) => rows?.find((row) => row.id === id);
const withoutSlashes = (value: unknown) => String(value || '').replace(/^\/+|\/+$/g, '');

function Listen({ url, label, children }: { url?: string | null; label: string; children: string }) {
  return <VocabularyAudioButton url={url} label={label} className={styles.listen}>{children}</VocabularyAudioButton>;
}

export function WordsStage({ data, readOnly, onDone }: { data: Json; readOnly: boolean; onDone: (ids: string[]) => Promise<void> }) {
  const { words, word, index, flipped, setFlipped, seen, busy, move, finish } = useVocabularyStage(data, onDone);
  if (!word) return <p className={styles.text}>Bài này chưa có từ nào.</p>;
  const last = index >= words.length - 1;
  const listen = <Listen url={word.audio_headword} label={`Nghe từ ${word.headword}`}>Nghe phát âm</Listen>;
  return (
    <div className={styles.stage}>
      <ProgressBar label={`Thẻ ${index + 1} trên ${words.length}`} value={seen.size} total={words.length} unit="từ đã xem" note={word.level} />
      {flipped ? (
        <VocabEntry
          headword={word.headword}
          ipa={withoutSlashes(word.pronunciation)}
          pos={word.part_of_speech}
          defEn={word.definition_en}
          defVi={word.definition_vi}
          example={word.example}
          collocations={word.collocations || []}
          audio={listen}
          actions={(
            <div className={styles.stage}>
              <Listen url={word.audio_example} label={`Nghe câu ví dụ của ${word.headword}`}>Nghe câu ví dụ</Listen>
              {word.memory_hook ? <p className={styles.text}><strong>Mẹo ghi nhớ:</strong> {word.memory_hook}</p> : null}
              {word.common_error ? <p className={styles.text}><strong>Lỗi hay gặp:</strong> {word.common_error}</p> : null}
            </div>
          )}
        />
      ) : (
        <article className={styles.cardFront} aria-label={word.headword}>
          <h3 className={styles.cardWord} lang="en">{word.headword}</h3>
          <p className={styles.note}>
            <span className="av2-ipa" lang="en">{word.pronunciation}</span>
            {word.part_of_speech ? ` · ${word.part_of_speech}` : ''}
          </p>
          {listen}
        </article>
      )}
      <p className={styles.actions}>
        <Button variant="secondary" onClick={() => setFlipped((value) => !value)}>{flipped ? 'Lật lại mặt trước' : 'Lật thẻ để xem nghĩa'}</Button>
        <Button variant="secondary" disabled={index === 0} onClick={() => move(-1)}>Thẻ trước</Button>
        {last ? (
          <Button disabled={readOnly || seen.size < words.length || busy} onClick={() => shownAbove(finish())}>
            {readOnly ? 'Bài chỉ xem lại' : busy ? 'Đang lưu…' : 'Xong bước học từ'}
          </Button>
        ) : <Button onClick={() => move(1)}>Thẻ tiếp theo</Button>}
      </p>
    </div>
  );
}

export function PracticeStart({ readOnly, onStart }: { readOnly: boolean; onStart: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const start = async () => {
    setBusy(true);
    try { await onStart(); } finally { setBusy(false); }
  };
  return (
    <div className={styles.stage}>
      <p className={styles.text}>Khi bạn bắt đầu, hệ thống giữ một bộ câu cố định cho bài này. Tải lại trang hay đổi máy vẫn làm tiếp đúng bộ câu đó.</p>
      <p className={styles.actions}>
        <Button disabled={busy || readOnly} onClick={() => shownAbove(start())}>
          {readOnly ? 'Bài chỉ xem lại' : busy ? 'Đang chuẩn bị…' : 'Bắt đầu luyện tập'}
        </Button>
      </p>
    </div>
  );
}

export function PracticeQuestions({ stage, data, onAnswer, onDone }: {
  stage: Practice;
  data: Json;
  onAnswer: (qid: string, answer: any, responseTimeMs: number) => Promise<Json>;
  onDone: () => void;
}) {
  const {
    questions, question, index, firstOpen, answer, setAnswer, answerMissing, feedback, busy, doneCount, submit, next,
  } = usePracticeStage(stage, data, onAnswer, onDone);
  const top = useFocusOnChange(String(index));
  if (firstOpen === -1 && !feedback) {
    return (
      <div className={styles.stage}>
        <p className={styles.text}><strong>Bạn đã làm xong bước này.</strong> Cả {questions.length} câu trả lời đã được lưu, không cần làm lại.</p>
        <p className={styles.actions}><Button onClick={onDone}>Sang bước tiếp theo</Button></p>
      </div>
    );
  }
  return (
    <div ref={top} tabIndex={-1} className={cx(styles.swap, styles.stage)}>
      <ProgressBar label={`Câu ${index + 1} trên ${questions.length}`} value={doneCount} total={questions.length} unit="câu đã làm" />
      {question.audio_url ? <Listen url={question.audio_url} label="Nghe từ trong câu hỏi">Nghe từ</Listen> : null}
      <LessonQuestion
        key={question.item_id}
        question={question}
        label={plainPrompt(question.prompt) || `Câu ${index + 1}`}
        value={answer}
        disabled={Boolean(feedback) || busy}
        onChange={setAnswer}
      />
      <div role="status">
        {feedback ? (
          <Result correct={feedback.is_correct}>
            {feedback.explanation ? <p className={styles.text}>{plainPrompt(feedback.explanation)}</p> : null}
            {feedback.note ? <p className={styles.text}><strong>Lưu ý:</strong> {plainPrompt(feedback.note)}</p> : null}
          </Result>
        ) : null}
      </div>
      <p className={styles.actions}>
        {feedback
          ? <Button onClick={next}>{index === questions.length - 1 ? 'Sang bước tiếp theo' : 'Câu tiếp theo'}</Button>
          : <Button disabled={busy || answerMissing} onClick={() => shownAbove(submit())}>{busy ? 'Đang kiểm tra…' : 'Kiểm tra'}</Button>}
      </p>
    </div>
  );
}

/** Shared instructions and answer banks; indented or arrow lines are a drawing and keep their spacing. */
function ReadingMaterial({ content }: { content: Json }) {
  const rows: { drawing: boolean; lines: string[] }[] = [];
  for (const value of readingSupportLines(content) as string[]) {
    const line = String(value || '');
    const drawing = /^\s{2,}\S/.test(line) || /[╔╗╚╝╧═─│↑↓←→]/.test(line);
    const current = rows[rows.length - 1];
    if (drawing && current?.drawing) current.lines.push(line);
    else rows.push({ drawing, lines: [line] });
  }
  return (
    <>
      {rows.map((row, index) => (row.drawing
        ? <pre key={index} className={styles.drawing} role="region" tabIndex={0} aria-label="Sơ đồ cho câu hỏi Reading">{row.lines.join('\n')}</pre>
        : <p key={index} className={styles.text} lang="en">{row.lines[0]}</p>))}
    </>
  );
}

export function ReadingStage({ content, completed, saved, draft, onSubmit, onContinue }: {
  content: Json;
  completed: boolean;
  saved?: Json;
  draft: PartDraft;
  onSubmit: (answers: Json, seconds: number) => Promise<Json>;
  onContinue: () => void;
}) {
  const { answers, setAnswers, result, busy, groups, submit } = useReadingStage(content, saved, onSubmit, draft);
  const [pane, setPane] = useState<'passage' | 'questions'>('passage');
  const questions: Json[] = content.questions || [];
  const filled = filledCount(questions, answers);
  const panes = [
    { id: 'passage' as const, label: 'Bài đọc' },
    { id: 'questions' as const, label: `Câu hỏi · ${filled}/${questions.length}` },
  ];
  return (
    <div className={styles.stage}>
      <div role="group" aria-label="Chọn phần hiện trên màn hình" className={styles.panes}>
        {panes.map((item) => (
          <button key={item.id} type="button" className={styles.pane} aria-pressed={pane === item.id} onClick={() => setPane(item.id)}>{item.label}</button>
        ))}
      </div>
      <div className={styles.reading}>
        <article lang="en" aria-label={`Bài đọc: ${content.title}`} tabIndex={0} className={cx(styles.passage, pane !== 'passage' && styles.paneOff)}>
          <h3 className={styles.pathTitle}>{content.title}</h3>
          {(content.passages || []).map((paragraph: Json) => (
            <p key={paragraph.paragraph} className={styles.passageText}><b>{paragraph.paragraph}</b> {paragraph.text}</p>
          ))}
        </article>
        <div className={cx(styles.stage, pane !== 'questions' && styles.paneOff)}>
          {completed && !result ? (
            <p className={styles.text}>
              <strong>Bước Reading đã được lưu.</strong>
              {saved ? ` Đúng ${saved.correct} trên ${saved.total} câu.` : ''} Bạn không cần làm lại.
            </p>
          ) : (
            <>
              {result && Number.isFinite(result.correct) && Number.isFinite(result.total)
                ? <p className={styles.text} role="status"><strong>Đúng {result.correct} trên {result.total} câu.</strong></p> : null}
              <ReadingMaterial content={content} />
              {groups.map((group, groupIndex) => {
                const first = group.questions[0];
                const last = group.questions[group.questions.length - 1];
                const shared = group.questions.length > 1 && group.questions.every((question) => question.stem === first.stem) ? first.stem : null;
                return (
                  <section key={`${groupIndex}-${group.type}`} className={styles.group} aria-label={`${group.type}, câu ${first.question_number} đến ${last.question_number}`}>
                    <p className={styles.note}>
                      {first === last ? `Câu ${first.question_number}` : `Câu ${first.question_number}–${last.question_number}`} · {group.type}
                    </p>
                    {shared ? <p className={styles.passageText} lang="en">{shared}</p> : null}
                    {group.questions.map((question) => {
                      const id = String(question.question_number);
                      const checked = rowOf(result?.answer_results, id);
                      const solution = rowOf(result?.answers, id);
                      return (
                        <div key={id} className={styles.question}>
                          <LessonQuestion
                            examTypes
                            question={question}
                            label={shared ? `Câu ${id}` : `${id}. ${question.stem}`}
                            value={answers[id]}
                            disabled={Boolean(result)}
                            onChange={(value) => setAnswers((current) => ({ ...current, [id]: value }))}
                          />
                          {checked ? (
                            <Result correct={checked.is_correct}>
                              {!checked.is_correct && solution?.answer != null ? <p className={styles.text}>Đáp án: <strong lang="en">{String(solution.answer)}</strong></p> : null}
                              {solution?.evidence ? <p className={styles.text} lang="en">{solution.evidence}</p> : null}
                            </Result>
                          ) : null}
                        </div>
                      );
                    })}
                  </section>
                );
              })}
            </>
          )}
          <p className={styles.actions}>
            {completed || result
              ? <Button onClick={onContinue}>Sang bước viết lại câu</Button>
              : (
                <Button disabled={busy || filled < questions.length} onClick={() => shownAbove(submit())}>
                  {busy ? 'Đang chấm…' : `Nộp bước Reading (${filled}/${questions.length})`}
                </Button>
              )}
          </p>
        </div>
      </div>
    </div>
  );
}

function RewriteFeedback({ feedback, draft }: { feedback: Json; draft?: string }) {
  return (
    <div className={cx(styles.result, feedback.ok ? styles.right : styles.wrong)}>
      <p className={styles.text}><strong>{feedback.ok ? 'Ngữ pháp ổn.' : 'Cần sửa.'}</strong></p>
      {feedback.corrected && feedback.corrected !== draft ? <p className={styles.text}>Câu sửa: <strong lang="en">{feedback.corrected}</strong></p> : null}
      {(feedback.grammar_notes || []).map((note: string) => <p key={note} className={styles.text}>{note}</p>)}
      {feedback.style_note ? <p className={styles.text}><strong>Văn phong:</strong> {feedback.style_note}</p> : null}
      {feedback.target_usage_note ? <p className={styles.text}><strong>Từ và cấu trúc:</strong> {feedback.target_usage_note}</p> : null}
    </div>
  );
}

export function RewriteStage({ activity, completed, draft, onReveal, onRefresh, onContinue }: {
  activity: Json;
  completed: boolean;
  draft: PartDraft;
  onReveal: (answers: Record<string, string>) => Promise<Json>;
  onRefresh: () => Promise<void>;
  onContinue: () => void;
}) {
  const {
    prompts, drafts, setDrafts, solutions, submission, busy, attempted, reveal, feedbackById,
  } = useControlledRewriteStage(activity, onReveal, onRefresh, draft);
  const overall = submission?.feedback?.overall;
  const locked = completed || Boolean(submission);
  return (
    <div className={styles.stage}>
      {locked ? null : (
        <p className={styles.text}>Viết đủ {prompts.length} câu rồi nộp một lần. AI nhận xét ngữ pháp và văn phong; nộp xong thì câu trả lời được khoá, không nộp lại được.</p>
      )}
      {locked ? null : <p className={styles.note} style={{ visibility: draft.kept ? 'visible' : 'hidden' }}>{DRAFT_KEPT_TEXT}</p>}
      <div role="status">
        {submission?.status === 'processing' ? (
          <p className={styles.text}><strong>Đang chấm {prompts.length} câu.</strong> Nhận xét sẽ tự hiện ở đây; bạn giữ trang này mở nhé.</p>
        ) : null}
        {submission?.status === 'failed' ? (
          <Notice kind="warning" live="none" title="Chưa có nhận xét cho bài này.">Câu trả lời của bạn đã được lưu. Bạn vẫn xem được đáp án tham khảo và làm bước tiếp theo.</Notice>
        ) : null}
      </div>
      {overall ? (
        <div className={styles.group}>
          <h3 className={styles.pathTitle}>Nhận xét chung</h3>
          {(overall.strengths || []).map((text: string) => <p key={`s-${text}`} className={styles.text}><strong>Làm tốt:</strong> {text}</p>)}
          {(overall.focus || []).map((text: string) => <p key={`f-${text}`} className={styles.text}><strong>Cần luyện:</strong> {text}</p>)}
        </div>
      ) : null}
      <ol className={styles.tasks}>
        {prompts.map((row, index) => {
          const feedback = feedbackById.get(row.item_id) as Json | undefined;
          return (
            <li key={row.item_id} className={styles.question}>
              <TextField
                {...EXAM_TEXT_INPUT_PROPS}
                label={`${index + 1}. ${String(row.prompt || '').replace(/^\d+\.\s*/, '')}`}
                value={drafts[row.item_id] || ''}
                disabled={locked}
                maxLength={600}
                hint={!locked && hasVietnameseLetters(drafts[row.item_id] || '') ? TELEX_WARNING_TEXT : undefined}
                onChange={(value) => setDrafts((current) => ({ ...current, [row.item_id]: value }))}
              />
              {feedback ? <RewriteFeedback feedback={feedback} draft={drafts[row.item_id]} /> : null}
            </li>
          );
        })}
      </ol>
      {!submission && !solutions ? (
        <p className={styles.actions}>
          <Button disabled={busy || attempted.length < prompts.length} onClick={() => shownAbove(reveal())}>
            {busy ? 'Đang nộp…' : `Nộp một lần (${attempted.length}/${prompts.length})`}
          </Button>
        </p>
      ) : null}
      {solutions && submission?.status !== 'processing' ? (
        <>
          <Fold open title="Đáp án và phân tích tham khảo"><Blocks blocks={solutions} /></Fold>
          <p className={styles.actions}><Button onClick={onContinue}>Sang bước Listening</Button></p>
        </>
      ) : null}
    </div>
  );
}

export function ListeningStage({ content, completed, saved, draft, retryDraft, onSubmit, onRetry, onContinue }: {
  content: Json;
  completed: boolean;
  saved?: Json;
  draft: PartDraft;
  retryDraft: PartDraft;
  onSubmit: (answers: Json, seconds: number) => Promise<Json>;
  onRetry: (answers: Json) => Promise<Json>;
  onContinue: () => void;
}) {
  const {
    answers, setAnswers, retryAnswers, setRetryAnswers, result, busy, audioRef, replayEvidence, submit, retry, retrying, wrongIds,
  } = useListeningStage(content, saved, onSubmit, onRetry, draft, retryDraft);
  const questions: Json[] = content.questions || [];
  const filled = filledCount(questions, answers);
  const done = completed || Boolean(result?.assignment?.completed);
  return (
    <div className={styles.stage}>
      <div className={styles.audio}>
        <p className={styles.text}><strong lang="en">{content.title}</strong></p>
        <audio ref={audioRef} controls preload="metadata" src={content.audio_url} aria-label={`Bài nghe: ${content.title}`} />
      </div>
      {(content.sections || []).filter((section: Json) => section.figure_url).map((section: Json) => (
        <figure key={section.section_id || section.figure_url} className={styles.figure}>
          <img src={section.figure_url} alt={`Sơ đồ cho ${section.context || 'bài nghe'}`} />
          <figcaption className={styles.note}>Vừa nghe vừa nhìn sơ đồ này để trả lời câu hỏi về bản đồ.</figcaption>
        </figure>
      ))}
      {retrying ? (
        <Notice live="status" title={`Còn ${wrongIds.length} câu chưa đúng.`}>
          Nghe lại và sửa các câu đó. Đáp án chỉ hiện sau khi bạn sửa xong.
        </Notice>
      ) : null}
      {completed && !result ? (
        <p className={styles.text}>
          <strong>Bước Listening đã được lưu.</strong>
          {saved ? ` Đúng ${saved.correct} trên ${saved.total} câu.` : ''} Bạn vẫn nghe lại được bài này.
        </p>
      ) : (
        <ol className={styles.tasks}>
          {questions.map((question) => {
            const id = String(question.question_number);
            const checked = rowOf(result?.answer_results, id);
            const initial = rowOf(result?.initial_answer_results, id);
            const solution = rowOf(result?.answers, id);
            const fixing = retrying && checked && !checked.is_correct;
            const firstChoice = initial?.submitted_answer ?? checked?.submitted_answer;
            const whyWrong = !retrying && initial && !initial.is_correct ? solution?.distractor_rationales?.[firstChoice] : null;
            const span = retrying ? null : solution?.timing?.answer_span;
            const change = fixing ? setRetryAnswers : setAnswers;
            return (
              <li key={id} className={styles.question}>
                <LessonQuestion
                  examTypes
                  question={question}
                  label={`${id}. ${question.stem}`}
                  value={fixing ? retryAnswers[id] : checked?.submitted_answer ?? answers[id]}
                  disabled={Boolean(result) && !fixing}
                  onChange={(value) => change((current) => ({ ...current, [id]: value }))}
                />
                {checked ? (
                  <Result correct={checked.is_correct} wrongLabel={retrying ? 'Chưa đúng, bạn nghe lại và sửa câu này.' : 'Sai.'}>
                    {!retrying && !checked.is_correct && solution?.answer != null ? <p className={styles.text}>Đáp án: <strong lang="en">{String(solution.answer)}</strong></p> : null}
                    {!retrying && solution?.evidence ? <p className={styles.text} lang="en">{solution.evidence}</p> : null}
                    {whyWrong ? <p className={styles.text}><strong>Vì sao lựa chọn đầu chưa đúng:</strong> {whyWrong}</p> : null}
                    {span ? (
                      <p className={styles.actions}>
                        <Button variant="text" aria-label={`Nghe lại đoạn có đáp án câu ${id}`} onClick={() => { if (solution) replayEvidence(solution); }}>Nghe lại đoạn có đáp án</Button>
                      </p>
                    ) : null}
                  </Result>
                ) : null}
              </li>
            );
          })}
        </ol>
      )}
      <p className={styles.actions}>
        {!completed && !result ? (
          <Button disabled={busy || filled < questions.length} onClick={() => shownAbove(submit())}>
            {busy ? 'Đang chấm…' : `Nộp bước Listening (${filled}/${questions.length})`}
          </Button>
        ) : null}
        {retrying ? (
          <Button disabled={busy || wrongIds.some((id: string) => isBlank(retryAnswers[id]))} onClick={() => shownAbove(retry())}>
            {busy ? 'Đang lưu…' : 'Nộp câu đã sửa và xem đáp án'}
          </Button>
        ) : null}
        {done ? <Button onClick={onContinue}>Xem phân tích Writing</Button> : null}
      </p>
    </div>
  );
}

export function WritingStage({ activity, onContinue }: { activity: Json; onContinue: () => void }) {
  const [tab, setTab] = useState<'task_1' | 'task_2'>('task_1');
  const content = activity.content || {};
  const task = content.tasks?.[tab] || {};
  const ideas = tab === 'task_2' ? task.idea_sections : content.idea_map;
  const illustration = (task.illustrations || []).find((value: string) => value?.endsWith('.svg')) || task.illustrations?.[0];
  return (
    <div className={styles.stage}>
      <p className={styles.text}>Phần này để đọc tham khảo, không nộp bài ở đây.</p>
      <Tabs
        label="Chọn đề Writing"
        items={[{ id: 'task_1', label: 'Writing Task 1' }, { id: 'task_2', label: 'Writing Task 2' }]}
        active={tab}
        onChange={(id) => setTab(id as 'task_1' | 'task_2')}
      >
        <div key={tab} className={styles.stage}>
          {task.title ? <h3 className={styles.pathTitle}>{task.title}</h3> : null}
          <Blocks blocks={task.prompt} />
          {illustration ? <img className={styles.chart} src={illustration} alt="Biểu đồ của đề Writing Task 1" /> : null}
          {task.prompt_analysis?.length ? <Fold open title="Phân tích đề"><BlockSections sections={task.prompt_analysis} /></Fold> : null}
          {ideas?.length ? <Fold title="Ý tưởng tham khảo"><BlockSections sections={ideas} /></Fold> : null}
          {task.outline?.length ? <Fold title="Dàn bài gợi ý"><BlockSections sections={task.outline} /></Fold> : null}
          {(task.model_answers || []).map((model: Json) => (
            <Fold key={model.band} title={`Bài tham khảo Band ${model.band}`}><Blocks blocks={model.blocks} /></Fold>
          ))}
          {task.band_comparison?.length ? <Fold title="Band 7 và Band 8 khác nhau ở đâu"><Blocks blocks={task.band_comparison} /></Fold> : null}
        </div>
      </Tabs>
      <p className={styles.actions}>
        <Button onClick={onContinue}>Xem gợi ý Speaking</Button>
        <Button variant="secondary" href="/writing/dashboard">Viết bài ở trang Writing</Button>
      </p>
    </div>
  );
}

export function SpeakingStage({ activity }: { activity: Json }) {
  const blocks = activity.content?.blocks || [];
  const examples = buildSpeakingLadders(blocks) as Json[];
  return (
    <div className={styles.stage}>
      <p className={styles.text}>Phần tự luyện, không ghi âm và không chấm. Bạn nói theo cách của mình trước, rồi so với các câu nâng cấp bên dưới.</p>
      {examples.map((example, index) => (
        <section key={`${index}-${example.title}`} className={styles.group}>
          <h3 className={styles.pathTitle}>{example.title}</h3>
          <dl className={styles.concepts}>
            {example.bands.map((row: Json) => (
              <div key={row.band}>
                <dt>{row.band}</dt>
                <dd>
                  <p className={styles.conceptHead} lang="en">{row.text}</p>
                  {row.technique ? <p className={styles.note}>{row.technique}</p> : null}
                </dd>
              </div>
            ))}
          </dl>
        </section>
      ))}
      <Fold title="Cue card, bài mẫu và toàn bộ nội dung luyện nói"><Blocks blocks={blocks} /></Fold>
      <p className={styles.actions}>
        <Button href="/speaking">Luyện nói ở trang Speaking</Button>
        <Button variant="secondary" href="/course/assigned">Về lớp của tôi</Button>
      </p>
    </div>
  );
}
