'use client';

// `/tests/mock/speaking-report` for learner_v2 (sheet PhieuKetQua, section 1).
// The examiner's note as they wrote it: criteria without a band are left out,
// not drawn as zero.
import { useMemo } from 'react';

import { LearnerPage, PageBlock, RetryNotice } from '@/components/learner/learner-page';
import page from '@/components/learner/learner-page.module.css';
import sheet from '@/components/learner/learner-result.module.css';
import { Button } from '@/components/ui/button';
import { PageState } from '@/components/ui/page-state';
import { ResultGradingSource } from '@/components/ui/result/result-grading-source';
import { ResultNextSteps } from '@/components/ui/result/result-next-steps';
import { useTodayNextLesson } from '@/components/ui/result/use-today-next-lesson';
import { resultExits } from '@/lib/result-next-step-model.mjs';
import { matchGrammarWikiLink } from '@/lib/speaking-session-result-model.mjs';

import { CRITERIA, display, formatBand, useSpeakingReport, type SpeakingNote } from './speaking-result-behavior';

const TITLE = 'Nhận xét Speaking';

function Report({ speaking, categories }: { speaking: SpeakingNote; categories: unknown }) {
  const nextLesson = useTodayNextLesson();
  const exits = useMemo(
    () => resultExits({ skill: 'speaking', hasAnnotations: false, retryHref: null, nextLesson }),
    [nextLesson],
  );
  const bands = speaking.bands || {};
  const banded = CRITERIA.filter(([key]) => bands[key] != null && bands[key] !== '');
  const metrics = Array.isArray(speaking.metrics) ? speaking.metrics : [];
  const sections = Array.isArray(speaking.sections) ? speaking.sections : [];
  const practice = sections.filter((section) => section.advice);
  const notes = sections.filter((section) => section.body);

  return (
    <>
      <div className={sheet.top}>
        <ResultGradingSource bandSource="teacher" />
        {speaking.intro ? (
          <section className={page.rowText} aria-labelledby="intro">
            <h2 id="intro" className={page.groupTitle}>Lời nhắn từ giáo viên</h2>
            <p className={sheet.prose}>{speaking.intro}</p>
          </section>
        ) : null}
      </div>

      <PageBlock id="criteria" title="Điểm theo từng tiêu chí">
        {banded.length ? (
          <ul className={page.list}>
            {banded.map(([key, label, code]) => (
              <li key={key} className={page.row} data-criterion={key}>
                <p className={page.itemTitle}>{label} <span className={page.meta}>{code}</span></p>
                <p className={sheet.band}><span className={page.meta}>Band </span>{formatBand(bands[key])}</p>
              </li>
            ))}
          </ul>
        ) : <p className={page.meta}>Giáo viên chưa ghi band từng tiêu chí cho lượt thi này.</p>}
      </PageBlock>

      {practice.length ? (
        <PageBlock id="practice" title="Ưu tiên luyện tiếp" note={`${practice.length} việc nên làm`}>
          <ol className={sheet.steps}>
            {practice.map((section, index) => {
              const wiki = matchGrammarWikiLink({
                text: `${section.title || ''} ${section.advice || ''}`,
                slug: section.grammar_slug,
                category: section.grammar_category,
              }, categories);
              return (
                <li key={`${section.title || 'practice'}:${index}`} className={sheet.step}>
                  <div className={sheet.stepBody}>
                    <p className={page.itemTitle}>{section.title || 'Bước luyện tập'}</p>
                    <p className={sheet.prose}>{section.advice}</p>
                    {wiki ? (
                      <p className={sheet.links}><a href={wiki.href} target="_blank" rel="noopener">Xem ngữ pháp: {wiki.title}</a></p>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ol>
        </PageBlock>
      ) : null}

      {notes.length ? (
        <PageBlock id="notes" title="Nhận xét chi tiết">
          {notes.map((section, index) => (
            <div key={`${section.title || 'section'}:${index}`} className={page.rowText}>
              {section.title ? <h3 className={page.groupTitle}>{section.title}</h3> : null}
              <p className={sheet.prose}>{section.body}</p>
            </div>
          ))}
        </PageBlock>
      ) : null}

      {metrics.length ? (
        <PageBlock id="metrics" title="Số đo từ bản ghi">
          <table className={sheet.table}>
            <thead><tr><th scope="col">Chỉ số</th><th scope="col">Của bạn</th><th scope="col">Trung bình lớp</th></tr></thead>
            <tbody>
              {metrics.map((metric, index) => (
                <tr key={`${String(metric.label ?? 'metric')}:${index}`}>
                  <th scope="row">{display(metric.label)}</th>
                  <td>{display(metric.value)}</td>
                  <td>{display(metric.class_avg)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </PageBlock>
      ) : null}

      <ResultNextSteps exits={exits as any} />
    </>
  );
}

export function SpeakingReportPageV2() {
  const { sittingId, result, categories, error, reload } = useSpeakingReport();
  const parent = sittingId ? `/tests/mock/result?sitting=${encodeURIComponent(sittingId)}` : '/tests';
  const crumbs = [
    { label: 'Thi thử', href: '/tests' },
    ...(sittingId ? [{ label: 'Kết quả thi thử', href: parent }] : []),
    { label: TITLE },
  ];
  const meta = result?.meta;
  const lead = [meta?.parts, meta?.duration ? `Bài thi dài ${meta.duration}` : null].filter(Boolean).join(' · ');

  return (
    <LearnerPage title={TITLE} lead={lead} crumbs={crumbs}>
      {result ? <Report speaking={result} categories={categories} /> : error ? (
        error.retryable ? (
          <>
            <RetryNotice title="Chưa mở được báo cáo Speaking." onRetry={reload}>{error.value}</RetryNotice>
            <div className={sheet.actions}><Button href={parent} variant="secondary">Về kết quả tổng</Button></div>
          </>
        ) : <PageState kind="empty" title="Chưa có nhận xét Speaking" body={error.value} action={<Button href={parent}>Về kết quả tổng</Button>} />
      ) : <PageState kind="loading" title="Đang tải nhận xét" />}
    </LearnerPage>
  );
}
