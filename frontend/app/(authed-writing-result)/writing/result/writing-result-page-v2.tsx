'use client';

// `/writing/result` v2 (sheet KetQuaWriting): prompt, who graded, band with the
// criteria, the fixes to make first, then the annotated essay, all mistakes,
// the analysis and the rewritten essay. Waiting, held and failed essays have
// their own screen. Every panel stays in the page, so paper gets them all.
import { useSearchParams } from 'next/navigation';
import { useEffect, useId, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';

import { LearnerPage, PageBlock, RetryNotice } from '@/components/learner/learner-page';
import page from '@/components/learner/learner-page.module.css';
import sheet from '@/components/learner/learner-result.module.css';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { ResultGradingSource } from '@/components/ui/result/result-grading-source';
import { ResultNextSteps } from '@/components/ui/result/result-next-steps';
import embed from '@/components/ui/result/result-sheet.module.css';
import { Tabs, type TabItem } from '@/components/ui/tabs';
import { TextArea } from '@/components/ui/text-area';
import { Task1LearnLinks } from '@/components/writing/task1-learn-links';
import { TEACHER_REVIEW_NOTE, mockWithoutFeedback, pendingProgress } from '@/lib/result-pending-model.mjs';
import { FAILED_ASSIGNED, FAILED_SELF_PRACTICE } from '@/lib/writing-essay-list.mjs';
import {
  WRITING_TASK_LABELS,
  countWritingWords,
  formatWritingDate,
  regradeRequestCopy,
  regradeStatusText,
  writingBandLabel,
  writingTipPreview,
} from '@/lib/writing-result-model.mjs';

import { useNextClassAssignment } from './use-next-class-assignment';
import {
  REGRADE_MAX,
  REGRADE_MIN,
  useEssayDocx,
  useRegradeRequest,
  useWritingResult,
  useWritingTips,
  type ReadyView,
  type WritingTip,
} from './use-writing-result-v2';
import {
  AnnotatedEssay,
  Criteria,
  DeepAnalysis,
  MistakeList,
  RecurringMistakes,
  TopFixes,
  bandText,
  mistakesOf,
} from './writing-result-sections-v2';
import { WritingNextStepsV2 } from './writing-result-v2';
import styles from './writing-result-v2.module.css';

const HUB = '/writing/dashboard';
const MY_CLASS = '/course/assigned';

type PanelId = 'essay' | 'mistakes' | 'analysis' | 'improved';

function taskName(essay: any) {
  return `Writing ${(WRITING_TASK_LABELS as Record<string, string>)[essay?.task_type] || ''}`.trim();
}

function submittedLine(essay: any) {
  const date = formatWritingDate(essay?.created_at);
  const tier = String(essay?.grading_tier || 'standard').toLowerCase();
  return [
    'Phiếu nhận xét',
    date ? `nộp ${date}` : '',
    tier === 'standard' ? '' : `gói ${tier.charAt(0).toUpperCase()}${tier.slice(1)}`,
  ].filter(Boolean).join(' · ');
}

function Frame({ essay, fromMyClass, children }: { essay?: any; fromMyClass: boolean; children: ReactNode }) {
  const crumbs = fromMyClass
    ? [{ label: 'Lớp học của tôi', href: MY_CLASS }, { label: 'Kết quả' }]
    : [{ label: 'Writing', href: HUB }, { label: 'Kết quả' }];
  return (
    <LearnerPage title={`Kết quả ${taskName(essay)}`} lead={essay ? submittedLine(essay) : undefined} crumbs={crumbs}>
      {children}
    </LearnerPage>
  );
}

/** Open from 768px, folded on a phone (KetQuaWriting); always printed. */
function Prompt({ essay, onReload }: { essay: any; onReload: () => void }) {
  const id = useId();
  const [open, setOpen] = useState(true);
  useEffect(() => {
    if (window.matchMedia?.('(max-width: 767px)').matches) setOpen(false);
  }, []);
  const image = essay.task_type === 'task1_academic' ? essay.prompt_image_url : null;
  const enlarge = () => (window as any).AvImageLightbox?.open(image, 'Hình đề Task 1 của bài viết');
  if (!essay.prompt_text && !image) return null;
  return (
    <section className={styles.prompt}>
      <h2 className={styles.promptHead}>
        <button type="button" className={styles.promptToggle} aria-expanded={open} aria-controls={id} onClick={() => setOpen((value) => !value)}>
          Đề bài
        </button>
      </h2>
      <div id={id} className={styles.promptBody} data-open={open}>
        {essay.prompt_text ? <p lang="en" className={styles.promptText}>{essay.prompt_text}</p> : null}
        {image ? (
          <button type="button" className={styles.promptImage} onClick={enlarge}>
            <img src={image} alt="Hình đề Task 1 của bài viết" />
            <span className={styles.noPrint}>Bấm vào hình để phóng to</span>
          </button>
        ) : null}
        {essay.task_type === 'task1_academic' && !image && essay.prompt_image_lookup_failed ? (
          <RetryNotice title="Không tải được hình đề Task 1." onRetry={onReload} />
        ) : null}
      </div>
    </section>
  );
}

function OtherWork({ fromMyClass }: { fromMyClass: boolean }) {
  return (
    <p className={sheet.links}>
      <a href={fromMyClass ? MY_CLASS : HUB}>{fromMyClass ? 'Lớp học của tôi' : 'Bài viết của tôi'}</a>
      <a href="/writing/dashboard?tab=prompt-bank">Xem Kho đề</a>
      <a href="/library/writing-samples">Xem bài mẫu</a>
    </p>
  );
}

function failedWaitingNote(essay: any): string {
  if (essay?.is_self_practice === true) return FAILED_SELF_PRACTICE;
  if (
    essay
    && Object.prototype.hasOwnProperty.call(essay, 'review_mode')
    && (essay.review_mode === null || essay.review_mode === 'teacher_review')
  ) {
    return FAILED_ASSIGNED;
  }
  return 'Bài của bạn đã được lưu, nhưng phiếu kết quả chưa sẵn sàng. Bạn thử xem lại sau ít phút; nếu vẫn chưa có, hãy nhắn giáo viên.';
}

/** A mock essay whose exam is released without feedback for it: nothing is on its way. */
function MockWithoutFeedback({ essay, sittingId, onReload, fromMyClass }: { essay: any; sittingId: string; onReload: () => void; fromMyClass: boolean }) {
  return (
    <>
      <PageBlock id="wr-waiting" title="Bài thi thử này chưa có phần chữa">
        <p>Kỳ thi đã công bố kết quả. Bạn xem kết quả từng phần ở phiếu kết quả thi thử.</p>
        <div className={sheet.actions}><Button href={`/tests/mock/result?sitting=${encodeURIComponent(sittingId)}`}>Mở phiếu kết quả thi thử</Button></div>
      </PageBlock>
      <Prompt essay={essay} onReload={onReload} />
      <PageBlock id="wr-meanwhile" title="Luyện thêm"><OtherWork fromMyClass={fromMyClass} /></PageBlock>
    </>
  );
}

function Waiting({ essay, onReload, fromMyClass }: { essay: any; onReload: () => void; fromMyClass: boolean }) {
  // Only a status that is truly waiting gets steps; a failed grading or a
  // delivered essay without its feedback says that nothing can be shown yet.
  const progress = pendingProgress({ status: essay?.status, reviewMode: essay?.review_mode });
  const sittingId = mockWithoutFeedback(essay);
  if (sittingId) return <MockWithoutFeedback essay={essay} sittingId={sittingId} onReload={onReload} fromMyClass={fromMyClass} />;
  const isFailed = essay?.status === 'failed' && !essay?.mock_sitting_id;
  const title = progress
    ? progress.steps[progress.currentIndex].label
    : isFailed
      ? 'Chưa chấm được'
      : 'Chưa mở được phiếu kết quả';
  // Hôm nay leaves mock essays out of "Vừa có kết quả", so one that is being
  // marked again shows its steps without that sentence.
  const text = !progress
    ? isFailed
      ? failedWaitingNote(essay)
      : 'Bài của bạn đã được lưu, nhưng phiếu kết quả chưa sẵn sàng. Bạn thử xem lại sau ít phút; nếu vẫn chưa có, hãy nhắn giáo viên.'
    : essay?.mock_sitting_id && progress.note === TEACHER_REVIEW_NOTE ? null : progress.note;
  return (
    <>
      <PageBlock id="wr-waiting" title={title}>
        {progress ? (
          <ol className={styles.progress} aria-label="Tiến trình bài viết">
            {progress.steps.map((step, index) => (
              <li
                key={step.key}
                className={styles.progressStep}
                data-state={index < progress.currentIndex ? 'done' : index === progress.currentIndex ? 'current' : 'next'}
                aria-current={index === progress.currentIndex ? 'step' : undefined}
              >
                {step.label}{index < progress.currentIndex ? <span className={page.meta}> · xong</span> : null}
              </li>
            ))}
          </ol>
        ) : null}
        {text ? <p>{text}</p> : null}
        <div className={sheet.actions}><Button variant="secondary" onClick={onReload}>Xem lại trạng thái</Button></div>
      </PageBlock>
      {essay ? <Prompt essay={essay} onReload={onReload} /> : null}
      <PageBlock id="wr-meanwhile" title="Trong lúc chờ"><OtherWork fromMyClass={fromMyClass} /></PageBlock>
    </>
  );
}

function Regrade({ essay, essayId }: { essay: any; essayId: string }) {
  const { request, sending, error, clearError, send } = useRegradeRequest(essayId);
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const form = useRef<HTMLFormElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const copy = regradeRequestCopy(essay);

  useEffect(() => {
    if (open) form.current?.querySelector('textarea')?.focus();
  }, [open]);

  if (request === undefined) return null;
  const close = () => {
    setOpen(false);
    clearError();
    opener.current?.focus();
  };
  return (
    <PageBlock id="wr-regrade" title="Thắc mắc về điểm">
      {request ? <p role="status">{regradeStatusText(request).replace(/^[⏳✓]\s*/u, '')}</p> : (
        <>
          <div className={sheet.actions}>
            <Button ref={opener} variant="secondary" aria-expanded={open} onClick={() => (open ? close() : setOpen(true))}>{copy.button}</Button>
          </div>
          {copy.note ? <p className={page.meta}>{copy.note}</p> : null}
          {open ? (
            <form
              ref={form}
              className={styles.regrade}
              aria-label={copy.button}
              onSubmit={(event) => {
                event.preventDefault();
                void send(reason).then((sent) => { if (sent) setOpen(false); });
              }}
            >
              <p>Nêu rõ chỗ bạn chưa đồng ý để {copy.reviewer} xem lại.</p>
              <p className={page.meta}>
                {copy.online
                  ? 'Aver sẽ phản hồi thắc mắc của bạn trong 3 ngày. Nếu cần chấm lại, Aver sẽ thông báo bước tiếp theo.'
                  : 'Giáo viên sẽ xem lại yêu cầu, có thể chấm lại bằng AI hoặc chấm tay, thường trong vài ngày.'}
                {' '}Sau khi chấm lại, band có thể tăng, giữ nguyên hoặc giảm.
              </p>
              <Notice kind="warning" live="none">
                Khi {copy.reviewer} chấp nhận chấm lại, phiếu kết quả hiện tại sẽ tạm ẩn cho tới khi {copy.reviewer} chấm xong và trả bài mới.
              </Notice>
              <TextArea
                label="Lý do"
                rows={5}
                maxLength={REGRADE_MAX}
                value={reason}
                disabled={sending}
                error={error || undefined}
                hint={`${REGRADE_MIN} đến ${REGRADE_MAX} ký tự. Đã viết ${reason.trim().length}.`}
                placeholder="VD: Tôi nghĩ phần Task Response chưa được đánh giá đúng vì…"
                onChange={setReason}
              />
              <div className={sheet.actions}>
                <Button type="submit" loading={sending} loadingLabel="Đang gửi…" disabled={reason.trim().length < REGRADE_MIN}>Gửi yêu cầu</Button>
                <Button type="button" variant="secondary" disabled={sending} onClick={close}>Huỷ</Button>
              </div>
            </form>
          ) : null}
        </>
      )}
    </PageBlock>
  );
}

function Tips({ taskType }: { taskType: unknown }) {
  const tips = useWritingTips(taskType);
  const [selected, setSelected] = useState<WritingTip | null>(null);
  const html = useMemo(
    () => (selected ? (window as any).renderMarkdown?.(selected.body_markdown || '') || '' : ''),
    [selected],
  );
  if (!tips.length) return null;
  return (
    <div className={styles.noPrint}>
      <PageBlock id="wr-tips" title="Mẹo viết liên quan">
        <ul className={page.list}>
          {tips.map((tip) => (
            <li key={tip.id} className={page.row}>
              <span className={page.rowText}>
                <span className={page.itemTitle}>{tip.title || 'Mẹo viết'}</span>
                <span className={page.meta}>{writingTipPreview(tip.body_markdown)}</span>
              </span>
              <span className={page.action}>
                <Button className={styles.tipOpen} size="sm" variant="secondary" aria-label={`Đọc mẹo: ${tip.title || 'Mẹo viết'}`} onClick={() => setSelected(tip)}>Đọc</Button>
              </span>
            </li>
          ))}
        </ul>
      </PageBlock>
      <Dialog open={Boolean(selected)} onClose={() => setSelected(null)} size="md" title={selected?.title || 'Mẹo viết'}>
        <div className={`md-body ${styles.tip}`} dangerouslySetInnerHTML={{ __html: html }} />
      </Dialog>
    </div>
  );
}

/** Opened from the class while it still has work: that work is the main way on. */
function NextSteps({ essay, essayId, accountId, hasMistakes, fromMyClass }: {
  essay: any; essayId: string; accountId: string; hasMistakes: boolean; fromMyClass: boolean;
}) {
  const next = useNextClassAssignment({ enabled: fromMyClass, essayId, accountId });
  if (!next) return <WritingNextStepsV2 hasAnnotations={hasMistakes} essay={essay} />;
  return (
    <div className={`av2-root ${embed.embed} ${embed.embedNext}`}>
      {essay?.task_type === 'task1_academic' ? <Task1LearnLinks className={embed.credit} /> : null}
      {next.error ? <Notice kind="error" title={next.error} /> : null}
      <ResultNextSteps
        exits={[
          ...(hasMistakes ? [{ key: 'review' as const, label: 'Xem lại', href: '#annotations' }] : []),
          { key: 'next', label: 'Bài giao tiếp theo', detail: next.title, loading: next.opening, loadingLabel: 'Đang mở…', onClick: () => void next.open() },
          { key: 'retry', label: 'Luyện tiếp', href: HUB, detail: 'Trang kỹ năng' },
        ]}
      />
    </div>
  );
}

function Delivered({ view, essayId, accountId, fromMyClass, onReload }: {
  view: ReadyView; essayId: string; accountId: string; fromMyClass: boolean; onReload: () => void;
}) {
  const { essay, feedback, feedbackJson: json, instructorNote } = view;
  const hideScores = Boolean(essay.hide_subbands);
  const band = feedback.overall_band_score ?? json.overallBandScore;
  const essayText = typeof essay.essay_text === 'string' ? essay.essay_text : '';
  const mistakes = useMemo(() => mistakesOf(json), [json]);
  const improved = typeof json.improvedEssay === 'string' ? json.improvedEssay.trim() : '';
  const docx = useEssayDocx(essayId);
  const [panel, setPanel] = useState<PanelId>('essay');

  useEffect(() => {
    document.title = hideScores ? 'Phân tích bài viết' : `Phân tích bài viết — ${writingBandLabel(feedback, null)}`;
  }, [feedback.overall_band_score, hideScores]);

  const panels: Array<TabItem & { id: PanelId; title: string; body: ReactNode }> = [
    { id: 'essay', label: 'Bài viết có chú thích', title: 'Bài của bạn', body: <AnnotatedEssay essayText={essayText} mistakes={mistakes} /> },
    {
      id: 'mistakes',
      label: 'Lỗi cần sửa',
      count: mistakes.length,
      title: 'Lỗi cần sửa',
      body: <><MistakeList mistakes={mistakes} /><RecurringMistakes feedbackJson={json} /></>,
    },
    { id: 'analysis', label: 'Phân tích sâu', title: 'Phân tích sâu', body: <DeepAnalysis feedbackJson={json} hideScores={hideScores} accountId={accountId} /> },
    ...(improved ? [{
      id: 'improved' as const,
      label: 'Bài tham khảo',
      title: 'Bài của bạn, viết lại ở mức Band 8.0+',
      body: (
        <>
          <p className={styles.essayPlain} lang="en">{improved}</p>
          <p className={`${sheet.links} ${styles.noPrint}`}><a href="/library/writing-samples">Xem bài mẫu trong Thư viện</a></p>
        </>
      ),
    }] : []),
  ];

  // "Xem lại" of the next steps points at the essay, whatever tab is open.
  const openEssay = (event: MouseEvent) => {
    if ((event.target as Element).closest?.('a[href="#annotations"]')) setPanel('essay');
  };

  return (
    <div className={styles.sheet} onClickCapture={openEssay}>
      <Prompt essay={essay} onReload={onReload} />
      <div className={sheet.top}>
        <ResultGradingSource bandSource={feedback.band_source} reviewMode={essay.review_mode} creditSource={essay.credit_source} />
        <div className={`${sheet.actions} ${styles.noPrint}`}>
          <Button variant="secondary" loading={docx.downloading} loadingLabel="Đang tải…" onClick={() => void docx.download()}>Tải .docx</Button>
          <Button variant="secondary" onClick={() => window.print()}>In</Button>
        </div>
        {docx.error ? <div className={styles.noPrint}><Notice kind="error" title={docx.error} /></div> : null}
      </div>

      <div className={styles.summary} data-scores={!hideScores}>
        <section className={styles.score} aria-labelledby="wr-band">
          <h2 id="wr-band" className={sheet.scoreLabel}>{hideScores ? 'Độ dài bài' : 'Band ước lượng'}</h2>
          {hideScores ? null : <p className={sheet.scoreValue} data-testid="overall">{band == null ? 'Chưa có' : bandText(band)}</p>}
          <p className={sheet.note}>{countWritingWords(essayText)} từ</p>
          {hideScores ? <p className={sheet.note}>Giáo viên chọn tập trung vào nhận xét cho bài này nên phiếu không hiện band.</p> : null}
        </section>
        <TopFixes feedbackJson={json} essayText={essayText} />
        {hideScores ? null : <Criteria value={json.criteriaFeedback} />}
      </div>

      {instructorNote.trim() ? (
        <PageBlock id="wr-teacher" title="Lời giáo viên"><p className={sheet.prose}>{instructorNote.trim()}</p></PageBlock>
      ) : null}

      <div id="annotations" className={styles.feedback}>
        <Tabs className={styles.noPrint} items={panels.map(({ id, label, count }) => ({ id, label, count }))} active={panel} label="Phần của phiếu nhận xét" onChange={(id) => setPanel(id as PanelId)} />
        {panels.map((item) => (
          <div key={item.id} role="tabpanel" aria-label={item.label} className={styles.panel} data-panel={item.id} data-active={panel === item.id}>
            <h2 className={page.groupTitle}>{item.title}</h2>
            {item.body}
          </div>
        ))}
      </div>

      <div className={styles.noPrint}>
        <NextSteps essay={essay} essayId={essayId} accountId={accountId} hasMistakes={mistakes.length > 0} fromMyClass={fromMyClass} />
      </div>
      <div className={styles.noPrint}><Regrade essay={essay} essayId={essayId} /></div>
      <Tips taskType={essay.task_type} />
    </div>
  );
}

export function WritingResultPageV2({ accountId }: { accountId: string }) {
  const params = useSearchParams();
  const essayId = params?.get('essay_id') || params?.get('id') || '';
  const fromMyClass = params?.get('from') === 'my-class';
  const { view, reload } = useWritingResult(essayId, accountId);

  if (view.kind === 'loading') {
    return <Frame fromMyClass={fromMyClass}><p role="status">Đang tải bài viết…</p></Frame>;
  }
  if (view.kind === 'error') {
    return (
      <Frame fromMyClass={fromMyClass}>
        <RetryNotice title="Không tải được bài viết." onRetry={reload}>{view.message}</RetryNotice>
        <OtherWork fromMyClass={fromMyClass} />
      </Frame>
    );
  }
  if (view.kind === 'flagged') {
    return (
      <Frame essay={view.essay} fromMyClass={fromMyClass}>
        <Notice kind="warning" title="Bài viết đang được giữ lại để giáo viên xem.">
          {view.essay?.error_message || 'Giáo viên sẽ xem bài này trước khi trả kết quả.'}
        </Notice>
        <Prompt essay={view.essay} onReload={reload} />
        <OtherWork fromMyClass={fromMyClass} />
      </Frame>
    );
  }
  return (
    <Frame essay={view.essay} fromMyClass={fromMyClass}>
      {view.kind === 'ready'
        ? <Delivered view={view} essayId={essayId} accountId={accountId} fromMyClass={fromMyClass} onReload={reload} />
        : <Waiting essay={view.essay} onReload={reload} fromMyClass={fromMyClass} />}
    </Frame>
  );
}
