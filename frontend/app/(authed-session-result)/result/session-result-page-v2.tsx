'use client';

// `/result` for learner_v2 (sheet PhieuKetQua, section 1): band and criteria,
// what to fix first, every answer with its recording, then what to do next.
// The bands, feedback and grammar links are the saved ones the old page shows.
import { Fragment } from 'react';

import { LearnerPage, PageBlock, RetryNotice } from '@/components/learner/learner-page';
import { ClassLateNote } from '@/components/learner/class-late-note';
import page from '@/components/learner/learner-page.module.css';
import sheet from '@/components/learner/learner-result.module.css';
import { compareSentence } from '@/components/ui/band-score';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { ResultGradingSource } from '@/components/ui/result/result-grading-source';
import { ResultNextSteps } from '@/components/ui/result/result-next-steps';
import { liveHref } from '@/components/ui/shell/learner-sections';
import { topicLabel } from '@/lib/speaking-topic-label.mjs';
import { weakestKps } from '@/lib/weakest-kps.mjs';

import { AnswerCard } from './session-result-answer-v2';
import {
  formatBand,
  formatDate,
  grammarPracticeHrefFor,
  prettySlug,
  trackGrammarRecommendationClick,
  trackNextClick,
  usePendingVocab,
  useQuestionCards,
  useResultContent,
  useSessionResult,
  useWeakKps,
  FINISH_SESSION_LABEL,
  NOT_COMPLETED_COPY,
  SETTLING_COPY,
  type TopFix,
} from './session-result-behavior';
import styles from './session-result-v2.module.css';

const PRACTICE = liveHref({ href: '/practice', today: null });
const CRITERIA = [
  ['fc', 'Fluency and Coherence'],
  ['lr', 'Lexical Resource'],
  ['gra', 'Grammatical Range and Accuracy'],
  ['p', 'Pronunciation'],
] as const;

type Content = ReturnType<typeof useResultContent>;

function wikiHref(item: { category?: string | null; anchor?: string | null }, slug: string) {
  return `/grammar/${encodeURIComponent(item.category || '')}/${encodeURIComponent(slug)}${item.anchor ? `#${encodeURIComponent(item.anchor)}` : ''}`;
}

function Score({ view }: { view: any }) {
  const previous = view.previousSameTopic;
  return (
    <div className={sheet.top}>
      {view.isMockSitting ? null : <ResultGradingSource bandSource="ai" />}
      {view.isCompleted ? null : (
        <Notice
          kind={view.settling ? 'info' : 'warning'}
          live={view.settling ? 'status' : 'none'}
          action={!view.settling && view.finishHref ? <a href={view.finishHref}>{FINISH_SESSION_LABEL}</a> : undefined}
        >
          {view.settling ? SETTLING_COPY : NOT_COMPLETED_COPY}
        </Notice>
      )}
      <div className={sheet.score}>
        <p className={sheet.scoreLabel}>Band ước lượng</p>
        {formatBand(view.overall) === '—'
          ? <p className={page.itemTitle}>Chưa có band</p>
          : <p className={sheet.scoreValue} data-testid="overall">{formatBand(view.overall)}</p>}
        {view.isMockSitting && formatBand(view.overall) !== '—'
          ? <p className={sheet.note}>Band ước tính: do AI chấm, không phải điểm thi IELTS chính thức.</p>
          : null}
        {previous ? (
          <>
            <p>{compareSentence(previous.overall.curr, { band: previous.overall.prev, date: previous.dateLabel || undefined })}, cùng chủ đề.</p>
            {previous.criteria.length ? (
              <p className={sheet.note}>
                {previous.criteria.map((item: any) => `${item.label} ${item.prevText} → ${item.currText}`).join(' · ')}
              </p>
            ) : null}
            <p className={sheet.links}><a href={previous.href}>Xem phiếu lần trước</a></p>
          </>
        ) : null}
      </div>
      {view.partialGrading ? <Notice live="none">{view.partialGrading.notice}</Notice> : null}
      {view.reliabilityNote ? <Notice live="none">{view.reliabilityNote.message}</Notice> : null}
    </div>
  );
}

function Criteria({ bands }: { bands: Record<string, number | null> }) {
  return (
    <PageBlock id="criteria" title="Điểm theo từng tiêu chí">
      <ul className={page.list}>
        {CRITERIA.map(([key, label]) => (
          <li key={key} className={page.row} data-criterion={key}>
            <p className={page.itemTitle} lang="en">{label}</p>
            {formatBand(bands[key]) === '—'
              ? <p className={page.meta}>Chưa có band</p>
              : <p className={sheet.band}><span className={page.meta}>Band </span>{formatBand(bands[key])}</p>}
          </li>
        ))}
      </ul>
    </PageBlock>
  );
}

function TopFixes({ items }: { items: TopFix[] }) {
  if (!items.length) return null;
  return (
    <PageBlock id="fixes" title={`${items.length} việc nên sửa trước`}>
      <ol className={sheet.steps}>
        {items.map((item) => (
          <li key={item.text} className={sheet.step}>
            <div className={sheet.stepBody}>
              <p className={page.itemTitle}>{item.text}</p>
              {item.detail ? <p>{item.detail}</p> : null}
              {item.count > 1 ? <p className={page.meta}>Gặp ở {item.count} câu</p> : null}
            </div>
          </li>
        ))}
      </ol>
    </PageBlock>
  );
}

function Answers({ view, sessionId, content }: { view: any; sessionId: string; content: Content }) {
  // One answer (Part 2) is the whole sheet, so it starts open.
  const cardState = useQuestionCards({
    sessionId,
    refreshedAudioUrls: content.refreshedAudioUrls,
    onPlayWord: content.playAudio,
    initialOpen: view.cards.length === 1 ? [view.cards[0].key] : [],
  });
  return (
    <PageBlock id="answers" title="Nghe lại và xem nhận xét từng câu">
      {view.cards.length ? (
        <div className={styles.answers}>
          {view.cards.map((card: any, index: number) => (
            <AnswerCard key={card.key} card={card} state={cardState(card, index)} content={content} />
          ))}
        </div>
      ) : <p className={page.meta}>Phiên này chưa có câu hỏi nào.</p>}
    </PageBlock>
  );
}

function Points({ title, items }: { title: string; items: string[] }) {
  return (
    <div className={sheet.column}>
      <h3 className={page.groupTitle}>{title}</h3>
      {items.length
        ? <ul className={sheet.points}>{items.map((item) => <li key={item}>{item}</li>)}</ul>
        : <p className={page.meta}>Chưa có nhận xét.</p>}
    </div>
  );
}

function GrammarLessons({ resources, practiceMap }: { resources: any[]; practiceMap: ReadonlyMap<string, string> }) {
  if (!resources.length) return null;
  return (
    <PageBlock id="grammar" title="Bài ngữ pháp liên quan">
      <ul className={page.list}>
        {resources.map((item) => {
          const practiceHref = grammarPracticeHrefFor(practiceMap, item.category, item.slug);
          const track = () => trackGrammarRecommendationClick(item.recId);
          return (
            <li key={`${item.slug}:${item.anchor}`} className={page.row}>
              <div className={page.rowText}>
                <a className={`${page.itemTitle} ${page.titleLink} ${styles.lessonLink}`} href={wikiHref(item, item.slug)} target="_blank" rel="noopener" onClick={track}>{item.title}</a>
                {item.summary ? <p>{item.summary}</p> : null}
                <p className={page.meta}>{item.reason}</p>
              </div>
              {practiceHref ? <div className={page.action}><Button variant="secondary" href={practiceHref} onClick={track}>Luyện tập</Button></div> : null}
            </li>
          );
        })}
      </ul>
    </PageBlock>
  );
}

function WeakPoints({ requestKey }: { requestKey: string }) {
  const items = useWeakKps(requestKey);
  if (!items.length) return null;
  return (
    <PageBlock id="weak" title="Điểm cần luyện" note={`${items.length} điểm ngữ pháp cần củng cố qua các buổi luyện của bạn`}>
      <ul className={`${page.list} ${sheet.links}`}>
        {weakestKps(items, 3).map((item, index) => {
          const title = item.title || prettySlug(item.ref_slug);
          return (
            <li key={`${item.ref_slug || 'kp'}:${index}`}>
              {item.category && item.ref_slug ? <a href={wikiHref(item, item.ref_slug)}>{title}</a> : title}
            </li>
          );
        })}
      </ul>
      <p className={sheet.links}><a href="/grammar/roadmap">Xem lộ trình của bạn</a></p>
    </PageBlock>
  );
}

function PendingVocab({ requestKey, onToast }: { requestKey: string; onToast: (message: string) => void }) {
  const { items, removeOne, keepAll } = usePendingVocab(requestKey, onToast);
  if (!items.length) return null;
  return (
    <PageBlock id="new-words" title="Từ vựng mới ghi nhận" note="Tự động lưu sau 24 giờ nếu bạn không chọn">
      <ul className={page.list}>
        {items.map((item) => (
          <li key={item.id} className={page.row}>
            <div className={page.rowText}>
              <p className={page.itemTitle} lang="en">{item.headword}</p>
              {item.definition_en ? <p lang="en">{item.definition_en}</p> : null}
              {item.definition_vi ? <p>{item.definition_vi}</p> : null}
              {item.context_sentence ? <p className={page.meta} lang="en">“{item.context_sentence}”</p> : null}
              {item.reason ? <p className={page.meta}>{item.reason}</p> : null}
              {item.session_id ? <p className={sheet.links}><a href={`/result?id=${encodeURIComponent(item.session_id)}`}>Xem buổi luyện có từ này</a></p> : null}
            </div>
            <div className={styles.controls}>
              <Button variant="secondary" aria-label={`Giữ từ ${item.headword || ''}`} onClick={() => void removeOne(item, 'confirm')}>Giữ</Button>
              <Button variant="text" aria-label={`Bỏ từ ${item.headword || ''}`} onClick={() => void removeOne(item, 'drop')}>Bỏ</Button>
            </div>
          </li>
        ))}
      </ul>
      <div className={sheet.actions}><Button variant="secondary" onClick={() => void keepAll()}>Giữ tất cả</Button></div>
    </PageBlock>
  );
}

function NextSteps({ view, sessionId, content }: { view: any; sessionId: string; content: Content }) {
  const { exits, retryRateLimit } = content;
  const rateLimit = retryRateLimit ? (
    <Notice
      kind="warning"
      title={retryRateLimit.message}
      action={retryRateLimit.links.map((link, index) => (
        <Fragment key={link.href}>{index > 0 ? ' · ' : null}<a href={link.href}>{link.label}</a></Fragment>
      ))}
    />
  ) : null;
  const more = (
    <div className={sheet.actions}>
      {view.mode === 'test_full' && !view.isMockSitting
        ? <Button variant="secondary" href="/speaking?tab=fulltest">Làm lại Thi thử Speaking 3 Part (AI chấm)</Button>
        : null}
      <Button variant="secondary" onClick={content.downloadPdf} loading={content.pdfBusy} loadingLabel="Đang tạo PDF…">Tải báo cáo PDF</Button>
      <Button variant="secondary" href={view.returnHref}>{view.isClassTask ? view.returnLabel : 'Quay lại Speaking'}</Button>
    </div>
  );
  return (
    <>
      {exits.length ? (
        <div onClickCapture={(event) => trackNextClick(event, sessionId)}>
          <ResultNextSteps exits={exits} retryExtra={rateLimit} />
        </div>
      ) : rateLimit}
      {content.nextAssignmentFailed
        ? <RetryNotice title="Không tải được danh sách bài tập tiếp theo của lớp." onRetry={content.reloadClassAssignments} />
        : null}
      {more}
    </>
  );
}

function Ready({ view, sessionId, requestKey, vocabBankEnabled, learnerV2Enabled }: {
  view: any; sessionId: string; requestKey: string; vocabBankEnabled: boolean; learnerV2Enabled: boolean;
}) {
  const content = useResultContent({ view, sessionId, requestKey, learnerV2Enabled });
  if (view.isSealed) {
    return (
      <PageState kind="empty" label="Chưa công bố" title="Kết quả chưa được công bố"
        body="Bài thi đang được niêm phong. Điểm và nhận xét sẽ xuất hiện trên trang kết quả thi thử sau khi giám khảo công bố."
        action={<Button href="/tests">Xem trạng thái bài thi</Button>} />
    );
  }
  return (
    <>
      <ClassLateNote kind="speaking" attemptId={sessionId} classWork={view.isClassTask} />
      <Score view={view} />
      {view.isPractice ? null : <Criteria bands={view.bands} />}
      <TopFixes items={view.topFixes} />
      <Answers view={view} sessionId={sessionId} content={content} />
      <PageBlock id="feedback" title="Nhận xét chung">
        <div className={sheet.columns}>
          <Points title="Điểm mạnh" items={view.strengths} />
          <Points title="Cần cải thiện" items={view.improvements} />
        </div>
        {view.takeaway ? <p><strong>Trọng tâm luyện tập:</strong> {view.takeaway}</p> : null}
      </PageBlock>
      <GrammarLessons resources={view.grammarResources} practiceMap={content.grammarPracticeMap} />
      <WeakPoints requestKey={requestKey} />
      {vocabBankEnabled ? <PendingVocab requestKey={requestKey} onToast={content.showToast} /> : null}
      <NextSteps view={view} sessionId={sessionId} content={content} />
      {content.toast ? <p role="alert" className={styles.toast}>{content.toast.message}</p> : null}
    </>
  );
}

export function SessionResultPageV2() {
  const { requestKey, sessionId, result, error, reload, vocabBankEnabled, learnerV2Enabled } = useSessionResult();
  const date = formatDate(result?.startedAt);
  const crumbs = result?.isClassTask
    ? [{ label: 'Bài tập theo buổi', href: '/course/assigned' }, { label: 'Kết quả' }]
    : [...(PRACTICE ? [{ label: 'Luyện tập', href: PRACTICE }] : []), { label: 'Speaking', href: '/speaking' }, { label: 'Kết quả' }];

  return (
    <LearnerPage
      title={(result && !result.isSealed && topicLabel(result.topic)) || 'Kết quả luyện tập'}
      lead={result ? [`Speaking Part ${result.part}`, date].filter(Boolean).join(' · ') : undefined}
      crumbs={crumbs}
    >
      {error ? (
        <>
          <RetryNotice title="Chưa tải được kết quả." onRetry={reload}>{error}</RetryNotice>
          <div className={sheet.actions}><Button href="/speaking" variant="secondary">Quay lại Speaking</Button></div>
        </>
      ) : !result ? <PageState kind="loading" title="Đang tải kết quả" />
        : (
          <Ready key={requestKey || ''} view={result} sessionId={sessionId} requestKey={requestKey || ''}
            vocabBankEnabled={vocabBankEnabled} learnerV2Enabled={learnerV2Enabled} />
        )}
    </LearnerPage>
  );
}
