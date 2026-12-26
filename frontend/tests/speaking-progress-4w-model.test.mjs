// SPK-PROGRESS-4W-1 (D-369): pure model behind the Speaking "4 tuần qua" card.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  chartGeometry,
  formatMetricValue,
  hasAnyTrend,
  metricSeries,
  metricSummaryText,
  roundHalfBand,
} from '../lib/speaking-progress-4w.mjs';

const week = (fields) => ({ label: 'w', start: '2026-12-14', end: '2026-12-20', band_p: null, band_fc: null, wpm: null, n_sessions: 0, n_answers: 0, ...fields });

test('band summary: >= 0.5 change is tăng/giảm, smaller is giữ quanh, first vs last week WITH data', () => {
  assert.equal(metricSummaryText('band', [5.5, null, null, 6.0]), 'tăng từ 5.5 lên 6.0');
  assert.equal(metricSummaryText('band', [null, 6.5, 6.0, null]), 'giảm từ 6.5 xuống 6.0');
  assert.equal(metricSummaryText('band', [5.5, 5.75, null, 5.9]), 'giữ quanh 6.0');
  assert.equal(metricSummaryText('band', [6.0, 6.4]), 'giữ quanh 6.5');
  // 8.2 - 7.7 is 0.4999… in floating point; it is still a half-band change.
  assert.equal(metricSummaryText('band', [7.7, null, null, 8.2]), 'tăng từ 7.5 lên 8.0');
  assert.equal(metricSummaryText('band', [4.1, 3.6]), 'giảm từ 4.0 xuống 3.5');
  assert.equal(metricSummaryText('band', [null, 6.0, null, null]), null);
  assert.equal(metricSummaryText('band', [null, null, null, null]), null);
});

test('pace summary: >= 10 words/min says faster/slower without praise, smaller is giữ quanh', () => {
  assert.equal(metricSummaryText('wpm', [98, null, 112, null]), 'nói nhanh hơn (từ 98 lên 112 từ/phút)');
  assert.equal(metricSummaryText('wpm', [120, 110]), 'nói chậm hơn (từ 120 xuống 110 từ/phút)');
  assert.equal(metricSummaryText('wpm', [100, 109.4]), 'giữ quanh 109 từ/phút');
  for (const text of [metricSummaryText('wpm', [98, 140]), metricSummaryText('wpm', [140, 98])]) {
    assert.doesNotMatch(text, /tốt|tệ|giỏi|kém|cải thiện/);
  }
});

test('bands display on the half-band grid', () => {
  assert.equal(roundHalfBand(6.24), 6.0);
  assert.equal(roundHalfBand(6.25), 6.5);
  assert.equal(formatMetricValue('band', 5.75), '6.0');
  assert.equal(formatMetricValue('wpm', 104.6), '105 từ/phút');
  assert.equal(formatMetricValue('wpm', null), '—');
});

test('a missing week is a gap: no line bridges it and no point is drawn at 0', () => {
  const geometry = chartGeometry([5.5, null, 6.0, 6.5]);
  assert.equal(geometry.points[1], null);
  assert.equal(geometry.segments.length, 1);
  assert.deepEqual(geometry.segments[0], [geometry.points[2], geometry.points[3]]);
  assert.equal(geometry.xs.length, 4);
  // Isolated points get dots but no line.
  const isolated = chartGeometry([6.0, null, 6.5, null]);
  assert.equal(isolated.segments.length, 0);
  assert.ok(isolated.points[0] && isolated.points[2]);
  // Higher value draws higher (smaller y).
  assert.ok(geometry.points[3].y < geometry.points[0].y);
  // No data at all: no line, no points.
  assert.deepEqual(chartGeometry([null, null]).segments, []);
});

test('empty state only when no metric has two weeks of data', () => {
  const payload = { weeks: [week({ band_p: 6 }), week({}), week({}), week({ wpm: 110 })] };
  assert.deepEqual(metricSeries(payload, 'band_p'), [6, null, null, null]);
  assert.equal(hasAnyTrend(payload), false);
  payload.weeks[2] = week({ wpm: 100 });
  assert.equal(hasAnyTrend(payload), true);
  assert.equal(hasAnyTrend(null), false);
  assert.deepEqual(metricSeries({ weeks: [week({ band_p: 'x' })] }, 'band_p'), [null]);
});
