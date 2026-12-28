'use client';

// v2 of /listening/analytics (sheet TienDo). Same request and normalizer as the
// old page. The chosen range lives on the URL (`range`), 30 days by default.
import { useEffect } from 'react';

import {
  MODE_ACTIONS, MODE_LABELS, RANGES, normalizeAnalytics, overall, percent, vnDayMonth,
  type AnalyticsData, type ModeKey, type QuestionTypeBlock,
} from '@/app/(authed-listening)/listening/analytics/listening-analytics-behavior';
import { Button } from '@/components/ui/button';
import { Chart, chartDomain } from '@/components/ui/chart';
import { DataTable } from '@/components/ui/data-table';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { StatCard, StatCardGrid } from '@/components/ui/stat-card';
import { getBrowserJson } from '@/lib/browser-api';
import { oneOf } from '@/lib/practice-list-model.mjs';

import styles from './listening-analytics-v2.module.css';
import { FilterChoices, ListError, ListLoading, PracticeListFrame } from './practice-list';
import { useListLoad } from './use-list-load';
import { useListQuery } from './use-list-query';
import { usePhone } from './use-phone';

const DEFAULT_RANGE = '30d';
const MODES = Object.keys(MODE_LABELS) as ModeKey[];

/** `null` leaves the table cell to say "chưa có", never a bare dash. */
const share = (value: number | null) => (value === null ? null : percent(value));

function Section({ id, title, note, children }: { id?: string; title: string; note?: string; children: React.ReactNode }) {
  return (
    <section id={id} aria-label={title} className={styles.section}>
      <h2 className={styles.sectionTitle}>{title}</h2>
      {note ? <p className={styles.note}>{note}</p> : null}
      {children}
    </section>
  );
}

type Figures = { key: string; title: string; figures: string; remark?: React.ReactNode };

/** A phone cannot show four columns, so there each table row is a list item with every figure in words. */
function FigureList({ items }: { items: Figures[] }) {
  return (
    <ul className={styles.recent}>
      {items.map((item) => (
        <li key={item.key}>
          <span className={styles.recentText}>
            <span className={styles.recentTitle}>{item.title}</span>
            <span className={styles.note}>{item.figures}</span>
          </span>
          {item.remark}
        </li>
      ))}
    </ul>
  );
}

function typeRemark(item: QuestionTypeBlock['items'][number]) {
  if (!item.enoughData) return <span className={styles.muted}>Chưa đủ bài</span>;
  if (!item.weak) return <span className={styles.muted}>Không thuộc nhóm hay sai</span>;
  return (
    <span className={styles.weak}>
      <strong>Hay sai</strong>
      {item.practiceHref ? <a href={item.practiceHref} aria-label={`Luyện dạng câu ${item.label}`}>Luyện dạng câu này</a> : null}
    </span>
  );
}

function QuestionTypes({ block }: { block: QuestionTypeBlock }) {
  const phone = usePhone();
  const window = block.windowDays > 0 ? `${block.windowDays} ngày gần nhất` : 'khoảng đang xem';
  return (
    <Section title="Theo dạng câu" note={`Tính theo điểm đã chấm ở lượt nộp đầu của mỗi đề, ${window}.`}>
      {!block.items.some((item) => item.enoughData) ? <p className={styles.text}>Làm thêm vài đề để thấy dạng câu hay sai.</p> : null}
      {block.items.length && phone ? (
        <FigureList
          items={block.items.map((item) => ({
            key: item.type,
            title: item.label,
            figures: `${item.questions} câu · ${item.accuracy === null ? 'chưa có tỷ lệ đúng' : `đúng ${percent(item.accuracy)}`}`,
            remark: typeRemark(item),
          }))}
        />
      ) : null}
      {block.items.length && !phone ? (
        <DataTable
          caption="Kết quả theo dạng câu"
          captionHidden
          rows={block.items}
          rowKey={(item) => item.type}
          columns={[
            { key: 'label', label: 'Dạng câu' },
            { key: 'questions', label: 'Số câu', align: 'end' },
            { key: 'accuracy', label: 'Đúng', align: 'end', render: (item) => share(item.accuracy) },
            {
              key: 'weak',
              label: 'Nhận xét',
              render: typeRemark,
            },
          ]}
          emptyState={null}
        />
      ) : null}
      {block.tentativeQuestions > 0 ? (
        <p className={styles.note}>{block.tentativeQuestions} câu thuộc đề đã được sửa sau khi bạn làm, nên chưa tính vào nhận xét.</p>
      ) : null}
      {block.degraded ? (
        <Notice kind="warning" live="none">Chưa đọc được nội dung của một vài đề, nên bảng có thể thiếu.</Notice>
      ) : null}
    </Section>
  );
}

function Days({ data }: { data: AnalyticsData }) {
  const days = data.byDay.filter((day) => vnDayMonth(day.date));
  if (!days.length) return null;
  const attempts = days.reduce((sum, day) => sum + day.count, 0);
  const active = days.filter((day) => day.count > 0).length;
  const scored = days.filter((day) => day.avgScore !== null);
  // A bar as tall as the axis would push its number out of the drawing: leave one step above it.
  const highest = Math.max(...days.map((day) => day.count));
  const axis = chartDomain('bar', [highest]);
  const domain = highest === axis.max ? { ...axis, max: axis.max + axis.step } : axis;
  const span = `${vnDayMonth(days[0].date)} đến ${vnDayMonth(days[days.length - 1].date)}`;
  return (
    <Section title="Nhịp luyện gần đây">
      <div className={styles.chart}>
        <Chart
          type="bar"
          title={attempts ? `${attempts} lượt làm trong ${active} ngày có luyện` : 'Chưa có lượt làm nào trong những ngày này'}
          subtitle={`Số lượt làm mỗi ngày · ${span}`}
          domain={domain}
          seriesLabel="Lượt làm"
          categoryLabel="Ngày"
          // The day of the month only: 14 "dd/mm" labels do not fit side by side.
          data={days.map((day) => ({ label: vnDayMonth(day.date).slice(0, 2), value: day.count }))}
          unit={`Trục ngang: ngày, từ ${span} · trục dọc: số lượt làm`}
          source="Nguồn: bài Listening bạn làm trên Aver Learning, tính theo ngày Việt Nam."
        />
      </div>
      {scored.length ? (
        <details className={styles.details}>
          <summary>Xem điểm trung bình từng ngày</summary>
          <ul>
            {scored.map((day) => <li key={day.key}>{vnDayMonth(day.date)}: đúng {percent(day.avgScore)}</li>)}
          </ul>
        </details>
      ) : null}
    </Section>
  );
}

function Surface({ data }: { data: AnalyticsData }) {
  const summary = overall(data);
  const weakest = data.weakestMode;
  const phone = usePhone();
  const modes = MODES.map((mode) => ({ mode, ...data.byMode[mode] }));

  // The Cambridge notice links to `#recent-list`; the section exists only after the data arrives.
  useEffect(() => {
    if (window.location.hash === '#recent-list') document.getElementById('recent-list')?.scrollIntoView?.();
  }, []);

  return (
    <>
      <StatCardGrid className={styles.stats}>
        <StatCard label="Tổng số lượt làm" value={data.totalAttempts} />
        {summary.average === null ? (
          <StatCard label="Đúng trung bình" value="Chưa có" state="insufficient" comparison="Chưa có bài nào được chấm điểm." />
        ) : (
          <StatCard label="Đúng trung bình" value={percent(summary.average)} context={`trong ${summary.scoredCount} đề, tính lượt nộp đầu của mỗi đề trong khoảng đang xem`} />
        )}
        {summary.completion === null ? (
          <StatCard label="Tỷ lệ hoàn thành" value="Chưa có" state="insufficient" comparison="Chưa có lượt làm nào để tính." />
        ) : (
          <StatCard label="Tỷ lệ hoàn thành" value={percent(summary.completion)} context="số lượt đã nộp trên số lượt đã mở" />
        )}
      </StatCardGrid>

      {weakest ? (
        <Notice
          live="none"
          title={`Nên luyện thêm: ${MODE_LABELS[weakest]}.`}
          action={<a href={MODE_ACTIONS[weakest].href}>{MODE_ACTIONS[weakest].label}</a>}
        >
          Đây là loại bài có điểm trung bình thấp nhất trong khoảng đang xem.
        </Notice>
      ) : null}

      <Section title="Theo loại bài">
        {phone ? (
          <FigureList
            items={modes.map((row) => ({
              key: row.mode,
              title: MODE_LABELS[row.mode],
              figures: [
                `${row.count} bài`,
                row.avgScore === null ? 'chưa có điểm trung bình' : `đúng trung bình ${percent(row.avgScore)}`,
                row.completion === null ? 'chưa có tỷ lệ hoàn thành' : `hoàn thành ${percent(row.completion)}`,
              ].join(' · '),
            }))}
          />
        ) : (
          <DataTable
            caption="Kết quả theo loại bài"
            captionHidden
            rows={modes}
            rowKey={(row) => row.mode}
            columns={[
              { key: 'mode', label: 'Loại bài', render: (row) => MODE_LABELS[row.mode] },
              { key: 'count', label: 'Số bài', align: 'end' },
              { key: 'avgScore', label: 'Đúng trung bình', align: 'end', render: (row) => share(row.avgScore) },
              { key: 'completion', label: 'Hoàn thành', align: 'end', render: (row) => share(row.completion) },
            ]}
            emptyState={null}
          />
        )}
      </Section>

      {data.byQuestionType ? <QuestionTypes block={data.byQuestionType} /> : null}

      <Days data={data} />

      <Section title="Luyện theo bài học" note="Phần này bạn tự đối chiếu, không cộng vào điểm trung bình và không dùng để xếp loại bài yếu.">
        <dl className={styles.figures}>
          <div><dt>Lượt bắt đầu</dt><dd>{data.reportOnly.attemptsCount}</dd></div>
          <div><dt>Lượt hoàn thành</dt><dd>{data.reportOnly.completedCount}</dd></div>
          <div><dt>Hoàn thành độc lập</dt><dd>{data.reportOnly.independentCompletedCount}</dd></div>
          <div><dt>Hoàn thành có hỗ trợ</dt><dd>{data.reportOnly.assistedCompletedCount}</dd></div>
          <div><dt>Câu cần tự đối chiếu</dt><dd>{data.reportOnly.reviewNeededCount}</dd></div>
        </dl>
      </Section>

      <Section id="recent-list" title="Hoạt động gần đây">
        {data.recentAttempts.length ? (
          <ul className={styles.recent}>
            {data.recentAttempts.map((attempt) => {
              const action = attempt.reportOnly ? 'Xem phần tự đối chiếu' : 'Xem chữa bài';
              return (
                <li key={attempt.key}>
                  <span className={styles.recentText}>
                    <span className={styles.recentTitle}>{attempt.title}</span>
                    <span className={styles.note}>{[attempt.date, attempt.scoreText].filter(Boolean).join(' · ')}</span>
                  </span>
                  {attempt.reviewHref ? <a href={attempt.reviewHref} aria-label={`${action}: ${attempt.title}`}>{action}</a> : null}
                </li>
              );
            })}
          </ul>
        ) : <p className={styles.text}>Chưa có hoạt động gần đây.</p>}
      </Section>
    </>
  );
}

export function ListeningAnalyticsV2({ accountId }: { accountId: string }) {
  const query = useListQuery();
  const range = oneOf(query.params.get('range'), RANGES.map(([key]) => key)) || DEFAULT_RANGE;
  const { state, retry } = useListLoad(`${accountId}:${range}`, async (signal) => normalizeAnalytics(
    await getBrowserJson('/api/listening/analytics', new URLSearchParams({ range }), signal),
  ));

  return (
    <PracticeListFrame
      title="Thống kê Listening"
      lede="Xem bạn đã luyện bao nhiêu, đúng bao nhiêu và nên luyện thêm phần nào."
      parents={[{ label: 'Listening', href: '/listening' }]}
      path="/listening/analytics"
    >
      <div className={styles.body}>
        <FilterChoices
          joined
          label="Khoảng thời gian"
          value={range}
          options={RANGES.map(([value, label]) => ({ value, label }))}
          onChange={(value) => query.update({ range: value === DEFAULT_RANGE ? null : value })}
        />
        {state.status === 'loading' ? <ListLoading title="Đang tải thống kê Listening" /> : null}
        {state.status === 'error' ? <ListError title="Chưa tải được thống kê." onRetry={retry} /> : null}
        {state.status === 'ready' && !state.data.totalAttempts ? (
          <PageState
            kind="empty"
            title="Chưa có dữ liệu luyện tập trong khoảng này"
            body="Làm một bài nghe để thấy thống kê, hoặc chọn khoảng thời gian dài hơn."
            action={<Button href="/listening">Chọn bài nghe</Button>}
          />
        ) : null}
        {state.status === 'ready' && state.data.totalAttempts ? <Surface key={range} data={state.data} /> : null}
      </div>
    </PracticeListFrame>
  );
}
