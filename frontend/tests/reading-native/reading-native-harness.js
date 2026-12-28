const { expect } = require('@playwright/test');

const API = 'https://reading-native.fixture.invalid';
const ORIGIN = 'http://localhost:3211';
const OWNER = '00000000-0000-4000-8000-0000000000bb';
const ATTEMPT = '11111111-1111-4111-8111-111111111111';
const SUPABASE_RUNTIME = `${ORIGIN}/vendor/supabase.js`;
const LUCIDE_RUNTIME = `${ORIGIN}/vendor/lucide.min.js`;
const MARKED_RUNTIME = `${ORIGIN}/vendor/marked.min.js`;
const DOMPURIFY_RUNTIME = `${ORIGIN}/vendor/purify.min.js`;

const cors = {
  'access-control-allow-origin': ORIGIN,
  'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS',
  'access-control-allow-headers': 'authorization,content-type,x-reading-anon,x-reading-password,x-request-id',
};

function testBundle() {
  return {
    test_id: 'RD-NATIVE-1',
    title: 'Native Reading fixture',
    module: 'academic',
    time_limit_minutes: 60,
    total_questions: 3,
    passages: [{
      id: 'p1', passage_order: 1, title: 'A short passage',
      body_markdown: 'Paragraph A explains the **first idea**.',
    }],
    questions: [
      { q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'What idea is explained?' },
      { q_num: 2, passage_order: 1, question_type: 'true_false_not_given', prompt: 'The passage has an idea.' },
      { q_num: 3, passage_order: 1, question_type: 'mcq_single', prompt: 'Choose one.', payload: { options: [{ label: 'A', text: 'First' }, { label: 'B', text: 'Second' }] } },
    ],
  };
}

function completionBundle() {
  const summaryPayload = (summary_text, extra = {}) => ({
    word_limit: 'ONE WORD ONLY', template: { summary_text }, ...extra,
  });
  return {
    test_id: 'RD-NATIVE-1', title: 'Completion fidelity fixture', module: 'academic',
    time_limit_minutes: 60, total_questions: 14,
    passages: [{ id: 'p1', passage_order: 1, title: 'Completion passage', body_markdown: 'Completion context.' }],
    questions: [
      { q_num: 1, passage_order: 1, question_type: 'sentence_completion', prompt: '(see summary above)', payload: summaryPayload('Sentence {{1}}\n• detail {{2}}') },
      { q_num: 2, passage_order: 1, question_type: 'sentence_completion', prompt: '(see summary above)' },
      { q_num: 3, passage_order: 1, question_type: 'summary_completion', prompt: '(see summary above)', payload: summaryPayload('Summary {{3}} continues with {{4}}.', { options: [{ label: 'A', text: 'alpha' }, { label: 'B', text: 'beta' }] }) },
      { q_num: 4, passage_order: 1, question_type: 'summary_completion', prompt: '(see summary above)' },
      { q_num: 5, passage_order: 1, question_type: 'notes_completion', prompt: '(see summary above)', payload: summaryPayload('Notes\n• first {{5}}\n• second {{6}}') },
      { q_num: 6, passage_order: 1, question_type: 'notes_completion', prompt: '(see summary above)' },
      { q_num: 7, passage_order: 1, question_type: 'table_completion', prompt: '(see summary above)', payload: summaryPayload('Column A | Column B\n{{7}} | {{8}}') },
      { q_num: 8, passage_order: 1, question_type: 'table_completion', prompt: '(see summary above)' },
      { q_num: 9, passage_order: 1, question_type: 'form_completion', prompt: '(see summary above)', payload: summaryPayload('Form\nName: {{9}}\nCode: {{10}}') },
      { q_num: 10, passage_order: 1, question_type: 'form_completion', prompt: '(see summary above)' },
      { q_num: 11, passage_order: 1, question_type: 'flow_chart_completion', prompt: '(see summary above)', payload: summaryPayload('Start {{11}}\n↓\nFinish {{12}}') },
      { q_num: 12, passage_order: 1, question_type: 'flow_chart_completion', prompt: '(see summary above)' },
      { q_num: 13, passage_order: 1, question_type: 'diagram_label_completion', prompt: 'First callout', payload: { word_limit: 'ONE WORD ONLY', image_url: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==' } },
      { q_num: 14, passage_order: 1, question_type: 'diagram_label_completion', prompt: 'Second callout' },
    ],
  };
}

async function installReadingHarness(page, {
  signedIn = true,
  authOwner = OWNER,
  authStateKey = null,
  apiBase = API,
  inProgress = null,
  handleApi = null,
  route = '/reading/exam/session?test_id=RD-NATIVE-1',
  bundle = testBundle(),
  realMarkdown = false,
  examRooms = process.env.READING_EXAM_ROOM_FLAG === 'on' ? ['reading'] : [],
} = {}) {
  const calls = [];
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  if (apiBase === API) await page.route(`${ORIGIN}/js/runtime-config.js`, route => route.fulfill({
    contentType: 'application/javascript',
    body: `window.__AVER_RUNTIME_CONFIG__=Object.freeze(${JSON.stringify({ environment: 'test', apiBase, examRoomSurfaces: examRooms })});`,
  }));
  await page.addInitScript(({ owner, signedIn, authStateKey }) => {
    window.__READING_NATIVE_AUTH_LISTENERS__ = [];
    const persisted = authStateKey ? localStorage.getItem(authStateKey) : null;
    const initialOwner = persisted === 'signed-out' ? null : persisted || (signedIn ? owner : null);
    const sessionFor = (id) => id ? {
      access_token: 'reading-native-token', refresh_token: 'refresh', expires_at: 4_102_444_800,
      user: { id, email: 'reading-native@test.local' },
    } : null;
    window.__READING_NATIVE_SESSION__ = sessionFor(initialOwner);
    window.__AVER_SUPABASE_CLIENT__ = { auth: {
      getSession: async () => ({ data: { session: window.__READING_NATIVE_SESSION__ } }),
      onAuthStateChange: (listener) => {
        window.__READING_NATIVE_AUTH_LISTENERS__.push(listener);
        return { data: { subscription: { unsubscribe() {
          const index = window.__READING_NATIVE_AUTH_LISTENERS__.indexOf(listener);
          if (index >= 0) window.__READING_NATIVE_AUTH_LISTENERS__.splice(index, 1);
        } } } };
      },
      signOut: async () => {
        if (authStateKey) window.__emitReadingNativeAuth(null);
        return { error: null };
      },
    } };
    window.__emitReadingNativeAuth = (session) => {
      window.__READING_NATIVE_SESSION__ = session;
      if (authStateKey) localStorage.setItem(authStateKey, session?.user?.id || 'signed-out');
      const event = session ? 'SIGNED_IN' : 'SIGNED_OUT';
      for (const listener of [...window.__READING_NATIVE_AUTH_LISTENERS__]) listener(event, session);
    };
    if (authStateKey) addEventListener('storage', (event) => {
      if (event.key === authStateKey) window.__emitReadingNativeAuth(sessionFor(event.newValue === 'signed-out' ? null : event.newValue));
    });
  }, { owner: authOwner, signedIn, authStateKey });

  await page.route(SUPABASE_RUNTIME, (route) => route.fulfill({
    contentType: 'application/javascript',
    body: `window.supabase={createClient:function(){return{auth:{getSession:async function(){return{data:{session:window.__READING_NATIVE_SESSION__}}},onAuthStateChange:function(callback){var listeners=window.__READING_NATIVE_AUTH_LISTENERS__;listeners.push(callback);return{data:{subscription:{unsubscribe:function(){var index=listeners.indexOf(callback);if(index>=0)listeners.splice(index,1)}}}}},signOut:async function(){return{error:null}}}}}};`,
  }));
  await page.route(LUCIDE_RUNTIME, (route) => route.fulfill({
    contentType: 'application/javascript', body: 'window.lucide={createIcons:function(){}};',
  }));
  if (!realMarkdown) await page.route(MARKED_RUNTIME, (route) => route.fulfill({
    contentType: 'application/javascript', body: 'window.marked={parse:function(s){return "<p>"+s+"</p>"}};',
  }));
  if (!realMarkdown) await page.route(DOMPURIFY_RUNTIME, (route) => route.fulfill({
    contentType: 'application/javascript', body: 'window.DOMPurify={sanitize:function(s){return s}};',
  }));
  await page.route('https://fonts.googleapis.com/**', (route) => route.abort());
  await page.route('https://fonts.gstatic.com/**', (route) => route.abort());

  await page.route(`${apiBase}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const entry = {
      method: request.method(), path: url.pathname, headers: request.headers(),
      body: request.postDataJSON?.() ?? null,
    };
    calls.push(entry);
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (handleApi && await handleApi({ route, request, url, entry, calls })) return;
    if (url.pathname.endsWith('/renderer-affinity') && request.method() === 'POST') {
      return route.fulfill({ json: { renderer_affinity: 'next' }, headers: cors });
    }
    if (url.pathname.endsWith('/review-flags') && request.method() === 'GET') {
      return route.fulfill({ json: { attempt_id: ATTEMPT, protocol: 'question-cas-v1', review_flags: bundle.questions.map(q => ({ q_num: q.q_num, question_id: `question-${q.q_num}`, flagged: false, revision: 0, updated_at: null })) }, headers: cors });
    }
    if (url.pathname === '/api/reading/test/RD-NATIVE-1/boot') {
      const started = calls.some(call => call.method === 'POST' && call.path.endsWith('/attempts'));
      return route.fulfill({ json: { test: bundle, in_progress: started ? { attempt_id: ATTEMPT, started_at: new Date().toISOString(), time_limit_minutes: 60, renderer_affinity: 'next', answers: [] } : inProgress }, headers: cors });
    }
    if (url.pathname === '/api/analytics/events') return route.fulfill({ status: 204, headers: cors });
    return route.fulfill({ status: 404, json: { detail: `${request.method()} ${url.pathname}` }, headers: cors });
  });

  await page.goto(route);
  await expect(page.locator('body')).not.toContainText('Đang tải bài thi…');
  expect(pageErrors).toEqual([]);
  return { calls, pageErrors };
}

// EXAMREAD-0067: with the `reading` exam-room flag on (READING_EXAM_ROOM_FLAG=on) the
// same journeys run in the new room, whose buttons are named differently. These
// helpers keep each spec's assertions and only pick the control for the active branch.
const ROOM_ON = process.env.READING_EXAM_ROOM_FLAG === 'on';

async function resumeTest(page) {
  await page.getByRole('button', { name: ROOM_ON ? 'Continue' : 'Resume test', exact: true }).click();
}

async function submitAnswers(page) {
  await page.getByRole('button', { name: 'Submit', exact: true }).click();
  if (ROOM_ON) {
    await page.getByRole('alertdialog').getByRole('button', { name: 'Submit', exact: true }).click();
  } else {
    await page.getByRole('button', { name: 'Submit answers', exact: true }).click();
  }
}

// Bring question `q` of passage `passageOrder` into the questions pane. Old player: the
// Part palette; room: the Passage chip, then the question strip (wide) or the Review sheet
// (narrow, where the room splits into two cards). The explicit "Questions" card click is
// kept only for the narrow branch of layout specs that are not about card switching; the
// frame's own jump-to-card behaviour is covered by the cam19 specs (see H100).
async function showQuestion(page, width, passageOrder, q) {
  if (!ROOM_ON) {
    await page.getByRole('navigation', { name: 'Question palette' }).getByRole('button', { name: new RegExp(`^Part ${passageOrder}\\b`) }).click();
    await page.locator(`.exam-palette button[data-q="${q}"]`).click();
    return;
  }
  if (width >= 1024) {
    await page.locator('button[data-q]').first().waitFor();
    const chip = page.getByRole('button', { name: new RegExp(`^Passage ${passageOrder}\\b`) });
    if (await chip.count()) await chip.first().click();
    await page.locator(`button[data-q="${q}"]`).click();
    return;
  }
  await page.getByRole('button', { name: 'Review', exact: true }).click();
  await page.getByRole('dialog').locator(`button[data-q="${q}"]`).click();
  const tab = page.getByRole('tab', { name: 'Questions' });
  if (await tab.count()) await tab.click();
  await page.evaluate((n) => document.getElementById(`q-${n}`).scrollIntoView({ block: 'center' }), q);
}

module.exports = { API, ATTEMPT, ROOM_ON, completionBundle, cors, installReadingHarness, resumeTest, showQuestion, submitAnswers, testBundle };
