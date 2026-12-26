// Kiểm LUỒNG của `/speaking` mà KHÔNG cần backend, KHÔNG cần secret.
//
// VÌ SAO TỒN TẠI: `tests/staging-e2e/speaking-start-flow.spec.js` là bản chạy ở
// CI, nhưng nó cần `E2E_PASSWORD` và cần nhánh `staging` đã có mã — tức KHÔNG
// chạy được lúc viết. Một test chưa từng chạy thường là một test hỏng. Script
// này chạy CÙNG luồng đó trên bản dựng cục bộ, chặn mọi lời gọi mạng và trả sẵn
// dữ liệu, nên nó trả lời được đúng câu hỏi mà cổng parity không trả lời được:
// **bấm nút thì có gửi đúng thứ đi không**.
//
// KHÔNG thay thế bản staging: ở đây backend là giả, nên nó không chứng minh
// phiên được TẠO THẬT. Nó chỉ chứng minh phía trình duyệt gửi đúng.
//
//   node tooling/verify-speaking-flow.mjs [base]      (mặc định http://localhost:3011)
import { chromium } from 'playwright';
import { existsSync } from 'node:fs';
import { resolveCorePlayerAdmission } from '../lib/core-player-affinity.mjs';
import { storageKey } from './supabase-session.mjs';
import { isLearnerTabPersistenceSupported } from '../lib/learner-tab-draft-support.mjs';

const BASE = process.argv[2] || 'http://localhost:3011';
const SB = process.env.SUPABASE_URL || 'https://huwsmtubwulikhlmcirx.supabase.co';
const ROUTE = '/speaking';

const fakeSession = JSON.stringify({
  access_token: 'verify-flow-not-a-real-token',
  refresh_token: 'x',
  token_type: 'bearer',
  expires_in: 3600,
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  // Match the real Supabase UUID contract; the durable start controller
  // deliberately rejects placeholder/non-versioned account ids.
  user: { id: '00000000-0000-4000-8000-000000000001', email: 'flow@local' },
});

/** Dữ liệu trả sẵn cho từng endpoint — đủ để trang dựng xong, không hơn. */
const CANNED = [
  [/\/auth\/me$/, {
    id: '00000000-0000-4000-8000-000000000001',
    email: 'flow@local',
    display_name: 'Học Viên',
    avatar_url: null,
    role: 'user',
    is_active: true,
    permissions: ['all'],
    onboarding_completed: true,
    target_band: 7,
    exam_date: null,
    self_level: 'intermediate',
    preferred_topics: [],
    vocab_bank_enabled: true,
    d1_enabled: true,
    d3_enabled: true,
    flashcard_enabled: true,
    vocab_curated_enabled: true,
  }],
  [/\/topics\?part=/, [{ title: 'Chủ đề mẫu', category: 'Daily life' }]],
  [/\/api\/dashboard\/init$/, { summary: { total_sessions: 0 }, sessions: [] }],
  [/\/sessions\?/, { sessions: [], total: 0, total_pages: 0, page: 1, page_size: 20 }],
  [/\/api\/grammar\/dashboard-data$/, {}],
  [/\/api\/mock-exams\/my-sittings$/, { sittings: [] }],
  [/\/api\/flashcards\/due\/count$/, { count: 0 }],
];

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
};

async function launchChromium() {
  if (process.argv.includes('--native-chrome')) return chromium.launch({ channel: 'chrome', headless: false });
  try {
    return await chromium.launch();
  } catch (error) {
    const localChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    if (process.platform === 'darwin' && existsSync(localChrome)) {
      return chromium.launch({ executablePath: localChrome });
    }
    throw error;
  }
}

const browser = await launchChromium();
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addInitScript(([k, v]) => {
  try { localStorage.setItem(k, v); } catch (_) {}
}, [storageKey(SB), fakeSession]);

const page = await ctx.newPage();
let sessionPost = null;
let sessionPostCount = 0;
let topicGets = 0;
let apiScriptReleased = false;
let releaseApiScript;
const apiScriptGate = new Promise((resolve) => {
  releaseApiScript = () => {
    apiScriptReleased = true;
    resolve();
  };
});

// Chặn MỌI request ra ngoài origin cục bộ: backend là giả, và ta muốn thấy
// chính xác cái gì được gửi đi.
await page.route('**/*', async (route) => {
  const req = route.request();
  const url = req.url();
  if (url.startsWith(BASE) && new URL(url).pathname === '/js/api.js' && !apiScriptReleased) {
    await apiScriptGate;
  }
  if (url.startsWith(BASE) || url.startsWith('data:')) return route.continue();

  if (req.method() === 'POST' && /\/sessions$/.test(url)) {
    sessionPostCount += 1;
    sessionPost = JSON.parse(req.postData() || '{}');
    return route.fulfill({
      status: 200, contentType: 'application/json',
      // The durable start contract requires the server acknowledgement to
      // carry the exact client-minted id. A fixed fixture id now correctly
      // fails closed as an unverified write.
      body: JSON.stringify({ id: sessionPost.client_session_id }),
    });
  }
  if (req.method() === 'GET' && /\/topics\?part=/.test(url)) topicGets += 1;
  for (const [re, body] of CANNED) {
    if (re.test(url)) {
      // `/auth/me` cố ý CHẬM: nó là thứ mà bản đầu `await` trước khi gắn
      // listener. Không làm chậm thì kiểm này không thể phát hiện lỗi đó.
      if (/\/auth\/me$/.test(url)) await new Promise((r) => setTimeout(r, 2500));
      return route.fulfill({
        status: 200, contentType: 'application/json', body: JSON.stringify(body),
      });
    }
  }
  // CDN (lucide, supabase-js, chart.js) đi thật — chúng là hành vi trang thật.
  if (/unpkg\.com|jsdelivr\.net|fonts\.(googleapis|gstatic)\.com/.test(url)) {
    return route.continue();
  }
  return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
});

const errs = [];
page.on('pageerror', (e) => errs.push(String(e)));
page.on('console', (message) => {
  if (message.type() === 'error') errs.push(message.text());
});

// LÀM CHẬM lời gọi API để mô phỏng mạng thật. Bản đầu trả ngay lập tức và
// chờ 2.5s trước khi bấm — nên nó BỎ LỌT lỗi "listener gắn sau khi /auth/me
// trả về" mà bộ e2e staging bắt được. Bấm sớm + API chậm là kịch bản người
// dùng thật, và là kịch bản duy nhất lộ ra cửa sổ chết đó.
await page.goto(BASE + ROUTE, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(400);   // đủ để React hydrate, KHÔNG đủ để /auth/me xong

check('trang ở nguyên route (không bị đẩy về login)',
  page.url().includes(ROUTE), page.url());

// ── 1. Mở panel Luyện tập bằng thẻ mode ─────────────────────────────────────
await page.locator('.mode-card[data-mode="practice"]').first().click();
await page.waitForTimeout(300);
check('thẻ mode mở đúng panel Luyện tập',
  await page.locator('#tab-practice').evaluate((el) => el.classList.contains('active')));

// ── 1b. Validation phải có ngay, không chờ API/auth ────────────────────────
await page.locator('#prac-topic-start').click();
await page.waitForTimeout(100);
check('bấm sớm khi chưa có chủ đề ⇒ hiện đúng thông báo lỗi',
  (await page.locator('#prac-topic-error').textContent())?.trim()
    === 'Vui lòng chọn hoặc nhập chủ đề.');
check('bấm sớm khi chưa có chủ đề ⇒ KHÔNG gửi POST /sessions', sessionPost === null);

// ── 1c. Chọn Part + hai cú bấm hợp lệ trước API chỉ tạo MỘT session ───────
await page.locator('#prac-tp-part-2').click();
check('chọn Part 2 trước API vẫn cập nhật state ngay',
  await page.locator('#prac-tp-part-2').evaluate((el) => el.classList.contains('selected')));
const earlyTopic = 'Chủ đề bấm sớm';
await page.locator('#prac-topic-custom').fill(earlyTopic);
await page.evaluate(() => {
  const btn = document.querySelector('#prac-topic-start');
  btn.click();
  btn.click();
});
await page.waitForTimeout(100);
check('nút start bị khoá trong lúc chờ API',
  await page.locator('#prac-topic-start').isDisabled());
releaseApiScript();
await page.waitForTimeout(1500);
check('bấm đôi trước API chỉ gửi một POST /sessions', sessionPostCount === 1,
  `${sessionPostCount} POST /sessions${errs.length ? `; ${errs.join(' | ')}` : ''}`);
check('request bấm sớm giữ đúng topic và Part đã chọn',
  !!sessionPost && sessionPost.mode === 'practice'
    && sessionPost.part === 2 && sessionPost.topic === earlyTopic,
  JSON.stringify(sessionPost));
const earlySessionId = sessionPost?.client_session_id;
const expectedPracticeUrl = earlySessionId
  ? new URL(resolveCorePlayerAdmission('speaking', { session_id: earlySessionId }), BASE).href
  : null;
check('bấm sớm hợp lệ vẫn điều hướng sau khi API sẵn sàng',
  expectedPracticeUrl !== null && page.url() === expectedPracticeUrl,
  `${page.url()}${sessionPost ? '' : `; ${await page.locator('#prac-topic-error').textContent()}`}`);

// Trở lại dashboard với API đã sẵn sàng để kiểm đường thao tác thông thường.
sessionPost = null;
sessionPostCount = 0;
await page.goto(BASE + ROUTE, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(400);
await page.locator('.mode-card[data-mode="practice"]').first().click();
await page.waitForTimeout(300);
check('API sẵn sàng: thẻ mode vẫn mở panel Luyện tập',
  await page.locator('#tab-practice').evaluate((el) => el.classList.contains('active')));

// ── 2. Chọn Part 2 ──────────────────────────────────────────────────────────
await page.locator('#prac-tp-part-2').click();
await page.waitForTimeout(600);
check('nút Part 2 được đánh dấu đã chọn',
  await page.locator('#prac-tp-part-2').evaluate((el) => el.classList.contains('selected')));
check('danh sách chủ đề nạp xong (select được bật)',
  await page.locator('#prac-topic-select').isEnabled());

// ── 2b. Mở lại panel SAU KHI API đã sẵn sàng ──────────────────────────────
// Listener phải gắn ngay để không làm rơi cú bấm đầu, nhưng không được giữ
// vĩnh viễn giá trị API `null` tại thời điểm bind. Inline review của PR #1345
// bắt đúng hồi quy đó: mở lại mode sau khi runtime sẵn sàng sẽ không nạp data.
await page.waitForTimeout(2600); // `/auth/me` giả đã hoàn tất; runtime chắc chắn ready
await page.locator('#tab-practice [data-action="back-to-dashboard"]').click();
check('quay lại dashboard sau cú bấm sớm',
  await page.locator('#tab-dashboard').evaluate((el) => el.classList.contains('active')));
const topicGetsBeforeReopen = topicGets;
await page.locator('.mode-card[data-mode="practice"]').first().click();
await page.waitForTimeout(300);
check('mở lại Luyện tập sau API thì nạp mới danh sách chủ đề',
  topicGets > topicGetsBeforeReopen,
  `${topicGetsBeforeReopen} → ${topicGets} GET /topics`);
check('select vẫn khả dụng sau khi mở lại mode',
  await page.locator('#prac-topic-select').isEnabled());

// ── 4. Nhập chủ đề rồi bấm ⇒ gửi ĐÚNG và điều hướng ─────────────────────────
const topic = 'Chủ đề kiểm luồng';
await page.locator('#prac-topic-custom').fill(topic);
await page.locator('#prac-topic-start').click();
await page.waitForTimeout(1500);

check('POST /sessions được gửi', sessionPost !== null);
check('thân request mang đúng state của trang',
  !!sessionPost && sessionPost.mode === 'practice'
    && sessionPost.part === 2 && sessionPost.topic === topic,
  JSON.stringify(sessionPost));
const secondSessionId = sessionPost?.client_session_id;
const expectedSecondPracticeUrl = secondSessionId
  ? new URL(resolveCorePlayerAdmission('speaking', { session_id: secondSessionId }), BASE).href
  : null;
check('điều hướng sang trang luyện tập kèm session_id',
  expectedSecondPracticeUrl !== null && page.url() === expectedSecondPracticeUrl,
  `${page.url()}${sessionPost ? '' : `; ${await page.locator('#prac-topic-error').textContent()}`}`);

// ── 5. Modal chủ đề ─────────────────────────────────────────────────────────
await page.goto(BASE + ROUTE, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(400);
await page.locator('#history-empty-start').click();
await page.waitForTimeout(800);
check('modal mở được', await page.locator('#topic-modal').evaluate((el) => el.classList.contains('open')));
check('phụ đề modal nêu đúng Part',
  (await page.locator('#modal-subtitle').textContent())?.includes('Part 1'));
await page.locator('#modal-close').click();
await page.waitForTimeout(300);
check('đóng modal được và trả lại cuộn trang',
  !(await page.locator('#topic-modal').evaluate((el) => el.classList.contains('open')))
    && (await page.evaluate(() => document.body.style.overflow)) === '');

// Preparation-only lifecycle: the admitted native Chrome run must preserve
// values; the normal unqualified CI browser must truthfully report unsaved.
await page.goto(BASE + ROUTE, {waitUntil:'domcontentloaded'});
await page.waitForTimeout(2800); // existing fixture /auth/me delay is2500ms
const backToDashboard = page.locator('.main-tab-panel.active [data-action="back-to-dashboard"]');
if (await backToDashboard.isVisible()) await backToDashboard.click();
await page.locator('.mode-card[data-mode="practice"]').first().click();
await page.locator('#prac-part-2').click();
const cue = '  Describe a place you enjoy visiting.\nYou should say:\nwhere it is\nwhat you do there  ';
await page.locator('#prac-custom-q').fill(cue);
await page.locator('#prac-topic-custom').fill('older topic');
await page.locator('#prac-topic-custom').fill('');
const beforePreparationRestore = sessionPostCount;
const qualified = isLearnerTabPersistenceSupported({navigator:{userAgent:await page.evaluate(()=>navigator.userAgent)}});
if (qualified) {
  await page.reload({waitUntil:'domcontentloaded'});
  await page.locator('#speaking-draft-notice').filter({hasText:'Đã khôi phục nháp trong tab này.'}).waitFor({state:'visible'});
  check('Speaking reload preserves raw cue, empty topic, Part2 and preparation panel without Start',
    await page.locator('#prac-custom-q').inputValue()===cue
      && await page.locator('#prac-topic-custom').inputValue()===''
      && await page.locator('#prac-part-2').evaluate(el=>el.classList.contains('selected'))
      && await page.locator('#tab-practice').evaluate(el=>el.classList.contains('active'))
      && sessionPostCount===beforePreparationRestore);
  await page.locator('#tab-practice [data-action="back-to-dashboard"]').click();
  await page.goto(BASE + '/grammar', {waitUntil:'domcontentloaded'});
  await page.goBack({waitUntil:'domcontentloaded'});
  await page.waitForTimeout(2800);
  await page.locator('.mode-card[data-mode="practice"]').first().click();
  check('Speaking immediate document Back preserves the unchecked cue with zero session writes',
    await page.locator('#prac-custom-q').inputValue()===cue && sessionPostCount===beforePreparationRestore);
} else {
  check('Unqualified Speaking browser announces unsaved while keeping the current cue editable',
    (await page.locator('#speaking-draft-notice').innerText()).includes('chưa lưu được nháp')
      && await page.locator('#prac-custom-q').inputValue()===cue
      && await page.locator('#prac-custom-q').isEnabled()
      && sessionPostCount===beforePreparationRestore);
}
const discard = page.locator('#speaking-draft-discard');
await discard.focus(); await discard.press('Enter');
check('Speaking keyboard discard clears only current preparation without Start',
  await page.locator('#prac-custom-q').inputValue()==='' && sessionPostCount===beforePreparationRestore);
for (const theme of ['light','dark']) {
  await page.evaluate(value=>document.documentElement.setAttribute('data-theme',value),theme);
  for (const width of [360,390,768,1440]) {
    await page.setViewportSize({width,height:900});
    check(`Speaking draft controls ${theme}/${width}: fits and target is at least44px`,
      await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)
        && await discard.evaluate(el=>el.getBoundingClientRect().height>=44));
  }
}

// Discard must be reachable inside the dialog, whose backdrop blocks the page
// controls. Check native Tab/Enter rather than invoking its handler through DOM.
await page.locator('#prac-custom-q').fill(cue);
await page.locator('#tab-practice [data-action="back-to-dashboard"]').click();
await page.locator('#history-empty-start').click();
await page.locator('#tab-custom').click();
await page.locator('#topic-custom-input').fill('  modal topic  ');
await page.locator('#tab-myq').click();
await page.locator('#myq-input').fill('  Modal question?\nNext question?  ');
const modalDiscard = page.locator('[role="dialog"] #speaking-modal-draft-discard');
check('Modal exposes draft status and discard inside its focus boundary',
  await modalDiscard.isVisible()
    && await page.locator('#speaking-modal-draft-notice').isVisible()
    && !(await page.locator('#speaking-draft-controls').isVisible())
    && await discard.isDisabled()
    && (await page.locator('#speaking-modal-draft-notice').innerText()).includes(qualified ? 'đã được lưu' : 'chưa lưu được nháp'));
await page.locator('#modal-close').focus();
await page.keyboard.press('Shift+Tab'); // existing dialog trap wraps to Confirm
await page.keyboard.press('Shift+Tab'); // previous visible button is modal discard
check('Modal discard is reachable using the keyboard',
  await page.evaluate(()=>document.activeElement?.id==='speaking-modal-draft-discard'));
await page.keyboard.press('Enter');
check('Modal keyboard discard clears its fields and preserves Practice without Start',
  await page.locator('#myq-input').inputValue()===''
    && await page.locator('#topic-custom-input').inputValue()===''
    && await page.locator('#prac-custom-q').inputValue()===cue
    && sessionPostCount===beforePreparationRestore);
for (const theme of ['light','dark']) {
  await page.evaluate(value=>document.documentElement.setAttribute('data-theme',value),theme);
  for (const width of [360,390,768,1440]) {
    await page.setViewportSize({width,height:900});
    check(`Speaking modal draft controls ${theme}/${width}: fits and target is at least44px`,
      await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)
        && await modalDiscard.evaluate(el=>el.getBoundingClientRect().height>=44
          && el.getBoundingClientRect().width>=44
          && el.getBoundingClientRect().right<=innerWidth));
  }
}
for (const theme of ['light','dark']) {
  await page.evaluate(value=>document.documentElement.setAttribute('data-theme',value),theme);
  for (const [width,height] of [[360,320],[390,400],[768,300],[1440,360]]) {
    await page.setViewportSize({width,height});
    await page.locator('#tab-myq').click();
    await page.locator('#myq-input').fill('  Short viewport question?\nNext question?  ');
    const withinViewport = locator=>locator.evaluate(el=>{const r=el.getBoundingClientRect();return r.top>=-1&&r.bottom<=innerHeight+1;});
    const boxFits = await page.locator('[role="dialog"]').evaluate(el=>{
      const r=el.getBoundingClientRect();return r.top>=-1&&r.bottom<=innerHeight+1&&getComputedStyle(el).overflowY==='auto';
    });
    await page.locator('#modal-close').focus();const closeReachable=await withinViewport(page.locator('#modal-close'));
    await page.keyboard.press('Shift+Tab');const confirmReachable=await withinViewport(page.locator('#btn-confirm'));
    await page.keyboard.press('Shift+Tab');const discardReachable=await withinViewport(modalDiscard)
      && await page.evaluate(()=>document.activeElement?.id==='speaking-modal-draft-discard');
    await page.keyboard.press('Enter');
    check(`Speaking short dialog ${theme}/${width}x${height}: scrolls, all controls reachable and keyboard discard scoped`,
      boxFits&&closeReachable&&confirmReachable&&discardReachable
        && await page.locator('#myq-input').inputValue()===''
        && await page.locator('#prac-custom-q').inputValue()===cue&&sessionPostCount===beforePreparationRestore);
  }
}
await page.keyboard.press('Escape');
check('Closing the modal restores page controls and disables discard on dashboard',
  await page.locator('#speaking-draft-controls').isVisible() && await discard.isDisabled());

check('không có lỗi JS chưa bắt', errs.length === 0, errs[0] || '');

await browser.close();

// ── EXAMSPEAK-0072 T002: trang luyện /practice/session, hai nhánh, micro giả ──
// Thiết bị giả của Chromium cho `getUserMedia` + `MediaRecorder` chạy THẬT (âm
// bíp), không stub mã sản phẩm. Nhánh cờ tắt phải y như trước (header cũ,
// window.confirm khi rời bài); nhánh cờ bật (runtime config staging +
// examRoomSurfaces ['speaking']) phải có thanh tập trung, trạng thái micro và
// ghi âm bằng chữ, lý do quá ngắn trong trang, hộp ghi lại và hộp rời bài, và
// KHÔNG một hộp thoại trình duyệt nào (FR-012). Backend vẫn giả: không gọi STT
// hay chấm AI thật, không tốn tiền.
//   SPEAKING_FLOW_SHOTS=<thư mục> chụp thân trang trong phòng: 390px và 1280px,
//   sáng và tối (điều kiện merge của #2599).
const PRACTICE_SESSION = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PRACTICE_QUESTION = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SHOTS = process.env.SPEAKING_FLOW_SHOTS || '';
// Override only Speaking in both runs. Keep the build's API base for CSP
// and preserve any other enabled exam rooms.
function roomConfigSuffix(room) {
  return `\n(() => {
    const config = window.__AVER_RUNTIME_CONFIG__;
    const surfaces = (config.examRoomSurfaces || []).filter((surface) => surface !== 'speaking');
    if (${room}) surfaces.push('speaking');
    window.__AVER_RUNTIME_CONFIG__ = Object.freeze({ ...config, examRoomSurfaces: surfaces });
  })();\n`;
}

async function launchFakeMic() {
  const args = ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'];
  try {
    return await chromium.launch({ args });
  } catch (error) {
    const localChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    if (process.platform === 'darwin' && existsSync(localChrome)) return chromium.launch({ executablePath: localChrome, args });
    throw error;
  }
}

async function practicePage(micBrowser, { room, width = 1280, height = 900, theme = 'light', part = 1 }) {
  const context = await micBrowser.newContext({ viewport: { width, height } });
  await context.addInitScript(([k, v, t]) => {
    try { localStorage.setItem(k, v); localStorage.setItem('av-theme', t); } catch (_) {}
  }, [storageKey(SB), fakeSession, theme]);
  const p = await context.newPage();
  const state = { writes: [], dialogs: [], errors: [], responseCount: 0, audioBytes: 0 };
  await p.route('**/*', async (route) => {
    const req = route.request();
    const url = req.url();
    if (url.startsWith(BASE) && new URL(url).pathname === '/js/runtime-config.js') {
      const original = await route.fetch();
      return route.fulfill({
        response: original,
        contentType: 'application/javascript',
        body: (await original.text()) + roomConfigSuffix(room),
      });
    }
    if (url.startsWith(BASE) || url.startsWith('data:') || url.startsWith('blob:')) return route.continue();
    const json = (body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (req.method() !== 'GET' && !/analytics/.test(url)) state.writes.push(`${req.method()} ${new URL(url).pathname}`);
    if (/\/auth\/me$/.test(url)) return json(CANNED[0][1]);
    if (/\/sessions\/[^/]+\/questions$/.test(url)) {
      return json([{ id: PRACTICE_QUESTION, question_text: 'Describe a place you like.', order_num: 1 }]);
    }
    if (/\/renderer-affinity$/.test(url)) return json({ session_id: PRACTICE_SESSION, renderer_affinity: 'next' });
    if (/\/sessions\/[^/]+\/responses$/.test(url) && req.method() === 'POST') {
      state.responseCount += 1;
      state.audioBytes = (req.postDataBuffer() || Buffer.alloc(0)).length;
      return json({
        response_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', question_id: PRACTICE_QUESTION,
        transcript: 'This is a test answer.', overall_band: 6.5, fluency_score: 6.5, lexical_score: 6.5,
        grammar_score: 6.5, pronunciation_score: 6.5, feedback: {}, grammar_issues: [], recommendations: [],
      });
    }
    if (/\/sessions\/[^/?]+$/.test(url) && req.method() === 'GET') {
      return json({
        id: PRACTICE_SESSION, part, mode: 'practice', status: 'in_progress',
        questions: [{ id: PRACTICE_QUESTION, question_text: 'Describe a place you like.', order_num: 1 }], responses: [],
        // The submission controller reads the session before it uploads and
        // fails closed unless the server says a retry is safe.
        submission_retry_safe: true,
      });
    }
    if (/unpkg\.com|jsdelivr\.net|fonts\.(googleapis|gstatic)\.com/.test(url)) return route.continue();
    return json({});
  });
  p.on('dialog', (d) => { state.dialogs.push(`${d.type()}: ${d.message()}`); void d.dismiss(); });
  p.on('pageerror', (e) => state.errors.push(String(e)));
  await p.goto(`${BASE}/practice/session?session_id=${PRACTICE_SESSION}`, { waitUntil: 'domcontentloaded' });
  await p.locator(part === 2 ? '#state-p2a.active' : '#state-prep.active').waitFor({ timeout: 20000 });
  // The room is a lazy chunk; until it lands the body shows without a header.
  if (room) await p.locator('[data-exam-room-speaking]').waitFor({ timeout: 10000 });
  return { p, context, state };
}

const visible = async (p, selector) => p.locator(selector).first().isVisible().catch(() => false);

// The first take starts from #prep-start-btn; after "Ghi lại" the recorder's own
// "Bắt đầu ghi âm" is the visible one.
async function recordFor(p, ms) {
  await p.locator('button:visible', { hasText: 'Bắt đầu ghi âm' }).first().click();
  await p.locator('#rec-recording').waitFor({ state: 'visible', timeout: 15000 });
  await p.waitForTimeout(ms);
  await p.getByRole('button', { name: 'Dừng ghi âm' }).click();
  await p.locator('#rec-recorded').waitFor({ state: 'visible', timeout: 10000 });
}

const micBrowser = await launchFakeMic();
for (const room of [false, true]) {
  const tag = room ? 'phòng (cờ bật)' : 'cờ tắt';
  const { p, context, state } = await practicePage(micBrowser, { room });
  check(`${tag}: ${room ? 'thanh tập trung thay header cũ' : 'header cũ, không có phòng'}`,
    room
      ? await p.locator('[data-exam-room-speaking]').count() === 1 && await p.locator('header.practice-header').count() === 0
      : await p.locator('header.practice-header').count() === 1 && await p.locator('[data-exam-room-speaking], [data-room-slot]').count() === 0);
  // UIBASE-0056 FR-009: no site navigation above the focus bar; FocusShell's
  // skip link stays above the fold until focused (CR #2626).
  const chromeShown = await p.evaluate(() => [...document.querySelectorAll('aver-chrome')]
    .some((el) => getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0));
  check(`${tag}: ${room ? 'ẩn thanh điều hướng site' : 'giữ thanh điều hướng site'}`, room ? !chromeShown : chromeShown);
  if (room) {
    const skipBottom = await p.evaluate(() => {
      const a = [...document.querySelectorAll('a')].find((x) => /Bỏ qua tới nội dung/.test(x.textContent || ''));
      return a ? a.getBoundingClientRect().bottom : null;
    });
    check(`${tag}: link "Bỏ qua tới nội dung" nằm ngoài vùng nhìn khi chưa focus`, skipBottom !== null && skipBottom <= 0, String(skipBottom));
  }

  // Ghi 3 giây: quá ngắn cho Part 1 (15 giây).
  await p.locator('#prep-start-btn').click();
  await p.locator('#rec-recording').waitFor({ state: 'visible', timeout: 15000 });
  if (room) {
    await p.waitForTimeout(700);
    check(`${tag}: trạng thái ghi âm bằng chữ "Đang ghi"`,
      (await p.locator('[data-rec-phase]').first().getAttribute('data-rec-phase')) === 'recording');
  }
  await p.waitForTimeout(2600);
  await p.getByRole('button', { name: 'Dừng ghi âm' }).click();
  await p.locator('#rec-recorded').waitFor({ state: 'visible', timeout: 10000 });
  if (room) {
    const reason = (await p.locator('[data-room-too-short]').first().textContent().catch(() => '')) || '';
    check(`${tag}: bản quá ngắn nói lý do bằng số giây trong trang`, /^Bản ghi \d giây, Part 1 cần ít nhất 15 giây\./.test(reason), reason);
  } else {
    check(`${tag}: không có ô lý do của phòng`, await p.locator('[data-room-too-short]').count() === 0);
  }
  check(`${tag}: nút Nộp khoá khi bản ghi quá ngắn`, await p.locator('#rec-submit-btn').isDisabled());

  if (room && SHOTS) {
    await p.screenshot({ path: `${SHOTS}/speaking-room-too-short-1280-light.png` });
  }

  // "Ghi lại" (FR-006).
  await p.getByRole('button', { name: 'Ghi lại' }).click();
  if (room) {
    const box = p.getByRole('alertdialog');
    await box.waitFor({ timeout: 5000 });
    check(`${tag}: "Ghi lại" hỏi "Xoá bản ghi này và ghi lại?"`, (await box.textContent() || '').includes('Xoá bản ghi này và ghi lại?'));
    await box.getByRole('button', { name: 'Giữ bản ghi' }).click();
    check(`${tag}: "Giữ bản ghi" giữ nguyên bản ghi`, await visible(p, '#rec-recorded'));
    await p.getByRole('button', { name: 'Ghi lại' }).click();
    await p.getByRole('alertdialog').getByRole('button', { name: 'Xoá và ghi lại' }).click();
  }
  await p.waitForTimeout(300);
  check(`${tag}: ghi lại xong thì về "Sẵn sàng"`, await visible(p, '#rec-idle') && !(await visible(p, '#rec-recorded')));

  // Rời bài khi còn bản ghi chưa gửi (FR-007).
  await recordFor(p, 1500);
  const pathBefore = new URL(p.url()).pathname;
  if (room) {
    await p.getByRole('button', { name: /Thoát/ }).click();
    const box = p.getByRole('alertdialog');
    await box.waitFor({ timeout: 5000 });
    check(`${tag}: "‹ Thoát" mở hộp "Bạn có bản ghi chưa gửi"`, (await box.textContent() || '').includes('Bạn có bản ghi chưa gửi'));
    await box.getByRole('button', { name: 'Ở lại' }).click();
  } else {
    await p.locator('header.practice-header a.practice-back-link').click();
    await p.waitForTimeout(500);
    check(`${tag}: rời bài vẫn hỏi bằng window.confirm như trước`, state.dialogs.some((d) => d.startsWith('confirm: Bạn có bản ghi chưa gửi')), state.dialogs.join(' | '));
  }
  check(`${tag}: chọn ở lại thì giữ trang và bản ghi`,
    new URL(p.url()).pathname === pathBefore && await visible(p, '#rec-recorded'));

  // Ghi đủ 16 giây rồi nộp: cùng một request như trước ở cả hai nhánh.
  await p.getByRole('button', { name: 'Ghi lại' }).click();
  if (room) await p.getByRole('alertdialog').getByRole('button', { name: 'Xoá và ghi lại' }).click();
  await recordFor(p, 16000);
  await p.locator('#rec-submit-btn').click();
  await p.locator('#state-feedback.active').waitFor({ timeout: 20000 }).catch(() => {});
  check(`${tag}: nộp một lần, sang màn nhận xét`, state.responseCount === 1 && await visible(p, '#state-feedback'), `responses=${state.responseCount}`);
  check(`${tag}: ghi lên máy chủ đúng thứ tự cũ`,
    JSON.stringify(state.writes) === JSON.stringify([
      `POST /sessions/${PRACTICE_SESSION}/renderer-affinity`, `POST /sessions/${PRACTICE_SESSION}/responses`,
    ]), state.writes.join(', '));
  check(`${tag}: bản ghi gửi đi có tệp âm thanh khác rỗng`, state.audioBytes > 0, `${state.audioBytes} bytes`);
  if (room) check(`${tag}: không hộp thoại trình duyệt nào (FR-012)`, state.dialogs.length === 0, state.dialogs.join(' | '));
  check(`${tag}: không có lỗi JS chưa bắt`, state.errors.length === 0, state.errors[0] || '');
  await context.close();
}

// Part 2 luyện tập, dừng dưới mức tối thiểu (D-069, SPEAKING-ROOM-P2-MINLEN-LOST-1):
// phòng có cùng câu nhắc và hộp hỏi như trang cũ; hộp của phòng không chồng lên nó.
async function speakPart2(p) {
  await p.locator('#p2a-start-btn').click();
  await p.getByRole('button', { name: /Bắt đầu nói ngay/ }).click();
  await p.locator('#state-p2c.active').waitFor({ timeout: 15000 });
  await p.waitForTimeout(2500);
}
const openBoxes = (p) => p.locator('dialog[open]').count();
for (const room of [false, true]) {
  const tag = `Part 2, ${room ? 'phòng (cờ bật)' : 'cờ tắt'}`;
  const { p, context, state } = await practicePage(micBrowser, { room, part: 2 });
  const earlyBox = p.locator('dialog.practice-p2-dialog[open]');
  const stop = () => p.locator('#state-p2c .practice-p2c-stop').click();
  await speakPart2(p);
  const hint = (await p.locator('[data-p2c-min-hint]').textContent()) || '';
  check(`${tag}: câu nhắc đếm tới mức tối thiểu`, await visible(p, '[data-p2c-min-hint]') && /Còn \d+ giây nữa là đủ\./.test(hint), hint);
  await stop();
  await earlyBox.waitFor({ timeout: 5000 });
  await earlyBox.getByRole('button', { name: 'Nói tiếp' }).click();
  check(`${tag}: "Nói tiếp" đóng hộp và vẫn đang nói`, await openBoxes(p) === 0 && await visible(p, '#state-p2c'));
  if (room) {
    // Hộp hỏi dừng là modal nên con trỏ không tới được thanh trên; lệnh rời bài
    // tới từ chỗ khác (phím, mã, nút của trang) thì hộp hỏi phải tự đóng trước.
    for (const [name, leave] of [
      ['nút "‹ Thoát"', () => p.evaluate(() => [...document.querySelectorAll('header button')].find((b) => /Thoát/.test(b.textContent || '')).click())],
      ['một liên kết', () => p.evaluate(() => window.PracticeApp.requestLeave('/speaking'))],
    ]) {
      await stop();
      await earlyBox.waitFor({ timeout: 5000 });
      await leave();
      await p.getByText('Bạn có bản ghi chưa gửi').first().waitFor({ timeout: 5000 });
      check(`${tag}: rời bài bằng ${name} khi hộp hỏi dừng đang mở chỉ còn một hộp`, await openBoxes(p) === 1 && await earlyBox.count() === 0);
      const inBox = await p.evaluate(() => Boolean(document.activeElement?.closest('dialog[open]')));
      check(`${tag}: con trỏ bàn phím nằm trong hộp rời bài (${name})`, inBox);
      await p.locator('dialog[open]').getByRole('button', { name: 'Ở lại' }).click();
      check(`${tag}: "Ở lại" (${name}) thì vẫn đang nói`, await openBoxes(p) === 0 && await visible(p, '#state-p2c'));
    }
  }
  await stop();
  await earlyBox.waitFor({ timeout: 5000 });
  await earlyBox.getByRole('button', { name: 'Dừng và làm lại' }).click();
  await p.locator('#state-p2a.active').waitFor({ timeout: 5000 });
  check(`${tag}: "Dừng và làm lại" về thẻ đề, không có dòng báo quá ngắn, không gửi gì`,
    await p.locator('[data-room-too-short]').count() === 0 && !(await visible(p, '[data-p2a-too-short-msg]')) && state.responseCount === 0);
  check(`${tag}: không hộp thoại trình duyệt, không lỗi JS`, state.dialogs.length === 0 && state.errors.length === 0, [...state.dialogs, ...state.errors].join(' | '));
  await context.close();
}

// Ảnh thân trang cũ trên nền paper của phòng (#2599): 390px và 1280px, sáng và tối.
if (SHOTS) {
  for (const theme of ['light', 'dark']) {
    for (const [width, height] of [[390, 844], [1280, 900]]) {
      const { p, context } = await practicePage(micBrowser, { room: true, width, height, theme });
      await p.waitForTimeout(800);
      await p.screenshot({ path: `${SHOTS}/speaking-room-prep-${width}-${theme}.png`, fullPage: true });
      await recordFor(p, 1500);
      await p.screenshot({ path: `${SHOTS}/speaking-room-recorded-${width}-${theme}.png`, fullPage: true });
      await context.close();
      const two = await practicePage(micBrowser, { room: true, width, height, theme, part: 2 });
      await two.p.screenshot({ path: `${SHOTS}/speaking-room-p2-cue-${width}-${theme}.png` });
      await speakPart2(two.p);
      await two.p.screenshot({ path: `${SHOTS}/speaking-room-p2-speaking-${width}-${theme}.png` });
      await two.p.locator('#state-p2c .practice-p2c-stop').click();
      await two.p.locator('dialog.practice-p2-dialog[open]').waitFor({ timeout: 5000 });
      await two.p.screenshot({ path: `${SHOTS}/speaking-room-p2-early-stop-${width}-${theme}.png` });
      await two.context.close();
    }
  }
}
await micBrowser.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n  ${results.length - failed.length}/${results.length} đạt`);
process.exit(failed.length ? 1 : 0);
