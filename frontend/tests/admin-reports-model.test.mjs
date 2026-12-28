// G09-T41 (ADMINIA-0074 FR-164): Báo cáo page model.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  NO_ATTEMPTS, NO_SCORE, activityReport, aiCostReport, cellKind, csvFileName, footTrafficQuery, formatCell, liveAdminHref,
  parseReportsQuery, rangeDays, rangeText, reportCsv, reportsHref, trafficReport,
} from '../lib/admin-reports-model.mjs';
import { ADMIN_NAV_GROUPS, adminNavMatch } from '../lib/admin-nav-registry.mjs';

const NOW = new Date('2026-11-23T03:00:00Z'); // 10:00 in Vietnam

const overview = (extra = {}) => ({
  students: { total: 40, active_7d: 12, active_30d: 25, by_cohort: [
    { cohort_id: 'c1', cohort_name: 'Lớp Tue–Thu 19:30', count: 14 },
    { cohort_id: null, cohort_name: null, count: 6 },
  ] },
  skills: {
    speaking: { sessions_total: 300, sessions_7d: 18, avg_band_7d: 6 },
    writing: { essays_total: 120, essays_7d: 9, feedback_pending: 3 },
    listening: { attempts_total: 80, attempts_7d: 0, content_count: 10, avg_score_7d: null, dictation_total: 5, dictation_7d: 1 },
    reading: { attempts_total: 60, attempts_7d: 4, avg_score_7d: 0.7 },
    vocab: { words_total: 1, due_review_today: 0 },
    grammar: { articles_viewed_7d: 0 },
  },
  errors: { undismissed: 0, last_24h: 0, last_7d: 0 },
  access_codes: { active: 1, by_type: { mass: 1, direct: 0, staff: 0 } },
  recent_activity: [],
  generated_at: '2026-11-23T03:00:00Z',
  partial_failures: [],
  ...extra,
});

describe('report URL state', () => {
  it('defaults to Hoạt động and 30 days, and drops unknown values', () => {
    assert.deepEqual(parseReportsQuery(''), { tab: 'hoat-dong', range: 30 });
    assert.deepEqual(parseReportsQuery('?tab=chi-phi-ai&range=90'), { tab: 'chi-phi-ai', range: 90 });
    assert.deepEqual(parseReportsQuery('tab=doanh-thu&range=365'), { tab: 'hoat-dong', range: 30 });
    assert.equal(reportsHref({ tab: 'luu-luong', range: 7 }), '/admin/reports?tab=luu-luong&range=7');
  });

  it('the four sidebar items open their own tab of /admin/reports', () => {
    const items = ADMIN_NAV_GROUPS.find((g) => g.id === 'reports').items;
    assert.deepEqual(items.map((i) => [i.href, i.available]), [
      ['/admin/reports?tab=hoat-dong', true],
      ['/admin/reports?tab=luu-luong', true],
      ['/admin/reports?tab=chi-phi-ai', true],
      ['/admin/reports?tab=chat-luong', true],
    ]);
    for (const item of items) {
      const [path, query] = item.href.split('?');
      assert.deepEqual(adminNavMatch(path, `?${query}`), { groupId: 'reports', itemId: item.id });
    }
  });

  it('maps the range onto the APIs and names the window in Vietnam time', () => {
    assert.deepEqual(rangeDays(7, NOW), { from: '2026-11-17', to: '2026-11-23' });
    assert.equal(footTrafficQuery(30, NOW).toString(), 'date_from=2026-10-25&date_to=2026-11-23');
    assert.equal(rangeText(7, NOW), '7 ngày gần nhất · 17/11/2026 – 23/11/2026');
    assert.equal(csvFileName('chi-phi-ai', 7, NOW), 'bao-cao-chi-phi-ai-2026-11-17-2026-11-23.csv');
  });

  it('links only to live pages', () => {
    assert.equal(liveAdminHref('/admin/usage'), '/admin/usage');
    // #2576 made /admin/learners live on staging; unbuilt/planned routes stay null.
    assert.equal(liveAdminHref('/admin/learners'), '/admin/learners');
    // Item 432 made /admin/speaking/grading live; a planned page stays null.
    assert.equal(liveAdminHref('/admin/speaking/grading'), '/admin/speaking/grading');
    assert.equal(liveAdminHref('/admin/notifications'), null);
    // #2743 made /tests live on staging; redirect and unbuilt/planned routes stay null.
    assert.equal(liveAdminHref('/tests'), '/tests');
    assert.equal(liveAdminHref('/exam'), null);
  });
});

describe('Hoạt động học viên', () => {
  it('reads the window that matches the range; 90 days says "chưa có" with the reason', () => {
    const tile = (range) => activityReport(overview(), range).tiles.find((t) => t.id === 'active');
    assert.equal(tile(7).value, 12);
    assert.equal(tile(30).value, 25);
    assert.equal(tile(90).value, null);
    assert.match(tile(90).reason, /7 và 30 ngày/);
  });

  it('a failed source block is "chưa có", never 0', () => {
    const out = activityReport(overview({ partial_failures: ['sessions_recent', 'essays_pending'] }), 7);
    assert.equal(out.tiles.find((t) => t.id === 'active').value, null);
    assert.equal(out.tiles.find((t) => t.id === 'pending').value, null);
    const speaking = out.tables[0].rows.find((r) => r[0].startsWith('Speaking'));
    assert.deepEqual(speaking, ['Speaking · phiên', null, 300]);
    // A real zero from a block that was read stays 0.
    assert.deepEqual(out.tables[0].rows.find((r) => r[0].startsWith('Listening')), ['Listening · lượt', 0, 80]);
  });

  it('lists learners per class, and drops the table when the class list failed', () => {
    const out = activityReport(overview(), 30);
    assert.deepEqual(out.tables[1].rows, [['Lớp Tue–Thu 19:30', 14], ['Lớp chưa đặt tên', 6]]);
    assert.equal(out.tables[1].caption, 'Một học viên học hai lớp được tính ở cả hai, nên tổng có thể lớn hơn số học viên.');
    const failed = activityReport(overview({ partial_failures: ['cohorts'] }), 30);
    assert.equal(failed.tables.length, 1);
    assert.match(failed.cohortsReason, /không đọc được/);
    assert.equal(activityReport({ nope: 1 }, 30), null);
  });
});

const traffic = (extra = {}) => ({
  date_from: '2026-11-17T00:00:00+00:00', date_to: '2026-11-23T23:59:59.999999+00:00', route: null,
  snapshot_to: '2026-11-23T02:59:55+00:00', effective_to: '2026-11-23T02:59:55+00:00',
  data_status: 'complete', total_views: 50, unique_visitors: 20, anonymous_hits: 8,
  top_pages: [{ path: '/', views: 30 }, { path: '/grammar', views: 20 }],
  daily: [{ date: '2026-11-18', views: 20 }, { date: '2026-11-20', views: 30 }],
  truncated: false, ...extra,
});

describe('Lưu lượng', () => {
  it('a complete read fills days without views with a real 0', () => {
    const out = trafficReport(traffic(), 7, NOW);
    const daily = out.tables[0].rows;
    assert.equal(daily.length, 7);
    assert.deepEqual(daily[0], ['17/11/2026', 0]);
    assert.deepEqual(daily[1], ['18/11/2026', 20]);
    assert.deepEqual(out.tables[1].rows[0], ['/', 30, 0.6]);
  });

  it('a partial read leaves missing days empty and marks totals as minimums', () => {
    const out = trafficReport(traffic({ data_status: 'partial', truncated: true }), 7, NOW);
    assert.equal(out.partial, true);
    assert.deepEqual(out.tables[0].rows[0], ['17/11/2026', null]);
    assert.equal(out.tiles[0].atLeast, true);
  });

  it('unavailable carries no number at all', () => {
    const out = trafficReport(traffic({ data_status: 'unavailable', total_views: null, unique_visitors: null, anonymous_hits: null, top_pages: [], daily: [] }), 7, NOW);
    assert.deepEqual([out.status, out.tiles, out.tables], ['unavailable', [], []]);
  });
});

const usage = (extra = {}) => ({
  overall: {
    calls: 10, priced_calls: 10, unpriced_calls: 0, failed_calls: 0, legacy_repriced_calls: 0, cost_usd: 1.5,
    by_service: {
      gemini: { calls: 2, priced_calls: 2, unpriced_calls: 0, cost_usd: 0.3 },
      claude: { calls: 8, priced_calls: 8, unpriced_calls: 0, cost_usd: 1.2 },
      whisper: { calls: 0, priced_calls: 0, unpriced_calls: 0, cost_usd: 0 },
    },
  },
  per_user: [],
  meta: { query_limit: 10000, returned_rows: 10, total_matching_rows: 10, truncated: false },
  ...extra,
});

describe('Chi phí AI', () => {
  it('cost, calls, unpriced and failed calls, and a service table without 0/0', () => {
    const out = aiCostReport(usage({
      overall: {
        ...usage().overall,
        unpriced_calls: 2,
        failed_calls: 1,
      },
    }));
    assert.deepEqual(out.tiles.map((t) => [t.id, t.value]), [['cost', 1.5], ['calls', 10], ['unpriced', 2], ['failed', 1]]);
    assert.match(out.tiles[0].note, /không gồm lượt gọi chưa có chi phí đơn vị/);
    const round = (v) => (v == null ? v : Math.round(v * 1e6) / 1e6);
    assert.deepEqual(out.tables[0].rows.map((r) => r.map((c) => (typeof c === 'number' ? round(c) : c))), [
      ['Claude', 8, 1.2, 0.15, 0.8, 'Đủ (8/8)'],
      ['Gemini', 2, 0.3, 0.15, 0.2, 'Đủ (2/2)'],
      ['Whisper', 0, 0, null, 0, 'Không có lượt gọi'],
    ]);
  });

  it('a capped read marks totals as minimums; writing_lookup_failed propagates even when truncated is false; foreign shape is null', () => {
    const capped = aiCostReport(usage({ meta: { query_limit: 10, returned_rows: 10, truncated: true } }));
    assert.equal(capped.truncated, true);
    assert.equal(capped.writingLookupFailed, false);
    const lookupFailed = aiCostReport(usage({ meta: { query_limit: 10000, returned_rows: 10, total_matching_rows: 10, truncated: false, writing_lookup_failed: true } }));
    assert.equal(lookupFailed.truncated, false);
    assert.equal(lookupFailed.writingLookupFailed, true);
    assert.equal(aiCostReport({ overall: {} }), null);
  });

  it('guards US$ / lượt and cost across mixed-pricing, all-unpriced, priced+failed, missing counters, and zero calls', () => {
    const out = aiCostReport(usage({
      overall: {
        calls: 17,
        priced_calls: 4,
        unpriced_calls: 6,
        failed_calls: 3,
        legacy_repriced_calls: 0,
        cost_usd: 1.8,
        by_service: {
          gemini: { calls: 5, priced_calls: 3, unpriced_calls: 2, cost_usd: 0.6 },
          whisper: { calls: 4, priced_calls: 0, unpriced_calls: 4, cost_usd: 0 },
          claude: { calls: 4, priced_calls: 1, unpriced_calls: 0, cost_usd: 0.6 },
          tts: { calls: 4, cost_usd: 0.6 },
          elevenlabs: { calls: 0, priced_calls: 0, unpriced_calls: 0, cost_usd: 0 },
        },
      },
    }));
    const round = (v) => (v == null ? v : Math.round(v * 1e6) / 1e6);
    const rows = Object.fromEntries(out.tables[0].rows.map((r) => [r[0], r.map((c) => (typeof c === 'number' ? round(c) : c))]));
    assert.deepEqual(rows.Gemini, ['Gemini', 5, 0.6, null, 0.333333, 'Chưa đủ (3/5 lượt có giá)']);
    assert.deepEqual(rows.Whisper, ['Whisper', 4, null, null, null, 'Chưa có đơn giá (0/4 lượt)']);
    assert.deepEqual(rows.Claude, ['Claude', 4, 0.6, null, 0.333333, 'Chưa đủ (1/4 lượt có giá)']);
    assert.deepEqual(rows.TTS, ['TTS', 4, 0.6, null, 0.333333, 'Không rõ số lượt có đơn giá']);
    assert.deepEqual(rows.ElevenLabs, ['ElevenLabs', 0, 0, null, 0, 'Không có lượt gọi']);

    const allUnpriced = aiCostReport(usage({
      overall: {
        calls: 4, priced_calls: 0, unpriced_calls: 4, failed_calls: 0, cost_usd: 0,
        by_service: { whisper: { calls: 4, priced_calls: 0, unpriced_calls: 4, cost_usd: 0 } },
      },
    }));
    assert.equal(allUnpriced.tiles.find((t) => t.id === 'cost').value, null);
    assert.deepEqual(allUnpriced.tables[0].rows[0], ['Whisper', 4, null, null, null, 'Chưa có đơn giá (0/4 lượt)']);
  });
});

describe('formatting and CSV', () => {
  it('CSV: a text cell that starts like a formula is neutralised, numbers stay numbers', () => {
    const report = activityReport(overview({ students: { ...overview().students, by_cohort: [
      { cohort_id: 'c1', cohort_name: '=HYPERLINK("https://x.test","bấm")', count: 3 },
      { cohort_id: 'c2', cohort_name: '+cmd|calc', count: 4 },
      { cohort_id: 'c3', cohort_name: '-1+2', count: 5 },
      { cohort_id: 'c4', cohort_name: '@SUM(A1)', count: 6 },
      { cohort_id: 'c5', cohort_name: 'Lớp Tue–Thu 19:30', count: 7 },
    ] } }), 30);
    const lines = reportCsv(report.tables.filter((t) => t.id === 'cohorts')).split('\r\n');
    assert.deepEqual(lines.slice(2, 7), [
      `"'=HYPERLINK(""https://x.test"",""bấm"")",3`,
      "'+cmd|calc,4",
      "'-1+2,5",
      "'@SUM(A1),6",
      'Lớp Tue–Thu 19:30,7',
    ]);
    const money = reportCsv([{ title: 'T', columns: [{ label: 'A', kind: 'text' }, { label: 'B', kind: 'usd' }, { label: 'C', kind: 'pct' }, { label: 'D', kind: 'count' }], rows: [['x', 1.5, 0.25, 0]] }]);
    assert.equal(money.split('\r\n')[2], 'x,1.50,25.0,0');
  });

  it('UI: US$ with two digits, "chưa có" for a missing number', () => {
    assert.equal(formatCell(1.5, 'usd'), '1,50 US$');
    assert.equal(formatCell(null, 'count'), 'chưa có');
    assert.equal(formatCell(0.6, 'pct'), '60%');
  });

  it('CSV: one block per table, dot decimals, two-digit US$, empty cell for no data', () => {
    const csv = reportCsv([
      { title: 'Hình 7 · Chi phí AI theo dịch vụ', columns: [{ label: 'Dịch vụ', kind: 'text' }, { label: 'Chi phí US$', kind: 'usd' }], rows: [['Claude', 1.2], ['Gemini, Flash', null]] },
      { title: 'Hình 3', columns: [{ label: 'Ngày', kind: 'text' }, { label: 'Lượt xem', kind: 'count' }], rows: [['17/11/2026', 0]] },
    ]);
    assert.equal(csv, 'Hình 7 · Chi phí AI theo dịch vụ\r\nDịch vụ,Chi phí US$\r\nClaude,1.20\r\n"Gemini, Flash",\r\n\r\nHình 3\r\nNgày,Lượt xem\r\n17/11/2026,0\r\n');
  });
});

// ADMIN-REPORTS-AVG-ACTIVITY-1 (D-435): Bảng 3 averages and Bảng 4 feed data.
describe('Hoạt động học viên · điểm trung bình và hoạt động gần đây', () => {
  const withSkills = (skills, extra = {}) => overview({ skills: { ...overview().skills, ...skills }, ...extra });
  const avgs = (raw) => activityReport(raw, 30).averages;
  const shown = (table) => table.rows.map((row, r) => formatCell(row[1], cellKind(table, r, 1)));
  const csvRows = (table) => reportCsv([table]).split('\r\n').slice(2, 5);

  it('band 6.25 → "6.3", fraction 0.734 → "73,4%", no attempt → "—" on screen and in the CSV', () => {
    const table = avgs(withSkills({
      speaking: { ...overview().skills.speaking, avg_band_7d: 6.25 },
      reading: { ...overview().skills.reading, avg_score_7d: 0.734 },
      listening: { ...overview().skills.listening, avg_score_7d: null },
    }));
    assert.equal(table.title, 'Bảng 3 · Điểm trung bình 7 ngày');
    assert.match(table.caption, /— = 7 ngày qua chưa có lượt/);
    assert.deepEqual(shown(table), ['6.3', '73,4%', '—']);
    assert.deepEqual(csvRows(table), [
      'Speaking · band trung bình,6.3,band IELTS',
      'Reading · tỉ lệ đúng trung bình,73.4,% câu đúng',
      'Listening · tỉ lệ đúng trung bình,—,% câu đúng',
    ]);
  });

  it('a failed block breaks only its own row: "chưa có" on screen, an empty CSV cell, never "—"', () => {
    for (const [block, index] of [['sessions_recent', 0], ['reading_recent', 1], ['listening_recent', 2]]) {
      const table = avgs(withSkills({
        speaking: { ...overview().skills.speaking, avg_band_7d: 6.5 },
        reading: { ...overview().skills.reading, avg_score_7d: 0.5 },
        listening: { ...overview().skills.listening, avg_score_7d: null },
      }, { partial_failures: [block] }));
      const expected = ['6.5', '50%', '—'];
      expected[index] = 'chưa có';
      assert.deepEqual(shown(table), expected, block);
      assert.equal(table.missingText, 'chưa có');
      assert.equal(csvRows(table)[index].split(',')[1], '', block);
    }
  });

  it('attempts but no usable score is "chưa có điểm", not "chưa có lượt" (screen and CSV)', () => {
    // Backend: a submitted Listening attempt without auto-scored questions
    // counts in attempts_7d but gives avg_score_7d = null.
    const table = avgs(withSkills({
      speaking: { ...overview().skills.speaking, sessions_7d: 2, avg_band_7d: null },
      reading: { ...overview().skills.reading, attempts_7d: 0, avg_score_7d: null },
      listening: { ...overview().skills.listening, attempts_7d: 1, avg_score_7d: null },
    }));
    assert.deepEqual(table.rows.map((r) => r[1]), [NO_SCORE, NO_ATTEMPTS, NO_SCORE]);
    assert.deepEqual(shown(table), ['chưa có điểm', '—', 'chưa có điểm']);
    assert.deepEqual(csvRows(table).map((line) => line.split(',')[1]), ['chưa có điểm', '—', 'chưa có điểm']);
    assert.match(table.caption, /"chưa có điểm" = có lượt nhưng chưa lượt nào có điểm đủ điều kiện/);
    // An unreadable count claims neither "no attempt" nor "attempts": 'chưa có'.
    const unknown = avgs(withSkills({ listening: { ...overview().skills.listening, attempts_7d: undefined, avg_score_7d: null } }));
    assert.equal(unknown.rows[2][1], null);
    // A failed source still wins over both.
    const failed = avgs(withSkills({ listening: { ...overview().skills.listening, attempts_7d: 1, avg_score_7d: null } }, { partial_failures: ['listening_recent'] }));
    assert.equal(failed.rows[2][1], null);
    assert.equal(csvRows(failed)[2].split(',')[1], '');
  });

  it('an average outside its scale is not shown as a number', () => {
    const table = avgs(withSkills({
      speaking: { ...overview().skills.speaking, avg_band_7d: 12 },
      reading: { ...overview().skills.reading, avg_score_7d: 1.5 },
      listening: { ...overview().skills.listening, avg_score_7d: 'x' },
    }));
    assert.deepEqual(table.rows.map((r) => r[1]), [null, null, null]);
  });

  it('feed: rows kept as the overview sends them; unavailable on the same blocks as V1', () => {
    const rows = [
      { timestamp: '2026-11-23T02:00:00Z', user_id: 'u1', user_email: 'a@x.test', skill: 'speaking', action: 'Hoàn thành buổi Speaking', score: 6.5, link: '/result?session_id=s1' },
      { user_id: 'u2', skill: 'reading' },
    ];
    const ok = activityReport(overview({ recent_activity: rows }), 30).activity;
    assert.equal(ok.unavailable, false);
    assert.deepEqual(ok.rows, [rows[0]]);
    for (const block of ['students', 'sessions_recent', 'essays_recent', 'reading_recent', 'listening_recent', 'dictation_recent', 'activity_emails']) {
      const out = activityReport(overview({ recent_activity: rows, partial_failures: [block] }), 30).activity;
      assert.equal(out.unavailable, true, block);
      assert.equal(out.rows.length, 1, block);
    }
    assert.equal(activityReport(overview({ partial_failures: ['cohorts', 'errors_24h'] }), 30).activity.unavailable, false);
    const partial = activityReport(overview({ recent_activity: rows, partial_failures: ['essays_recent'] }), 30).activity;
    assert.deepEqual([partial.rowsFailed, partial.emailsFailed], [true, false]);
    const emails = activityReport(overview({ recent_activity: rows, partial_failures: ['activity_emails'] }), 30).activity;
    assert.deepEqual([emails.rowsFailed, emails.emailsFailed], [false, true]);
    const clean = activityReport(overview({ recent_activity: rows }), 30).activity;
    assert.deepEqual([clean.rowsFailed, clean.emailsFailed], [false, false]);
  });

  it('the tab CSV has no learner email: Bảng 4 is not a table', () => {
    const out = activityReport(overview({ recent_activity: [
      { timestamp: '2026-11-23T02:00:00Z', user_id: 'u1', user_email: 'learner@x.test', skill: 'speaking', action: 'A', score: 6 },
    ] }), 30);
    const csv = reportCsv([...out.tables, out.averages]);
    assert.ok(!csv.includes('@'));
    assert.ok(!csv.includes('user_email'));
    assert.match(csv, /Bảng 3 · Điểm trung bình 7 ngày/);
  });
});
