'use client';

// `/tests/mock/result` for learner_v2 (sheet PhieuKetQua, section 4). Scores,
// links and the reasons for a missing band come from the same helpers as the
// old page. A missing band is never drawn as a number; the Overall appears only
// when the shared rule yields one.
import { LearnerPage, PageBlock, RetryNotice } from '@/components/learner/learner-page';
import page from '@/components/learner/learner-page.module.css';
import sheet from '@/components/learner/learner-result.module.css';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { ResultGradingSource } from '@/components/ui/result/result-grading-source';
import { ResultNextSteps } from '@/components/ui/result/result-next-steps';
import { vnDateTime } from '@/lib/mock-exam-org-model.mjs';

import {
  ResultContent, SKILL_LABELS, fmtBand, lrGapText, lrGaps, mockResultSummary, reviewCards, textOf,
  useMockResult, writingGapText, writingGaps,
  type LrSkill, type MockResultPayload, type ReviewCard,
} from './mock-result-behavior';
import styles from './mock-result-page-v2.module.css';
import { mockNextExits } from './mock-result-v2';

const TITLE = 'Kết quả bài thi thử của bạn';
const CRUMBS = [{ label: 'Thi thử', href: '/tests' }, { label: 'Kết quả thi thử' }];

/** The learner's own name for this exam, once their sittings are in. */
function examTitle(sittings: unknown, sittingId: string) {
  const rows = Array.isArray(sittings) ? sittings : (sittings as { sittings?: unknown } | null)?.sittings;
  if (!Array.isArray(rows)) return '';
  const mine = rows.find((row) => row?.sitting_id === sittingId);
  return typeof mine?.title === 'string' ? mine.title.trim() : '';
}

function correctLine(skills: LrSkill[], key: string) {
  const row = skills.find((skill) => skill.skill === key && skill.state === 'scored');
  return row?.score != null && row.max != null ? `Đúng ${row.score} trên ${row.max} câu` : '';
}

function SheetLinks({ cards }: { cards: ReviewCard[] }) {
  if (!cards.length) return null;
  return (
    <p className={sheet.links}>
      {cards.map((card) => (
        <a key={card.href} href={card.href} target="_blank" rel="noopener">{card.title}</a>
      ))}
    </p>
  );
}

function Sheet({ data, sittingId, sittings }: { data: MockResultPayload; sittingId: string; sittings: unknown }) {
  const { finalBands, displayed, overall, showOverall, comparison } = mockResultSummary({
    data, sittingId, sittings, v2: true,
  });
  const cards = reviewCards(data, sittingId);
  const lrSkills = data.lr_skills || [];
  const missingLr = lrGaps(lrSkills, finalBands).map(lrGapText);
  const missingWriting = writingGaps(data.writing_tasks || []).map(writingGapText);
  const retest = Object.keys(SKILL_LABELS).filter((skill) => data.retest_flags?.[skill]);
  // The examiner's Speaking note is a whole report with its own page.
  const notes = Object.entries(data.per_skill_notes || {})
    .filter(([key, value]) => Boolean(value) && !(key === 'speaking' && typeof value === 'object'));
  // A sheet whose skill has no band still opens from its own row.
  const unbanded = cards.filter((card) => !displayed.some((skill) => skill.key === card.skill));

  return (
    <>
      <div className={sheet.top}>
        <ResultGradingSource bandSource="teacher" />
        {showOverall ? (
          <div className={sheet.score}>
            <p className={sheet.scoreLabel}>Overall</p>
            <p className={sheet.scoreValue} data-testid="overall">{fmtBand(overall)}</p>
            {comparison ? <p className={page.meta} data-testid="mock-prior-comparison">{comparison.text}</p> : null}
          </div>
        ) : null}
        {retest.length ? (
          <Notice kind="warning" live="none" title={`Giám khảo yêu cầu thi lại: ${retest.map((skill) => SKILL_LABELS[skill]).join(', ')}.`}>
            Kết quả dưới đây vẫn là kết quả của lần thi này. Liên hệ lớp hoặc trung tâm để sắp lịch thi lại phần được yêu cầu.
          </Notice>
        ) : null}
        <div className={sheet.actions}>
          <Button variant="secondary" onClick={() => window.print()}>In / Lưu PDF</Button>
        </div>
      </div>

      <PageBlock id="skills" title="Kết quả từng kỹ năng" note="Thang IELTS 0–9, giám khảo xác nhận từng kỹ năng">
        <ul className={page.list}>
          {displayed.map((skill) => {
            const correct = correctLine(lrSkills, skill.key);
            return (
              <li key={skill.key} className={styles.skill} data-skill={skill.key}>
                <p className={page.itemTitle}>{skill.label}</p>
                <p className={sheet.band}><span className={page.meta}>Band </span>{fmtBand(finalBands[skill.key])}</p>
                {correct ? <p className={page.meta}>{correct}</p> : null}
                <SheetLinks cards={cards.filter((card) => card.skill === skill.key)} />
              </li>
            );
          })}
          {unbanded.length ? (
            <li className={page.row}>
              <div className={page.rowText}>
                <p className={page.itemTitle}>Phiếu của phần chưa có band</p>
                <SheetLinks cards={unbanded} />
              </div>
            </li>
          ) : null}
        </ul>
        {displayed.length ? null : <p className={page.meta}>Lượt thi này chưa có kỹ năng nào có band.</p>}
      </PageBlock>

      {missingLr.length || missingWriting.length ? (
        <PageBlock id="gaps" title="Phần chưa có điểm hoặc nhận xét">
          <ul className={page.list}>
            {[...missingLr, ...missingWriting.map((gap) => ({ ...gap, label: `Writing ${gap.label}` }))].map((gap, index) => (
              <li key={`${gap.label}:${index}`} className={page.row}>
                <div className={page.rowText}>
                  <p className={page.itemTitle}>{gap.label}: {gap.why}</p>
                  <p className={page.meta}>{gap.detail}</p>
                </div>
              </li>
            ))}
          </ul>
        </PageBlock>
      ) : null}

      {data.examiner_comment_vi ? (
        <PageBlock id="comment" title="Nhận xét của giám khảo">
          <p className={sheet.prose}>{data.examiner_comment_vi}</p>
        </PageBlock>
      ) : null}

      {notes.length ? (
        <PageBlock id="notes" title="Ghi chú từng kỹ năng">
          {notes.map(([key, value]) => (
            <div key={key} className={page.rowText}>
              <h3 className={page.groupTitle}>{SKILL_LABELS[key] || key}</h3>
              <p className={sheet.prose}>{textOf(value)}</p>
            </div>
          ))}
        </PageBlock>
      ) : null}

      <ResultNextSteps exits={mockNextExits(finalBands, data.assigned_skills)} />
    </>
  );
}

export function MockResultPageV2() {
  const { sittingId, result, sittings, error, pending, reload } = useMockResult();

  if (pending) {
    return (
      <LearnerPage title="Đang chờ giám khảo duyệt" crumbs={CRUMBS}
        lead="Bài của bạn đã được ghi nhận. Giám khảo sẽ chấm và công bố kết quả trong thời gian cam kết. Điểm và phần chữa bài sẽ hiện tại đây ngay khi có.">
        <div className={sheet.actions}>
          <Button href="/tests">Về Thi thử</Button>
          <Button href="/listening" variant="secondary">Luyện tập trong lúc chờ</Button>
        </div>
      </LearnerPage>
    );
  }
  if (!result) {
    return (
      <LearnerPage title={TITLE} crumbs={CRUMBS}>
        {error ? (
          <>
            <RetryNotice title="Chưa mở được kết quả." onRetry={reload}>{error}</RetryNotice>
            <div className={sheet.actions}><Button href="/tests" variant="secondary">Về Thi thử</Button></div>
          </>
        ) : <PageState kind="loading" title="Đang tải kết quả" />}
      </LearnerPage>
    );
  }
  // Vietnam time, no seconds. The printed sheet keeps the line it shares with the old page.
  const released = vnDateTime(result.released_at);
  const releasedAt = released ? `Công bố lúc ${released}` : '';
  return (
    <>
      <div className={styles.screen}>
        <LearnerPage title={TITLE} crumbs={CRUMBS} lead={[examTitle(sittings, sittingId), releasedAt].filter(Boolean).join(' · ')}>
          <Sheet data={result} sittingId={sittingId} sittings={sittings} />
        </LearnerPage>
      </div>
      <div className={styles.print} data-testid="print-sheet">
        <ResultContent data={result} sittingId={sittingId} sittings={sittings} v2 />
      </div>
    </>
  );
}
