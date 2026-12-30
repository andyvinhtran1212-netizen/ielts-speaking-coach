// Gói L (mục 861 · D-xxx · V2-PAGE-LOAD-COUNT-1): pure metrics, causal waterfall
// builder (from held-response probes, never timestamp guessing), and red-flag
// evaluator. Zero CSS/source-file reads (TESTPOLICY-0057).

export const RED_THRESHOLDS = Object.freeze({
  slowerMs: 300,
  heavierKb: 60,
  maxCls: 0.1,
});

export function medianAndRange(values = []) {
  const nums = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (nums.length === 0) return { median: null, min: null, max: null };
  const mid = Math.floor(nums.length / 2);
  const median = nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
  return { median: Math.round(median), min: Math.round(nums[0]), max: Math.round(nums[nums.length - 1]) };
}

/** Float median rounded to 1 decimal place (used consistently for transferKb column and red flag). */
export function medianFloat(values = []) {
  const nums = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const mid = Math.floor(nums.length / 2);
  const median = nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
  return Number(median.toFixed(1));
}

/** Maximum numeric value (used consistently for CLS column and red flag). */
export function maxValue(values = []) {
  const nums = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
  return nums.length === 0 ? null : Math.max(...nums);
}

/** Điều kiện 2: keep Next.js viewport prefetches separate from page requests/bytes. */
export function isNextPrefetchRequest({ headers = {}, url = '' } = {}) {
  const h = Object.fromEntries(Object.entries(headers || {}).map(([k, v]) => [String(k).toLowerCase(), String(v).toLowerCase()]));
  if (h['next-router-prefetch'] === '1' || h.purpose === 'prefetch') return true;
  return /(?:\?|&)_rsc=/.test(String(url || '')) && h['next-router-state-tree'] !== undefined;
}

/** Exclude analytics / error-log beacons from API counts and duplicate checks. */
export function isTelemetryRequest(url = '') {
  try {
    const pathname = new URL(String(url || ''), 'http://127.0.0.1').pathname;
    return /\/(?:analytics|error-logs)(?:\/|$)/.test(pathname);
  } catch {
    return /\/(?:analytics|error-logs)(?:\/|$|\?)/.test(String(url || ''));
  }
}

/**
 * Find duplicate API calls within the SAME navigation load (`navId`),
 * excluding Next prefetches and analytics/error-log telemetry beacons.
 */
export function findDuplicateApiCalls(requests = []) {
  const counts = new Map();
  for (const r of requests) {
    if (!r || r.isPrefetch) continue;
    const rawUrl = String(r.url || '');
    if (isTelemetryRequest(rawUrl)) continue;
    const navKey = r.navId != null ? `#${r.navId}:` : '';
    const key = `${String(r.method || 'GET').toUpperCase()} ${rawUrl}`;
    const mapKey = `${navKey}${key}`;
    const prev = counts.get(mapKey);
    counts.set(mapKey, { key, navId: r.navId ?? 0, count: (prev?.count || 0) + 1 });
  }
  return [...counts.values()]
    .filter((entry) => entry.count > 1)
    .map(({ key, count, navId }) => ({ key, count, navId }));
}

/**
 * Điều kiện 1: compute the longest causal waterfall chain from hold probes.
 * `edges` is an array of `{ from, to }` where holding `from` prevented `to`
 * from being sent.
 */
export function buildWaterfallByHolding(edges = []) {
  const graph = new Map();
  const nodes = new Set();
  for (const edge of edges) {
    if (!edge?.from || !edge?.to || edge.from === edge.to) continue;
    nodes.add(edge.from);
    nodes.add(edge.to);
    if (!graph.has(edge.from)) graph.set(edge.from, []);
    const list = graph.get(edge.from);
    if (!list.includes(edge.to)) list.push(edge.to);
  }
  if (nodes.size === 0) return { length: 0, chain: [] };

  let best = [];
  const dfs = (node, path) => {
    if (path.length > best.length) best = path.slice();
    const nexts = graph.get(node) || [];
    for (const next of nexts) {
      if (path.includes(next)) continue; // cycle guard
      path.push(next);
      dfs(next, path);
      path.pop();
    }
  };
  for (const n of nodes) dfs(n, [n]);
  return { length: best.length, chain: best };
}

/** Compute time spent showing blank/old/new states from rAF timeline `[[state, ts], ...]`. */
export function summarizeSurfaceTimeline(timeline = [], endMs = 0) {
  let blankMs = 0;
  let oldFlashMs = 0;
  let firstNewTextMs = null;
  for (let i = 0; i < timeline.length; i += 1) {
    const [state, start] = timeline[i];
    const next = i + 1 < timeline.length ? timeline[i + 1][1] : Math.max(endMs, start);
    const dur = Math.max(0, next - start);
    if (state === 'trống') blankMs += dur;
    else if (state === 'cũ') oldFlashMs += dur;
    else if (state === 'mới' && firstNewTextMs == null) firstNewTextMs = start;
  }
  return { blankMs: Math.round(blankMs), oldFlashMs: Math.round(oldFlashMs), firstNewTextMs };
}

export function evaluateRedFlags({ oldRow, newRow } = {}) {
  const flags = [];
  // A: compare settledMs vs settledMs so classic and v2 measure the exact same milestone.
  const oldMs = oldRow?.settledMs?.median ?? oldRow?.contentMs?.median ?? oldRow?.fcpMs?.median ?? null;
  const newMs = newRow?.settledMs?.median ?? newRow?.contentMs?.median ?? newRow?.fcpMs?.median ?? null;
  if (oldMs != null && newMs != null && newMs - oldMs >= RED_THRESHOLDS.slowerMs) {
    flags.push(`chậm hơn ${newMs - oldMs}ms`);
  }
  if (Array.isArray(newRow?.duplicates) && newRow.duplicates.length > 0) {
    flags.push(`gọi trùng (${newRow.duplicates.map((d) => `${d.key} ×${d.count}`).join(', ')})`);
  }
  if (
    typeof oldRow?.transferKb === 'number' &&
    typeof newRow?.transferKb === 'number' &&
    newRow.transferKb - oldRow.transferKb >= RED_THRESHOLDS.heavierKb
  ) {
    flags.push(`nặng hơn ${(newRow.transferKb - oldRow.transferKb).toFixed(1)} KB`);
  }
  if (typeof newRow?.cls === 'number' && newRow.cls > RED_THRESHOLDS.maxCls) {
    flags.push(`CLS ${newRow.cls.toFixed(3)} > ${RED_THRESHOLDS.maxCls}`);
  }
  return flags;
}

export function isLoginUrl(finalUrl) {
  try {
    const pathname = new URL(String(finalUrl || ''), 'http://127.0.0.1').pathname;
    return pathname === '/login' || pathname.startsWith('/login/');
  } catch {
    return /^\/login(\/|$|\?)/.test(String(finalUrl || ''));
  }
}

export function assertNotLoginPage({ finalUrl = '', route = '' } = {}) {
  if (isLoginUrl(finalUrl)) {
    return [`Đo nhầm trang đăng nhập: mở "${route || '?'}" nhưng URL cuối là "${finalUrl}".`];
  }
  return [];
}

/** B: fail with HỎNG if the final pathname differs from the opened route pathname. */
export function assertRouteStayedPut({ finalUrl = '', route = '' } = {}) {
  const loginErrors = assertNotLoginPage({ finalUrl, route });
  if (loginErrors.length > 0) return loginErrors;
  try {
    const expectedPath = new URL(String(route || ''), 'http://127.0.0.1').pathname;
    const actualPath = new URL(String(finalUrl || ''), 'http://127.0.0.1').pathname;
    if (expectedPath !== actualPath) {
      return [`HỎNG: mở "${expectedPath}" nhưng URL cuối chuyển sang "${actualPath}" (${finalUrl}).`];
    }
  } catch {
    return [`HỎNG: không phân tích được địa chỉ cuối "${finalUrl}" khi mở "${route}".`];
  }
  return [];
}

/** Done = nothing running, and text and network both quiet for `quietMs`. */
export function isPageSettled({ now, textSince, lastActivityAt, inFlight, quietMs = 1000 }) {
  return inFlight === 0 && now - textSince >= quietMs && now - lastActivityAt >= quietMs;
}

const ERROR_TEXT = /[^\n]*chưa mở cho bạn[^\n]*|[^\n]*không có nhận xét[^\n]*|(?:không|chưa)(?: thể)? (?:tải|mở) được[^.\n]*|không thể tải[^.\n]*|thiếu phiên[^.\n]*|chưa có đủ điểm[^.\n]*|[^\n]*is not (?:iterable|a function|defined)|[^\n]*cannot read propert[^\n]*/i;

/** The message an error page shows, or null. Its timing is not the lesson's timing. */
export function detectUnmeasuredPage(text = '') {
  return String(text).match(ERROR_TEXT)?.[0].trim() || null;
}

/** Backend calls of the measured pages: `/api/*`, `/auth/*`, `/topics` and `/sessions` with or without an id. */
export const API_URL = /^https?:\/\/[^/]+\/(?:(?:api|auth)\/|(?:sessions|topics)(?:[/?]|$))/;

export function shouldInterceptApiOrAuth(url) {
  return API_URL.test(String(url || ''));
}

/** Full `/auth/me` wire payload accepted by `normalizeAuthMe` (`lib/auth-wire-model.mjs`). */
export function buildFixtureAuthMe(v2Enabled = true) {
  return {
    id: 'u-1',
    email: 's@e.com',
    display_name: 'M',
    role: 'user',
    learner_v2_enabled: Boolean(v2Enabled),
    avatar_url: null,
    is_active: true,
    onboarding_completed: true,
    target_band: 6.5,
    exam_date: null,
    self_level: null,
    preferred_topics: [],
    permissions: ['writing', 'practice_single', 'practice_part', 'practice_full'],
    vocab_bank_enabled: false,
    d1_enabled: false,
    d3_enabled: false,
    flashcard_enabled: false,
    vocab_curated_enabled: false,
  };
}

const FIXTURE_SESSION = {
  id: 'sp-sample-861', mode: 'practice', part: 1, topic: 'Daily Routine', status: 'completed', started_at: '2026-12-20T03:00:00Z', overall_band: 6.5,
  retention: { days_until_audio_purge: 60, days_until_content_purge: null, is_audio_purged: false, is_content_purged: false, is_hidden: false },
};

/** Fixture JSON for `/auth/*`, `/sessions/*` and real learner/result API routes (861 fix B + thư 2245 §3). */
export function buildFixtureApiResponse(pathname, v2Enabled = true, search = '') {
  if (pathname === '/auth/me') return buildFixtureAuthMe(v2Enabled);
  if (pathname === '/auth/check-active') {
    return { is_active: true, active: true, activated: true, status: 'active' };
  }
  if (pathname === '/api/student/skill-hub') {
    const params = new URLSearchParams(String(search || '').replace(/^\?/, ''));
    const skill = params.get('skill') || 'speaking';
    const label = skill === 'writing' ? 'Writing' : skill === 'listening' ? 'Listening' : skill === 'reading' ? 'Reading' : 'Speaking';
    return {
      skill,
      credits: { total: 5, skill_total: 5, metering: 'not_metered' },
      resume: [],
      starter: { title: `Luyện ${label}`, meta: 'Mẫu 861', uses_credit: false, href: `/${skill}` },
      suggestions: [],
      catalog: [{ group: 'main', label, count: 2, done: 1, href: `/${skill}` }],
      catalog_href: `/${skill}`,
      history: [{ submitted_at: '2026-12-20T00:00:00Z', title: `Bài ${label} mẫu`, kind: skill, source: 'auto', result: { band: 6.5, correct: 1, total: 2, pending: false }, href: null }],
      history_href: `/${skill}`,
      access: { blocked: false },
      degraded: [],
    };
  }
  if (pathname === '/api/student/tests') {
    return {
      assigned: [{ id: 'ex-1', key: 'ex-1', title: 'Mock Test 1', mode: 'self_paced', state: 'open', opens_at: null, closes_at: null, skills: ['reading', 'listening'], total_minutes: 60, in_progress: false, href: '/tests' }],
      results: [{ id: 'res-1', key: 'res-1', kind: 'reading_full', title: 'Reading Full 1', submitted_at: '2026-12-20T00:00:00Z', state: 'released', band: 6.5, correct: 28, total: 40, pending_skills: null, overall: 6.5, href: null }],
      next_cursor: null,
      credits: { total: 5, metering: 'not_metered' },
      degraded: [],
    };
  }
  if (pathname === '/api/mock-exams/my-sittings') {
    return { sittings: [], items: [], total: 0 };
  }
  if (/^\/api\/quiz\/banks\/[^/]+\/course-resume$/.test(pathname)) {
    return { answered: [], completed: [], stage: 0, session_id: null };
  }
  if (pathname === '/api/student/permissions') return { writing: true };
  if (pathname === '/api/quiz/sessions') {
    return { id: 'qs-sample-861', session_id: 'qs-sample-861' };
  }
  if (pathname === '/api/dashboard/init') {
    return {
      summary: { avg_band_30d: 6.5, total_sessions: 1, last_session_at: '2026-12-20T03:00:00Z', last_topic: 'Daily Routine', current_streak: 1 },
      sessions: [FIXTURE_SESSION],
    };
  }
  if (pathname === '/api/quiz/course/writing') {
    return { questions: [], submitted: false, item_id: null, draft: null };
  }
  if (pathname === '/api/quiz/course/pronunciation') {
    return { exercise: null, latest_attempt: null };
  }
  if (/^\/api\/quiz\/banks\/[^/]+$/.test(pathname)) {
    const mcq = (n, prompt, options, answer) => ({
      id: `q${n}-861`, qid: `q${n}-861`, type: 'mcq', item_key: `g-${n}`, prompt, options, answer, explain: `Sample explanation ${n}.`,
    });
    return {
      bank: { id: 'sample-bank-861', title: 'Sample Quiz Bank', skill_area: 'grammar' },
      questions: [
        mcq(1, 'She ___ to school every day.', ['go', 'goes', 'went', 'gone'], 1),
        mcq(2, 'They live ___ Hanoi.', ['in', 'on', 'at', 'by'], 0),
      ],
      mastery: null,
    };
  }
  if (pathname === '/api/quiz/progress') {
    return {
      totals: { sessions: 3, time_sec: 3900, words_mastered: 12, avg_accuracy: 0.8 },
      banks: [{ bank_id: 'b-861', code: 'SAMPLE-1', title: 'Passive Voice', skill_area: 'grammar', words_count: 10, mastered: 4, in_progress: 2 }],
      recent_sessions: [{ code: 'SAMPLE-1', accuracy: 0.5, words_mastered: 2, duration_sec: 300, ended_at: '2026-12-14T18:30:00Z', ended_by: 'paused' }],
    };
  }
  if (/^\/api\/grammar\/lessons\/items\/[^/]+$/.test(pathname)) {
    return {
      assignment_item_id: 'sample-item-861', lesson_id: 'M30-B04', title: 'Sample Grammar Lesson', focus: 'Dùng mạo từ', instructions: 'Đọc kỹ',
      due_at: null, status: 'in_progress', can_submit: true, answered_count: 0, correct_count: 0,
      question_count: 2, objective_count: 1, writing_count: 1, writing_answered_count: 0,
      attempt_id: 'at-861', article: { category: 'foundations', slug: 'articles', title: 'Articles' },
      questions: [
        { id: 'q1', prompt: 'Choose the article for "hour".', options: ['a', 'an'] },
        { id: 'w1', type: 'writing', prompt: 'Write one sentence with "the".', options: [] },
      ],
    };
  }
  if (/^\/api\/grammar\/diagnostics\/sessions\/[^/]+\/report$/.test(pathname)) {
    return {
      session_id: 'ses-sample-861', assigned: true, calibration_note: '', productive_note: '',
      priorities: [{
        attribute_id: 'M04', title: 'Mạo từ', confidence_label: 'đã xác nhận', observed_pattern: 'Nhầm a/an.', risk: 'Giảm độ chính xác.',
        next_action: 'Ôn lý thuyết.', contrast_example: 'a university', route_id: 'sample-route', lesson_sources: 'B4', exit_condition: 'Đúng 80%.',
        evidence_status: { independent_items: 4, assisted_excluded: 0 },
      }],
      strengths: [], insufficient_evidence: [],
    };
  }
  if (pathname === '/api/writing/prompt-bank') {
    return { enabled: true, prompts: [{ id: 'pr-861-1', title: 'Sample Writing Task 2', task_type: 'task2', prompt_text: 'Discuss both views and give your own opinion.', tags: [], difficulty: null }] };
  }
  if (pathname === '/topics') {
    const part = Number(new URLSearchParams(String(search || '')).get('part')) || 1;
    return [{ id: 't-861-1', title: 'Daily Routine', part, category: 'Everyday' }];
  }
  if (pathname === '/sessions') {
    return { sessions: [FIXTURE_SESSION], total: 1, page: 1, page_size: 20, total_pages: 1 };
  }
  if (/^\/sessions\/[^/]+\/full-test-summary$/.test(pathname)) {
    return {
      result_status: 'ready', results_ready: true, chain_verified: true, full_test_attempt_id: 'ft-sample-861',
      started_at: '2026-12-20T00:00:00Z', overall_band: 6.5, band_fc: 6.5, band_lr: 6.5, band_gra: 6.5, band_p: 6.5,
      parts: [1, 2, 3].map((part) => ({
        part, session_id: `p${part}-sample-861`, topic: `Topic ${part}`, status: 'completed', questions_count: part === 2 ? 1 : 5, band_avg: 6.5,
        key_feedback: { strength: 'Clear ideas', improvement: 'More linking' },
      })),
      top_strengths: ['Clear ideas'], top_improvements: ['More linking'], top_grammar_issues: ['I go → I went'],
      pronunciation: { response_count: 11, overall: 80, accuracy: 82, fluency: 78, completeness: 90, prosody: 76 },
    };
  }
  if (/^\/sessions\/[^/]+$/.test(pathname)) {
    return {
      ...FIXTURE_SESSION,
      session_id: FIXTURE_SESSION.id, response_receipts: [], question_lookup_failed: false, response_lookup_failed: false, results_sealed: false, class_task: null,
      band_fc: 6.5, band_lr: 6.5, band_gra: 6.5, band_p: 6.5,
      questions: [{ id: 'q-861', question_text: 'Do you like reading?' }],
      responses: [{
        id: 'r-861', question_id: 'q-861', grading_status: 'completed', audio_available: false, audio_lookup_failed: false, transcript: 'Yes, I enjoy reading every evening.',
        feedback: { band_fc: 6.5, band_lr: 6.5, band_gra: 6.5, band_p: 6.5, grammar_issues: [], strengths: ['Clear ideas'], improvements: ['More linking'] },
      }],
    };
  }
  if (/^\/api\/mock-exams\/sittings\/[^/]+\/result$/.test(pathname)) {
    return {
      final_bands: { listening: 6, reading: 7, writing: 6, speaking: 6.5, overall: 6.5 },
      overall_min_skills: 4, banded_skill_count: 4, sitting_skills: ['listening', 'reading', 'writing', 'speaking'],
      per_skill_notes: { speaking: { bands: { fluency: 6 }, intro: 'Nói rõ ý, giữ nhịp đều.', sections: [] } },
    };
  }
  if (pathname === '/api/writing/my-essays') {
    return { student: { id: 'st-861', code: 'S861' }, self_practice_prompts_known: true, essays: [{
      id: 'essay-sample-861', task_type: 'task2', prompt_preview: 'Đề mẫu 861', status: 'delivered', created_at: '2026-12-21T05:00:00Z',
      overall_band_score: 6, has_new_feedback: false, is_flagged: false, is_self_practice: false,
    }] };
  }
  if (/^\/api\/writing\/my-essays\/[^/]+$/.test(pathname) || /\/api\/writing\/essays\/[^/]+/.test(pathname)) {
    return {
      id: 'essay-sample-861',
      status: 'delivered',
      overall_band: 6.5,
      prompt: { title: 'Sample Essay', body: 'Sample prompt body.' },
      essay_text: 'Sample essay text for measurement.',
      feedback: { summary: 'Sample feedback' },
    };
  }
  if (/\/api\/speaking\/full-tests\/[^/]+/.test(pathname)) {
    return { id: 'ft-sample-861', status: 'completed', overall_band: 6.5, parts: [], created_at: '2026-12-20T00:00:00Z' };
  }
  if (/\/api\/results\/[^/]+/.test(pathname) || /\/api\/speaking\/sessions\/[^/]+/.test(pathname)) {
    return { id: 'sp-sample-861', status: 'completed', overall_band: 6.5, feedback: null, items: [] };
  }
  return { items: [], rows: [], total: 0 };
}

export function buildSupabaseSessionInitScript({
  apiBase = 'http://127.0.0.1:3112',
  signedIn = true,
  user = { id: 'u-1', email: 's@e.com' },
} = {}) {
  const sessionExpr = signedIn
    ? JSON.stringify({ access_token: 'fixture-861-token', user })
    : 'null';
  const cfg = JSON.stringify({ apiBase, environment: 'production', examRoomSurfaces: [] });
  return [
    `Object.defineProperty(window,'__AVER_RUNTIME_CONFIG__',{writable:false,configurable:true,value:Object.freeze(${cfg})});`,
    `window.__AVER_SUPABASE_CLIENT__={auth:{`,
    `getSession:async()=>({data:{session:${sessionExpr}},error:null}),`,
    `onAuthStateChange:()=>({data:{subscription:{unsubscribe(){}}}}),`,
    `signOut:async()=>({error:null})`,
    `}};`,
  ].join('');
}

/**
 * Init script recording:
 * - `window.__cls`: buffered `layout-shift` sum excluding `hadRecentInput`
 * - `window.__m`: state transitions `['trống'|'cũ'|'mới', ms]` via rAF. Starts blank at 0:
 *   nothing is painted before the first frame, however late that frame comes
 * - `window.__t`: `[lastTextKey, settledMs]`
 */
export function buildPageLoadObserverInitScript() {
  return [
    `window.__m=[['trống',0]];window.__cls=0;window.__t=['',0];`,
    `try{new PerformanceObserver(l=>{for(const e of l.getEntries()){if(!e.hadRecentInput)window.__cls+=e.value||0;}}).observe({type:'layout-shift',buffered:true});}catch{}`,
    `const __avObs=()=>{const x=(document.body?.innerText||'').trim(),v=!!document.querySelector('.av2-root'),k=x.length<5?'trống':v?'mới':'cũ';const l=window.__m.at(-1),n=Math.round(performance.now());if(!l||l[0]!==k)window.__m.push([k,n]);const y=x+(document.querySelector('[aria-busy="true"]')?'#':'');if(y!==window.__t[0])window.__t=[y,n];requestAnimationFrame(__avObs)};requestAnimationFrame(__avObs);`,
  ].join('');
}

export function formatPageLoadMarkdownTable(rows = []) {
  const sorted = [...rows].sort((a, b) => (b.deltaMs ?? -999999) - (a.deltaMs ?? -999999));
  const lines = [
    '| Trang | Khổ | Lần | Trống (ms) | Chớp cũ (ms) | Cũ / Mới yên (trung vị min..max) | Số lệnh (Mới) | Gọi trùng | Chuỗi nối đuôi | JS+CSS (KB) | Prefetch | CLS (max) | Cờ đỏ | Tệp:dòng |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const r of sorted) {
    const oldVal = r.oldSettled ?? r.oldFcp;
    const newVal = r.newSettled ?? r.newFcp;
    const oldFmt = oldVal ? `${oldVal.median} (${oldVal.min}..${oldVal.max})` : '—';
    const newFmt = newVal ? `${newVal.median} (${newVal.min}..${newVal.max})` : '—';
    const waterfallCell = (r.lan ?? 1) === 1 ? (r.waterfall || '—') : 'không đo';
    lines.push(
      `| ${r.route} | ${r.viewport} | ${r.lan ?? 1} | ${r.blankMs ?? '—'} | ${r.oldFlashMs ?? '—'} | ${oldFmt} / ${newFmt} | ${r.apiCount ?? '—'} | ${r.duplicates || '0'} | ${waterfallCell} | ${r.transferKb ?? '—'} | ${r.prefetchCount ?? 0} | ${r.cls ?? '—'} | ${r.unmeasured ? 'CHƯA ĐO' : r.redFlags?.length ? `ĐỎ: ${r.redFlags.join('; ')}` : 'OK'} | ${r.suspect || '—'} |`
    );
  }
  // Playwright turns the HTTP cache off on a page with page.route().
  lines.push('', 'Lần 2 mở lại trong cùng phiên trình duyệt nhưng KHÔNG dùng bộ đệm HTTP: JS và CSS tải lại từ đầu, nên không phải số của lượt mở lại bình thường.');
  return lines.join('\n');
}
