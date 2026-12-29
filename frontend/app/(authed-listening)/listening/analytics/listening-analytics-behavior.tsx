'use client';

import { useEffect, useState } from 'react';

import { formatVnDate } from '@/lib/account-model.mjs';
import { useAuth } from '@/lib/auth/auth-provider';
import { listeningProgrammeResultHref } from '@/lib/listening-library-context.mjs';
import { listeningQuestionTypeLabel, listeningSkillPracticeHref } from '@/lib/listening-question-types';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

export const RANGES = [
  ['7d', '7 ngày'],
  ['30d', '30 ngày'],
  ['all', 'Tất cả'],
] as const;

export const MODE_LABELS = {
  mini: 'Bài học / Mini test',
  drill: 'Luyện kỹ năng (drill)',
  full: 'Full test',
  practice: 'Luyện nhanh',
} as const;

export const MODE_ACTIONS = {
  mini: { href: '/listening/mini-test', label: 'Chọn mini test' },
  drill: { href: '/listening/skills', label: 'Luyện theo kỹ năng' },
  full: { href: '/listening/tests', label: 'Chọn full test' },
  practice: { href: '/listening/practice', label: 'Luyện nhanh' },
} as const;

export type RangeKey = typeof RANGES[number][0];
export type ModeKey = keyof typeof MODE_LABELS;

interface ModeMetric {
  count: number;
  scoredCount: number;
  attemptsCount: number;
  avgScore: number | null;
  completion: number | null;
}

interface DayMetric {
  key: string;
  date: string;
  count: number;
  avgScore: number | null;
}

interface RecentAttempt {
  key: string;
  title: string;
  date: string;
  scoreText: string;
  perfect: boolean;
  reportOnly: boolean;
  reviewHref: string | null;
}

interface ReportOnlyMetric {
  attemptsCount: number;
  completedCount: number;
  assistedCompletedCount: number;
  independentCompletedCount: number;
  reviewNeededCount: number;
}

interface QuestionTypeMetric {
  type: string;
  label: string;
  questions: number;
  tests: number;
  accuracy: number | null;
  enoughData: boolean;
  weak: boolean;
  practiceHref: string | null;
}

export interface QuestionTypeBlock {
  windowDays: number;
  degraded: boolean;
  tentativeQuestions: number;
  items: QuestionTypeMetric[];
}

export interface AnalyticsData {
  totalAttempts: number;
  byQuestionType: QuestionTypeBlock | null;
  byMode: Record<ModeKey, ModeMetric>;
  byDay: DayMetric[];
  recentAttempts: RecentAttempt[];
  weakestMode: ModeKey | null;
  reportOnly: ReportOnlyMetric;
}

type LoadState =
  | { status: 'loading' }
  | { status: 'ready'; data: AnalyticsData }
  | { status: 'error' };

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function finiteNumber(value: unknown): number | null {
  if (value == null || value === '') return null;
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

function nonNegativeNumber(value: unknown): number {
  const number = finiteNumber(value);
  return number !== null && number > 0 ? number : 0;
}

function textValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeMode(value: unknown): ModeMetric {
  const raw = objectValue(value);
  return {
    count: nonNegativeNumber(raw.count),
    scoredCount: nonNegativeNumber(raw.scored_count),
    attemptsCount: nonNegativeNumber(raw.attempts_count),
    avgScore: finiteNumber(raw.avg_score),
    completion: finiteNumber(raw.completion),
  };
}

function normalizeQuestionTypes(value: unknown): QuestionTypeBlock | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  const items = rawItems.flatMap((entry) => {
    const item = objectValue(entry);
    const type = textValue(item.type);
    if (!type) return [];
    const enoughData = item.enough_data === true;
    return [{
      type,
      label: listeningQuestionTypeLabel(type),
      questions: nonNegativeNumber(item.questions),
      tests: nonNegativeNumber(item.tests),
      accuracy: finiteNumber(item.accuracy),
      enoughData,
      weak: enoughData && item.weak === true,
      practiceHref: listeningSkillPracticeHref(item.practice_skill),
    }];
  }).slice(0, 8);
  return {
    windowDays: nonNegativeNumber(raw.window_days),
    degraded: raw.degraded === true,
    tentativeQuestions: nonNegativeNumber(raw.tentative_questions),
    items,
  };
}

function isModeKey(value: string): value is ModeKey {
  return Object.prototype.hasOwnProperty.call(MODE_LABELS, value);
}

export function normalizeAnalytics(payload: unknown): AnalyticsData {
  const root = objectValue(payload);
  const rawModes = objectValue(root.by_mode);
  const byMode = Object.fromEntries(
    (Object.keys(MODE_LABELS) as ModeKey[]).map((mode) => [mode, normalizeMode(rawModes[mode])]),
  ) as Record<ModeKey, ModeMetric>;

  const rawDays = Array.isArray(root.by_day) ? root.by_day : [];
  const byDay = rawDays.map((value, index) => {
    const raw = objectValue(value);
    const date = textValue(raw.date);
    return {
      key: `${date || 'day'}-${index}`,
      date,
      count: nonNegativeNumber(raw.count),
      avgScore: finiteNumber(raw.avg_score),
    };
  });

  const rawRecent = Array.isArray(root.recent_attempts) ? root.recent_attempts : [];
  const recentAttempts = rawRecent.map((value, index) => {
    const raw = objectValue(value);
    const attemptId = textValue(raw.id);
    const type = textValue(raw.type);
    const accuracy = finiteNumber(raw.accuracy);
    const status = textValue(raw.status);
    const reportOnly = textValue(raw.scoring_policy) === 'report_only' || type === 'programme';
    return {
      key: `${attemptId || textValue(raw.test_id) || 'attempt'}-${index}`,
      title: textValue(raw.title) || (isModeKey(type) ? MODE_LABELS[type] : type),
      // LIS-ANALYTICS-VN-DATE-1: dd/mm/yyyy on the Vietnam calendar day.
      date: formatVnDate(textValue(raw.created_at)) || '',
      scoreText: reportOnly
        ? status === 'submitted' ? raw.assisted === true ? 'đã hoàn thành · có hỗ trợ' : 'đã hoàn thành · độc lập' : status === 'abandoned' ? 'bỏ dở' : 'đang làm'
        : accuracy === null
        ? status === 'abandoned' ? 'bỏ dở' : 'đang làm'
        : `${Math.round(accuracy * 100)}%`,
      perfect: accuracy === 1,
      reportOnly,
      // LIS-ANALYTICS-PROGRAMME-LINK-1: a submitted programme attempt opens its
      // self-review result page; an ordinary attempt keeps the review page.
      reviewHref: status === 'submitted' && attemptId
        ? reportOnly
          ? listeningProgrammeResultHref('', attemptId)
          : `/listening/review?attempt_id=${encodeURIComponent(attemptId)}`
        : null,
    };
  });

  const weakest = textValue(root.weakest_mode);
  const reportOnly = objectValue(root.report_only);
  return {
    totalAttempts: nonNegativeNumber(root.total_attempts),
    byQuestionType: normalizeQuestionTypes(root.by_question_type),
    byMode,
    byDay,
    recentAttempts,
    weakestMode: isModeKey(weakest) ? weakest : null,
    reportOnly: {
      attemptsCount: nonNegativeNumber(reportOnly.attempts_count),
      completedCount: nonNegativeNumber(reportOnly.completed_count),
      assistedCompletedCount: nonNegativeNumber(reportOnly.assisted_completed_count),
      independentCompletedCount: nonNegativeNumber(reportOnly.independent_completed_count),
      reviewNeededCount: nonNegativeNumber(reportOnly.review_needed_count),
    },
  };
}

/** "07/12" from a backend VN-day key "2026-12-07"; anything else → "". */
export function vnDayMonth(date: string): string {
  const match = /^\d{4}-(\d{2})-(\d{2})$/.exec(date);
  return match ? `${match[2]}/${match[1]}` : '';
}

export function percent(value: number | null): string {
  return value === null ? '—' : `${Math.round(value * 100)}%`;
}

export function overall(data: AnalyticsData) {
  let weightedScore = 0;
  let scoredCount = 0;
  let weightedCompletion = 0;
  let attemptsCount = 0;
  (Object.keys(MODE_LABELS) as ModeKey[]).forEach((mode) => {
    const metric = data.byMode[mode];
    if (metric.avgScore !== null && metric.scoredCount > 0) {
      weightedScore += metric.avgScore * metric.scoredCount;
      scoredCount += metric.scoredCount;
    }
    if (metric.completion !== null && metric.attemptsCount > 0) {
      weightedCompletion += metric.completion * metric.attemptsCount;
      attemptsCount += metric.attemptsCount;
    }
  });
  return {
    average: scoredCount > 0 ? weightedScore / scoredCount : null,
    scoredCount,
    completion: attemptsCount > 0 ? weightedCompletion / attemptsCount : null,
  };
}

function RangeTabs({ range, onChange }: { range: RangeKey; onChange: (range: RangeKey) => void }) {
  return (
    <div className="range-tabs" role="group" aria-label="Khoảng thời gian">
      {RANGES.map(([key, label]) => (
        <button
          className={`range-tab${range === key ? ' is-active' : ''}`}
          data-range={key}
          type="button"
          aria-pressed={range === key}
          onClick={() => onChange(key)}
          key={key}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

function QuestionTypeSection({ block }: { block: QuestionTypeBlock }) {
  const hasEnoughData = block.items.some((item) => item.enoughData);
  const windowText = block.windowDays > 0 ? `${block.windowDays} ngày gần nhất` : 'khoảng đang xem';
  return (
    <section className="section-card question-type-panel" id="question-type-panel" aria-labelledby="question-type-heading">
      <div className="analytics-section-head">
        <div><p>Điểm yếu</p><h2 id="question-type-heading">Theo dạng câu</h2></div>
        <span>Lượt nộp đầu của mỗi đề, {windowText}</span>
      </div>
      {!hasEnoughData ? (
        <p className="analytics-empty-inline" id="question-type-empty">Làm thêm vài đề để thấy dạng câu hay sai.</p>
      ) : null}
      {block.items.length ? (
        <table className="mode-table question-type-table">
          <thead>
            <tr>
              <th>Dạng câu</th>
              <th className="num">Số câu</th>
              <th className="num">Đúng</th>
              <th>Nhận xét</th>
            </tr>
          </thead>
          <tbody id="question-type-body">
            {block.items.map((item) => (
              <tr data-question-type={item.type} data-weak={item.weak ? '1' : '0'} key={item.type}>
                <td data-label="Dạng câu">{item.label}</td>
                <td className="num" data-label="Số câu">{item.questions}</td>
                <td className="num" data-label="Đúng">{percent(item.accuracy)}</td>
                <td data-label="Nhận xét">
                  {item.weak ? <strong className="question-type-flag">Hay sai</strong> : null}
                  {!item.enoughData ? <span className="question-type-note">Chưa đủ bài</span> : null}
                  {item.weak && item.practiceHref ? (
                    <a className="question-type-practice" href={item.practiceHref}>Luyện dạng câu này <span aria-hidden="true">→</span></a>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {block.tentativeQuestions > 0 ? (
        <p className="analytics-empty-inline" id="question-type-tentative">
          {block.tentativeQuestions} câu thuộc đề đã được sửa sau khi bạn làm, nên chưa tính vào nhận xét.
        </p>
      ) : null}
      {block.degraded ? (
        <p className="analytics-empty-inline" id="question-type-degraded">Chưa đọc được nội dung của một vài đề, nên bảng có thể thiếu.</p>
      ) : null}
      <p className="analytics-empty-inline question-type-caption">Tính theo điểm đã chấm của từng lượt.</p>
    </section>
  );
}

function AnalyticsSurface({ data }: { data: AnalyticsData }) {
  const summary = overall(data);
  const maxCount = Math.max(1, ...data.byDay.map((day) => day.count));
  return (
    <div className="analytics-surface" id="analytics-surface">
      {data.weakestMode && (
        <div className="weakest-banner" id="weakest-banner">
          <div>
            <span>Loại bài cần luyện thêm</span>
            <strong>{MODE_LABELS[data.weakestMode]}</strong>
            <p>Đây là loại bài có điểm trung bình thấp nhất trong khoảng đang xem. Luyện thêm ở mục này để cải thiện kết quả chung.</p>
          </div>
          <a href={MODE_ACTIONS[data.weakestMode].href}>{MODE_ACTIONS[data.weakestMode].label} <span aria-hidden="true">→</span></a>
        </div>
      )}

      <section className="summary-grid" aria-label="Tổng quan kết quả">
        <div className="stat-card">
          <span className="stat-label">Tổng số lượt làm</span>
          <span className="stat-value" id="stat-total">{data.totalAttempts}</span>
        </div>
        <div className="stat-card">
          <span className="stat-label">Đúng trung bình</span>
          <span className="stat-value" id="stat-avg">{percent(summary.average)}</span>
          <span className="stat-sub" id="stat-avg-sub">
            {summary.average === null ? '' : `trong ${summary.scoredCount} đề, tính lượt nộp đầu của mỗi đề trong khoảng đang xem`}
          </span>
        </div>
        <div className="stat-card">
          <span className="stat-label">Tỷ lệ hoàn thành</span>
          <span className="stat-value" id="stat-acc">{percent(summary.completion)}</span>
        </div>
      </section>

      <section className="section-card report-only-panel" aria-labelledby="report-only-heading">
        <div className="analytics-section-head"><div><p>Luyện tập</p><h2 id="report-only-heading">Hoạt động luyện theo bài</h2></div><span>Không cộng vào điểm trung bình hoặc loại bài yếu nhất</span></div>
        <div className="report-only-grid">
          <div><strong>{data.reportOnly.attemptsCount}</strong><span>Lượt bắt đầu</span></div>
          <div><strong>{data.reportOnly.completedCount}</strong><span>Lượt hoàn thành (tất cả)</span></div>
          <div><strong>{data.reportOnly.independentCompletedCount}</strong><span>Hoàn thành độc lập</span></div>
          <div><strong>{data.reportOnly.assistedCompletedCount}</strong><span>Hoàn thành có hỗ trợ</span></div>
          <div><strong>{data.reportOnly.reviewNeededCount}</strong><span>Câu cần tự đối chiếu</span></div>
        </div>
      </section>

      <section className="section-card">
        <div className="analytics-section-head"><div><p>So sánh</p><h2>Theo loại bài</h2></div></div>
        <table className="mode-table">
          <thead>
            <tr>
              <th>Loại bài</th>
              <th className="num">Số bài</th>
              <th className="num">Đúng TB</th>
              <th className="num">Hoàn thành</th>
            </tr>
          </thead>
          <tbody id="mode-table-body">
            {(Object.keys(MODE_LABELS) as ModeKey[]).map((mode) => {
              const metric = data.byMode[mode];
              return (
                <tr data-mode={mode} key={mode}>
                  <td data-label="Loại bài">{MODE_LABELS[mode]}</td>
                  <td className="num" data-label="Số bài">{metric.count}</td>
                  <td className="num" data-label="Đúng TB">{percent(metric.avgScore)}</td>
                  <td className="num" data-label="Hoàn thành">{percent(metric.completion)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>

      {data.byQuestionType ? <QuestionTypeSection block={data.byQuestionType} /> : null}

      <section className="section-card">
        <div className="analytics-section-head"><div><p>Xu hướng</p><h2>14 ngày gần nhất</h2></div><span>Chiều cao cột = số lượt làm</span></div>
        <div className="day-chart" id="day-chart">
          {data.byDay.map((day) => {
            const height = Math.max(4, Math.round((day.count / maxCount) * 100));
            const title = `${vnDayMonth(day.date)} — ${day.count} lượt${
              day.avgScore === null ? '' : `, TB ${Math.round(day.avgScore * 100)}%`
            }`;
            return (
              <div
                className="day-bar"
                style={{ height: `${height}px` }}
                data-has-data={day.count > 0 ? '1' : '0'}
                title={title}
                role="img"
                aria-label={title}
                key={day.key}
              />
            );
          })}
        </div>
        <div className="day-labels" id="day-labels">
          {data.byDay.map((day) => <div key={day.key}>{vnDayMonth(day.date)}</div>)}
        </div>
      </section>

      <section className="section-card">
        <div className="analytics-section-head"><div><p>Lịch sử</p><h2>Hoạt động gần đây</h2></div><span>{data.recentAttempts.length} lượt</span></div>
        <ul className="recent-list" id="recent-list">
          {data.recentAttempts.map((attempt) => (
            <li key={attempt.key}>
              {attempt.reviewHref ? (
                <a
                  className="recent-mode"
                  href={attempt.reviewHref}
                  aria-label={`${attempt.reportOnly ? 'Xem phần tự đối chiếu' : 'Xem chữa bài'}: ${attempt.title}`}
                  title={attempt.reportOnly ? 'Xem phần tự đối chiếu' : 'Xem chữa bài'}
                >
                  {attempt.title}
                </a>
              ) : (
                <span className="recent-mode">{attempt.title}</span>
              )}
              <span className="recent-date">
                {attempt.date}
              </span>
              <span className={`recent-score${attempt.perfect ? ' is-perfect' : ''}`}>
                {attempt.scoreText}
              </span>
            </li>
          ))}
        </ul>
        {!data.recentAttempts.length ? <p className="analytics-empty-inline">Chưa có hoạt động gần đây.</p> : null}
      </section>
    </div>
  );
}

export function ListeningAnalyticsBehavior() {
  const { status, user } = useAuth();

  useEffect(() => {
    if (status === 'signed-out') window.location.replace('/login');
  }, [status]);

  const accountKey = status === 'signed-in' && user?.id ? user.id : null;
  return <ListeningAnalyticsDashboard accountKey={accountKey} key={accountKey || status} />;
}

function ListeningAnalyticsDashboard({ accountKey }: { accountKey: string | null }) {
  const [range, setRange] = useState<RangeKey>('30d');
  const [state, setState] = useState<LoadState>({ status: 'loading' });
  const [retryVersion, setRetryVersion] = useState(0);

  useEffect(() => {
    if (!accountKey) {
      setState({ status: 'loading' });
      return undefined;
    }

    const controller = new AbortController();
    let disposed = false;
    setState({ status: 'loading' });

    (async () => {
      const ready = await whenGlobalReady(
        () => !!window.api?.getWith,
        'window.api (listening analytics)',
      );
      if (!ready || disposed) {
        if (!disposed) setState({ status: 'error' });
        return;
      }
      try {
        const payload = await window.api.getWith<unknown>(
          `/api/listening/analytics?range=${encodeURIComponent(range)}`,
          undefined,
          { signal: controller.signal },
        );
        if (!disposed) setState({ status: 'ready', data: normalizeAnalytics(payload) });
      } catch (caught: unknown) {
        if (disposed || (caught instanceof DOMException && caught.name === 'AbortError')) return;
        setState({ status: 'error' });
      }
    })();

    return () => {
      disposed = true;
      controller.abort();
    };
  }, [accountKey, range, retryVersion]);

  const changeRange = (nextRange: RangeKey) => {
    if (nextRange === range) return;
    // Hide the previous range synchronously with the selected tab. Waiting for
    // the effect would briefly label stale figures as belonging to nextRange.
    setState({ status: 'loading' });
    setRange(nextRange);
  };

  return (
    <>
      <RangeTabs range={range} onChange={changeRange} />
      {state.status === 'loading' && (
        <div className="empty-state" id="state-loading" role="status">Đang tải…</div>
      )}
      {state.status === 'ready' && state.data.totalAttempts === 0 && (
        <div className="empty-state" id="state-empty" role="status">
          <p><strong>Chưa có dữ liệu luyện tập trong khoảng này.</strong></p>
          <p>Bắt đầu một bài nghe để thấy thống kê.</p>
          <a href="/listening">Bắt đầu luyện nghe</a>
        </div>
      )}
      {state.status === 'error' && (
        <div className="analytics-state is-error" id="state-error" role="alert">
          <div><strong>Chưa tải được thống kê</strong><p>Không tải được thống kê. Vui lòng thử lại.</p></div>
          <button type="button" onClick={() => setRetryVersion((value) => value + 1)}>Thử lại</button>
        </div>
      )}
      {state.status === 'ready' && state.data.totalAttempts > 0 && (
        <AnalyticsSurface data={state.data} />
      )}
    </>
  );
}
