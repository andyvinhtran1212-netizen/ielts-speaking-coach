'use client';

// v2 of /reading/vocab/[slug] and /reading/skill/[slug] (sheet BaiTapReading,
// frames 5 and 6; ChuongTrinhKyNang for the skill library): the text
// with its word notes and translation beside the questions; on a phone two
// buttons choose which one is on screen. Loading, tab draft, checking and
// account safety belong to `reading-detail.tsx`, shared with the old page.
import {
  createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState,
} from 'react';
import { flushSync } from 'react-dom';
import { useSearchParams } from 'next/navigation';

import { PracticeReadingText, type PracticeEvidence } from '@/app/(authed-reading)/reading/practice-reading-text';
import {
  InlineStrong, MATCHING_TYPES, ReadingDetail, fixedChoices, formatSkimClock, skillLabel,
  useReadingQuestion, useReadingWorkspace, useStructuredPrompt,
  type CheckResult, type ContextLink, type Detail, type GlossaryEntry, type Library, type Question,
  type ReadingDetailStateProps, type ReadingDetailViews, type ReadingWorkspaceProps,
} from '@/app/(authed-reading)/reading/reading-detail';
import { DIFFICULTY_LABELS } from '@/app/(authed-reading)/reading/vocab/reading-vocab-behavior';
import { PracticeListFrame } from '@/components/learner/practice-list/practice-list';
import { READING_PARENT } from '@/components/learner/practice-list/reading-links';
import { Button } from '@/components/ui/button';
import { ChoiceGroup } from '@/components/ui/choice-group';
import { cx } from '@/components/ui/cx';
import { Dialog } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { Select } from '@/components/ui/select';
import { Tabs } from '@/components/ui/tabs';
import { TextField } from '@/components/ui/text-field';
import { isEnglishOnlyExplanation } from '@/lib/reading-detail-model.mjs';
import { readingTopicLabel } from '@/lib/reading-topic-label.mjs';
import { readingSkillReturnHref } from '@/lib/reading-skill-context.mjs';
import { readingVocabReturnHref } from '@/lib/reading-vocab-context.mjs';

import styles from './reading-detail-v2.module.css';

type Workspace = ReturnType<typeof useReadingWorkspace>;
type Head = { title: string; lede: string };
type Pane = 'passage' | 'questions';

/** Words and links that differ between the two libraries. `noun` starts in lower case. */
const LIBRARIES = {
  vocab: {
    noun: 'bài đọc',
    minutes: 'phút đọc',
    parent: 'Đọc theo từ vựng',
    returnHref: readingVocabReturnHref,
    head: { title: 'Bài đọc', lede: 'Đọc bài có chú giải, rồi trả lời vài câu để kiểm tra mức độ hiểu.' },
  },
  skill: {
    noun: 'bài luyện',
    minutes: 'phút luyện',
    parent: 'Luyện theo dạng',
    returnHref: readingSkillReturnHref,
    head: { title: 'Bài luyện kỹ năng', lede: 'Đọc theo một mục tiêu, rồi kiểm tra từng câu.' },
  },
} as const satisfies Record<Library, unknown>;

/** The open reading names the page; the frame stays mounted while it loads. */
const PageContext = createContext<{ library: Library; setHead: (head: Head) => void }>({ library: 'vocab', setHead: () => {} });
const usePage = () => {
  const { library, setHead } = useContext(PageContext);
  return { ...LIBRARIES[library], setHead };
};

function headOf(detail: Detail, library: Library): Head {
  return {
    title: detail.title,
    lede: [
      library === 'skill' && detail.skillFocus ? `Kỹ năng: ${skillLabel(detail.skillFocus)}` : null,
      detail.difficulty ? DIFFICULTY_LABELS[detail.difficulty] || detail.difficulty : null,
      detail.estimatedMinutes ? `${detail.estimatedMinutes} ${LIBRARIES[library].minutes}` : null,
      detail.wordCount ? `${detail.wordCount} từ` : null,
      detail.topics.map(readingTopicLabel).join(', ') || null,
    ].filter(Boolean).join(' · '),
  };
}

function State({ kind, message, backHref, onRetry }: ReadingDetailStateProps) {
  const { noun } = usePage();
  if (kind === 'loading') return <PageState kind="loading" title={message.replace(/…$/, '')} />;
  const back = <Button variant="secondary" href={backHref}>Về danh sách {noun}</Button>;
  if (kind === 'empty') return <PageState kind="empty" title={`Không tìm thấy ${noun} này`} body="Bài có thể đã được gỡ hoặc đường dẫn chưa đúng." action={back} />;
  return (
    <div className={styles.error}>
      <Notice
        kind="error"
        live="alert"
        title={`Chưa mở được ${noun}.`}
        action={onRetry ? <Button variant="secondary" size="sm" onClick={onRetry}>Thử lại</Button> : null}
      >
        {message}
      </Notice>
      <p className={styles.actions}>{back}</p>
    </div>
  );
}

function CambridgeDenied({ backHref }: { backHref: string }) {
  const { noun } = usePage();
  return (
    <PageState
      kind="locked"
      label="Chưa mở"
      title="Bài này chưa mở cho bạn"
      body="Đề Cambridge chỉ dành cho học viên đang thuộc lớp. Bạn vẫn xem lại được các bài đã làm."
      action={(
        <div className={styles.actions}>
          <Button href="/reading">Làm bài tự soạn của Aver</Button>
          <Button variant="secondary" href="/reading/test#recent-attempts">Xem bài đã làm</Button>
          <Button variant="secondary" href={backHref}>Về danh sách {noun}</Button>
        </div>
      )}
    />
  );
}

function WordNote({ entry, link }: { entry: GlossaryEntry; link: ContextLink | null }) {
  const synonyms = Array.isArray(entry.synonyms) ? entry.synonyms.join(', ') : entry.synonyms;
  return (
    <div className={styles.word}>
      {entry.ipa || entry.pos ? (
        <p className={styles.note}>
          {[entry.ipa ? `/${String(entry.ipa).replace(/^\/+|\/+$/g, '')}/` : null, entry.pos].filter(Boolean).join(' · ')}
        </p>
      ) : null}
      <p className={styles.text}>{entry.definition}</p>
      {entry.example ? <p className={styles.quote} lang="en">{entry.example}</p> : null}
      {synonyms ? <p className={styles.text}>Từ gần nghĩa: <span lang="en">{synonyms}</span></p> : null}
      {link ? (
        <section aria-label="Bài học từ vựng liên quan" className={styles.related}>
          <h3 className={styles.relatedTitle}>{link.title}</h3>
          <p className={styles.text}>{link.rationale}</p>
          <a className={styles.link} href={`/vocabulary/learn/${encodeURIComponent(link.unitSlug)}`}>Học cách dùng từ này</a>
        </section>
      ) : null}
    </div>
  );
}

function Passage({ detail, workspace, onReturn }: { detail: Detail; workspace: Workspace; onReturn: (qNum: number) => void }) {
  const { contextLinks, evidenceSelection, skimCollapsed } = workspace;
  const [view, setView] = useState('original');
  const [word, setWord] = useState<GlossaryEntry | null>(null);
  const [image, setImage] = useState<{ src: string; alt: string } | null>(null);
  useEffect(() => { if (evidenceSelection) setView('original'); }, [evidenceSelection]);
  useEffect(() => {
    if (!skimCollapsed) return;
    setWord(null);
    setImage(null);
  }, [skimCollapsed]);
  const views = [
    { id: 'original', label: 'Bản gốc' },
    ...(detail.translationVi ? [{ id: 'translation', label: 'Bản dịch' }] : []),
    ...(detail.grammarFocus.length ? [{ id: 'grammar', label: 'Ngữ pháp trong bài' }] : []),
  ];
  const content = (
    <>
      <div hidden={view !== 'original'} lang="en" className={styles.legacy}>
        <PracticeReadingText
          body={detail.bodyMarkdown}
          glossary={detail.glossary}
          support={detail.practiceSupport}
          translation={detail.translationVi}
          coverImage={detail.imageUrl ? { src: detail.imageUrl, alt: detail.title } : null}
          evidenceSelection={evidenceSelection}
          onReturn={onReturn}
          onGlossary={(index) => { if (detail.glossary[index]) setWord(detail.glossary[index]); }}
          onZoom={(src, alt) => setImage({ src, alt })}
        />
      </div>
      {view === 'translation' && detail.translationVi ? (
        <div>
          {detail.translationVi.split(/\n\s*\n/).map((paragraph, index) => (
            paragraph.trim() ? <p key={index} className={styles.passageText}><InlineStrong value={paragraph.trim()} /></p> : null
          ))}
        </div>
      ) : null}
      {view === 'grammar' ? detail.grammarFocus.map((point, index) => (
        <section key={`${point.point}-${index}`} className={styles.grammar}>
          <h3 className={styles.subTitle}>{point.point}</h3>
          {point.example ? <p className={styles.quote} lang="en"><InlineStrong value={point.example} /></p> : null}
          {([['analysis', 'Phân tích'], ['review', 'Cấu trúc'], ['tip', 'Mẹo đọc']] as const).map(([key, label]) => (
            point[key] ? <p key={key} className={styles.text}><strong>{label}:</strong> {point[key]}</p> : null
          ))}
        </section>
      )) : null}
    </>
  );
  return (
    <>
      {views.length > 1 ? <Tabs items={views} active={view} label="Phần của bài đọc" onChange={setView}>{content}</Tabs> : content}
      {/* Closed in the same render that folds the text, so "Mở lại bài" can take the focus. */}
      <Dialog open={Boolean(word) && !skimCollapsed} onClose={() => setWord(null)} title={word?.term ?? 'Nghĩa của từ'}>
        {word ? <WordNote entry={word} link={contextLinks.find((link) => link.requestTerm === word.term) ?? null} /> : null}
      </Dialog>
      <Dialog open={Boolean(image) && !skimCollapsed} onClose={() => setImage(null)} title="Ảnh trong bài" size="md">
        {image ? <img className={styles.image} src={image.src} alt={image.alt} /> : null}
      </Dialog>
    </>
  );
}

const optionLabel = (option: { label: string; text: string }) => (option.label === option.text ? option.text : `${option.label}. ${option.text}`);

function Answer({ question, label, value, locked, onChange }: {
  question: Question;
  label: string;
  value: string;
  locked: boolean;
  onChange: (value: string) => void;
}) {
  const name = `rq-${question.qNum}`;
  const fixed = fixedChoices(question.type);
  const options = (fixed ? fixed.map((text) => ({ label: text, text })) : question.options)
    .map((option) => ({ value: option.label, label: optionLabel(option), disabled: locked }));
  if (fixed || question.type === 'mcq_single') {
    return <ChoiceGroup mode="single" legend={label} name={name} options={options} value={value} onChange={onChange} />;
  }
  if (question.type === 'mcq_multi') {
    return (
      <ChoiceGroup
        mode="multiple"
        legend={label}
        hint="Có thể chọn nhiều đáp án, theo yêu cầu của đề."
        name={name}
        options={options}
        value={value.split(',').map((part) => part.trim()).filter(Boolean)}
        onChange={(next) => onChange(next.join(', '))}
      />
    );
  }
  if (MATCHING_TYPES.includes(question.type) && question.options.length) {
    return (
      <Select
        label={label}
        disabled={locked}
        options={[{ value: '', label: 'Chọn đáp án' }, ...options.map((option) => ({ value: option.value, label: option.label }))]}
        value={value}
        onChange={onChange}
      />
    );
  }
  return <TextField label={label} autoComplete="off" disabled={locked} value={value} onChange={onChange} />;
}

function Verdict({ result, onLocate }: { result: CheckResult; onLocate: (evidence: PracticeEvidence) => void }) {
  const box = useRef<HTMLDivElement>(null);
  // The pressed button is gone once the answer is locked: keep the keyboard here.
  useEffect(() => {
    if (document.activeElement === document.body) box.current?.focus({ preventScroll: true });
  }, []);
  return (
    <div ref={box} tabIndex={-1} role="status" className={cx(styles.result, result.correct ? styles.right : styles.wrong)}>
      <p className={styles.text}>
        <strong>{result.correct ? 'Đúng.' : 'Chưa đúng.'}</strong>
        {!result.correct && result.expected ? <> Đáp án: <strong lang="en">{result.expected}</strong></> : null}
      </p>
      {result.explanation ? (
        <p className={styles.text}>
          <strong>{isEnglishOnlyExplanation(result.explanation) ? 'Giải thích (tiếng Anh):' : 'Vì sao:'}</strong> {result.explanation}
        </p>
      ) : null}
      {!result.correct && result.skillTag ? <p className={styles.note}>Kỹ năng cần luyện: {skillLabel(result.skillTag)}</p> : null}
      {result.evidence ? (
        <p className={styles.actions}>
          <Button variant="secondary" size="sm" onClick={() => onLocate(result.evidence!)}>Xem căn cứ trong bài</Button>
        </p>
      ) : null}
    </div>
  );
}

function QuestionItem({ question, detail, library, workspace, onLocate }: {
  question: Question;
  detail: Detail;
  library: ReadingWorkspaceProps['library'];
  workspace: Workspace;
  onLocate: (qNum: number, evidence: PracticeEvidence) => void;
}) {
  const number = question.qNum;
  const answer = workspace.answers[number] || '';
  const lockedResult = workspace.results[number] || null;
  const { cardRef, checking, error, submit } = useReadingQuestion({
    answer, isCurrent: workspace.isCurrent, library, lockedResult, onResult: workspace.acceptResult,
    question, slug: detail.slug, sourceSha256: detail.sourceSha256,
  });
  const { html, structured } = useStructuredPrompt(question.prompt);
  return (
    <div id={`rq-card-${number}`} tabIndex={-1} className={styles.question}>
      {structured ? (
        <div lang="en" className={styles.legacy}>
          {html
            ? <div className="md-body" dangerouslySetInnerHTML={{ __html: html }} />
            : <p className={styles.plain}>{question.prompt}</p>}
        </div>
      ) : null}
      <div lang={structured ? undefined : 'en'}>
        <Answer
          question={question}
          label={structured ? `Câu ${number}` : `${number}. ${question.prompt}`}
          value={answer}
          locked={Boolean(lockedResult)}
          onChange={(value) => workspace.changeAnswer(number, value)}
        />
      </div>
      {lockedResult ? (
        <>
          <Verdict result={lockedResult} onLocate={(evidence) => onLocate(number, evidence)} />
          <div ref={cardRef} className={cx(styles.legacy, styles.report)} />
        </>
      ) : (
        <p className={styles.actions}>
          <Button variant="secondary" aria-label={`Kiểm tra câu ${number}`} disabled={checking || !answer.trim()} onClick={() => void submit()}>
            {checking ? 'Đang kiểm tra…' : 'Kiểm tra'}
          </Button>
        </p>
      )}
      {error === 'stale' ? (
        <Notice
          kind="error"
          live="alert"
          title="Bài đọc vừa được cập nhật."
          action={<Button variant="secondary" size="sm" onClick={() => window.location.reload()}>Tải lại bài</Button>}
        >
          Tải lại để làm trên bản mới.
        </Notice>
      ) : null}
      {error === 'failed' ? (
        <Notice kind="error" live="alert" title="Chưa kiểm tra được câu này.">Câu trả lời của bạn vẫn còn. Bấm Kiểm tra để thử lại.</Notice>
      ) : null}
    </div>
  );
}

/** Skimming drill: an optional clock that folds the text away when it runs out. */
function SkimBar({ workspace }: { workspace: Workspace }) {
  const { skimAnnouncement, skimCollapsed, skimEnabled, skimMinutes, skimRemaining, skimToggleRef, toggleSkimMode } = workspace;
  return (
    <div className={styles.skim}>
      <button
        ref={skimToggleRef}
        type="button"
        role="switch"
        aria-checked={skimEnabled}
        disabled={skimCollapsed}
        className={styles.switch}
        onClick={toggleSkimMode}
      >
        <span aria-hidden="true" className={styles.track} />
        Đọc lướt có giờ · {skimMinutes} phút
      </button>
      {skimEnabled ? (
        <span role="timer" aria-live="off" aria-label={`Thời gian đọc lướt còn ${formatSkimClock(skimRemaining)}`} className={styles.clock}>
          Còn {formatSkimClock(skimRemaining)}
        </span>
      ) : (
        <span className={styles.note}>Hết giờ, bài đọc được thu lại để bạn trả lời theo ý chính còn nhớ.</span>
      )}
      <span role="status" className={styles.hiddenText}>{skimAnnouncement}</span>
    </div>
  );
}

const DRAFT_WORDS = {
  unsaved: 'Chưa lưu được câu trả lời trong tab này. Bạn vẫn làm bài bình thường.',
  restored: 'Đã khôi phục câu trả lời chưa kiểm tra.',
  discarded: 'Đã xoá các câu trả lời chưa kiểm tra.',
  kept: 'Câu trả lời chưa kiểm tra được giữ trong tab này.',
} as const;

function Completion({ workspace, total }: { workspace: Workspace; total: number }) {
  const { nextState, correct, retryExercise, retryNext, backHref } = workspace;
  const { noun } = usePage();
  const next = nextState.status === 'ready' ? nextState.item : null;
  return (
    <section aria-label="Làm xong bài" className={styles.done}>
      <h3 className={styles.subTitle}>Bạn đã làm xong bài này</h3>
      <p role="status" className={styles.text}>
        Đúng {correct} trên {total} câu.
        {nextState.status === 'loading' ? ' Đang tìm bài tiếp theo…' : ''}
        {nextState.status === 'error' ? ' Chưa tải được bài tiếp theo.' : ''}
        {nextState.status === 'ready' && !next ? ' Đây là bài cuối trong danh sách bạn đang xem.' : ''}
      </p>
      <div className={styles.actions}>
        {next ? <Button href={next.href}>Bài tiếp theo: {next.title}</Button> : null}
        {nextState.status === 'error' ? <Button onClick={retryNext}>Tải lại bài tiếp theo</Button> : null}
        <Button variant="secondary" onClick={retryExercise}>Làm lại</Button>
        <Button variant="secondary" href={backHref}>Về danh sách {noun}</Button>
      </div>
    </section>
  );
}

function ReadingWorkspaceV2(props: ReadingWorkspaceProps) {
  const { detail, library } = props;
  const workspace = useReadingWorkspace(props);
  const { articleRef, questionsAsideRef, draftStatusRef, draftNotice, draftReady, checkedCount, correct, skimCollapsed } = workspace;
  const { head: defaultHead, noun, setHead } = usePage();
  const [pane, setPane] = useState<Pane>('passage');
  const total = detail.questions.length;
  useLayoutEffect(() => {
    setHead(headOf(detail, library));
    return () => setHead(defaultHead);
  }, [defaultHead, detail, library, setHead]);

  const locate = (qNum: number, evidence: PracticeEvidence) => {
    setPane('passage');
    workspace.locateEvidence(qNum, evidence);
  };
  const backToQuestion = (qNum: number) => {
    flushSync(() => setPane('questions'));
    const card = document.getElementById(`rq-card-${qNum}`);
    card?.scrollIntoView({ block: 'center', behavior: 'instant' });
    card?.focus({ preventScroll: true });
  };
  const reopen = () => {
    setPane('passage');
    workspace.reopenSkimFromButton();
  };
  const panes = [
    { id: 'passage' as const, label: 'Bài đọc' },
    { id: 'questions' as const, label: `Câu hỏi · ${checkedCount}/${total}` },
  ];

  return (
    <div className={styles.workspace}>
      {workspace.isSkimmingSkill ? <SkimBar workspace={workspace} /> : null}
      {total ? (
        <div role="group" aria-label="Chọn phần hiện trên màn hình" className={styles.panes}>
          {panes.map((item) => (
            <button key={item.id} type="button" className={styles.pane} aria-pressed={pane === item.id} onClick={() => setPane(item.id)}>{item.label}</button>
          ))}
        </div>
      ) : null}
      <div className={cx(styles.columns, !total && styles.single)}>
        <article ref={articleRef} aria-label={`Nội dung ${noun}`} tabIndex={0} className={cx(styles.passage, total > 0 && pane !== 'passage' && !skimCollapsed && styles.paneOff)}>
          {skimCollapsed ? (
            <div className={styles.folded}>
              <p className={styles.text}>Đã hết giờ đọc lướt. Trả lời theo ý chính bạn nhớ.</p>
              <p className={styles.actions}>
                <Button ref={workspace.skimReopenRef} variant="secondary" onClick={reopen}>Mở lại bài</Button>
              </p>
            </div>
          ) : null}
          <div hidden={skimCollapsed}>
            <Passage detail={detail} workspace={workspace} onReturn={backToQuestion} />
          </div>
        </article>
        {total ? (
          <section ref={questionsAsideRef} aria-labelledby="reading-questions" className={cx(styles.questions, pane !== 'questions' && styles.paneOff)}>
            <div className={styles.questionsHead}>
              <h2 id="reading-questions" className={styles.title}>Câu hỏi</h2>
              <span role="status" className={styles.note}>
                {checkedCount ? `Đã kiểm tra ${checkedCount} trên ${total} câu, đúng ${correct}` : `${total} câu, kiểm tra từng câu một`}
              </span>
            </div>
            {workspace.showDraftBar ? (
              <div className={styles.draft}>
                <p ref={draftStatusRef} role="status" tabIndex={-1} className={styles.note}>{DRAFT_WORDS[draftNotice ?? 'kept']}</p>
                {workspace.showDiscardButton ? <Button variant="text" size="sm" onClick={workspace.discardDraft}>Xoá câu trả lời chưa kiểm tra</Button> : null}
              </div>
            ) : null}
            {draftReady ? detail.questions.map((question) => (
              <QuestionItem
                key={`${question.qNum}-${workspace.retryGeneration}`}
                question={question}
                detail={detail}
                library={library}
                workspace={workspace}
                onLocate={locate}
              />
            )) : null}
            {workspace.allChecked ? <Completion workspace={workspace} total={total} /> : null}
          </section>
        ) : null}
      </div>
    </div>
  );
}

const VIEWS: ReadingDetailViews = { State, CambridgeDenied, Workspace: ReadingWorkspaceV2 };

export function ReadingDetailV2({ library, slug }: { library: Library; slug: string }) {
  const params = useSearchParams();
  const { head: defaultHead, parent, returnHref } = LIBRARIES[library];
  const [head, setHead] = useState<Head>(defaultHead);
  const page = useMemo(() => ({ library, setHead }), [library]);
  const parents = useMemo(
    () => [...READING_PARENT, { label: parent, href: returnHref(params ?? undefined) }],
    [params, parent, returnHref],
  );
  return (
    <PageContext.Provider value={page}>
      <PracticeListFrame title={head.title} lede={head.lede} parents={parents} path={`/reading/${library}/${encodeURIComponent(slug)}`}>
        <ReadingDetail library={library} slug={slug} views={VIEWS} />
      </PracticeListFrame>
    </PageContext.Provider>
  );
}
