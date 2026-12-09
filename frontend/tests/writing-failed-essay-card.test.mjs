import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import ts from 'typescript';

const source = readFileSync(
  new URL('../app/(authed-writing)/writing/dashboard/writing-behavior.tsx', import.meta.url),
  'utf8',
);
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function createHarness({ promptBankVisible = false, promptBankPayload = { enabled: false, prompts: [] } } = {}) {
  const dom = new JSDOM(`<!doctype html><html><body>
    <button id="tab-prompt-bank" ${promptBankVisible ? '' : 'hidden'}>Kho đề</button>
    <div id="empty-state" class="hidden"></div>
    <div id="filter-empty-state" class="hidden"></div>
    <div id="essays-list"></div>
    <div id="pb-list"></div>
  </body></html>`, { url: 'https://app.averlearning.test/writing/dashboard' });

  const exports = {};
  const promptBankClicks = [];
  const doc = dom.window.document;
  doc.getElementById('tab-prompt-bank').addEventListener('click', () => {
    promptBankClicks.push(true);
  });

  const requireStub = (id) => {
    if (id.includes('request-with-timeout')) {
      return {
        withDeadline: (promise) => promise,
        getWithTimeout: (api, path) => api.get(path),
      };
    }
    if (id.includes('browser-api')) {
      return {
        getBrowserJson: async () => promptBankPayload,
      };
    }
    if (id.includes('writing-content-navigation')) {
      return {
        normalizeWritingContentList: (_kind, data) => (Array.isArray(data?.prompts) ? data.prompts : []),
      };
    }
    if (id.includes('writing-self-practice-behavior')) {
      return {
        fetchSelfPracticeEligibility: async () => null,
        openSelfPracticeSession: async () => {},
        recordSelfPracticePaste: () => {},
        renderSelfPracticeBanner: () => {},
        saveSelfPracticeDraft: async () => {},
        submitSelfPracticeFromModal: async () => {},
      };
    }
    return new Proxy({}, { get: () => () => ({}) });
  };

  vm.runInNewContext(
    `${compiled}
exports.createPageState = createPageState;
exports.renderEssays = renderEssays;
exports.loadPromptBank = loadPromptBank;
exports.isPromptBankAvailable = isPromptBankAvailable;`,
    {
      exports,
      require: requireStub,
      document: doc,
      window: dom.window,
      AbortController,
      URL,
      console,
      setTimeout,
      clearTimeout,
    },
  );

  return {
    ...exports,
    doc,
    promptBankClicks,
    close: () => dom.window.close(),
  };
}

test('teacher-assigned failed essay renders Chưa chấm được pill-amber, teacher copy, no link, non-clickable', (t) => {
  const h = createHarness({ promptBankVisible: true });
  t.after(h.close);
  const ps = h.createPageState();

  h.renderEssays([{
    id: 'e-teacher-fail',
    task_type: 'task2',
    prompt_preview: 'Discuss modern education.',
    status: 'failed',
    is_flagged: false,
    is_self_practice: false,
    created_at: '2026-12-08T00:00:00Z',
  }], ps);

  const card = h.doc.querySelector('.essay-card[data-essay-id="e-teacher-fail"]');
  assert.ok(card, 'failed card should render');
  assert.equal(card.classList.contains('clickable'), false);
  assert.equal(card.getAttribute('role'), null);
  assert.equal(card.getAttribute('data-card-href'), null);

  const pill = card.querySelector('.pill');
  assert.equal(pill?.textContent, 'Chưa chấm được');
  assert.ok(pill?.classList.contains('pill-amber'));
  assert.equal(pill?.classList.contains('pill-red'), false);

  const note = card.querySelector('.essay-card__failed-note');
  assert.equal(
    note?.textContent,
    'Lần chấm này bị lỗi, không phải do bài của bạn. Hãy nhắn giáo viên của bạn để được chấm lại.',
  );
  assert.equal(card.querySelector('[data-failed-action="prompt-bank"]'), null);
  assert.equal(card.querySelector('a'), null);
  assert.equal(card.textContent.includes('đã hoàn lượt'), false);
});

test('self-practice failed essay renders Chưa chấm được + refund copy + Chọn từ Kho đề button when tab available', (t) => {
  const h = createHarness({ promptBankVisible: true });
  t.after(h.close);
  const ps = h.createPageState();

  h.renderEssays([{
    id: 'e-sp-fail',
    task_type: 'task1_academic',
    prompt_preview: 'Bar chart of energy use.',
    status: 'failed',
    is_flagged: false,
    is_self_practice: true,
    created_at: '2026-12-08T00:00:00Z',
  }], ps);

  const card = h.doc.querySelector('.essay-card[data-essay-id="e-sp-fail"]');
  assert.ok(card);
  assert.equal(card.classList.contains('clickable'), false);
  assert.equal(card.getAttribute('role'), null);

  const pill = card.querySelector('.pill');
  assert.equal(pill?.textContent, 'Chưa chấm được');
  assert.ok(pill?.classList.contains('pill-amber'));
  assert.equal(pill?.classList.contains('pill-red'), false);

  const note = card.querySelector('.essay-card__failed-note');
  assert.equal(
    note?.textContent,
    'Lần chấm này bị lỗi, không phải do bài của bạn. Nếu lượt chấm đã bị tính, hệ thống sẽ hoàn lại. Bạn có thể chọn đề khác trong Kho đề.',
  );
  assert.equal(card.textContent.includes('đã hoàn lượt'), false);

  const actionBtn = card.querySelector('button[data-failed-action="prompt-bank"]');
  assert.ok(actionBtn, 'Chọn từ Kho đề button should render when Kho đề tab is available');
  assert.equal(actionBtn.textContent, 'Chọn từ Kho đề');
  actionBtn.click();
  assert.equal(h.promptBankClicks.length, 1);
});

test('self-practice failed essay hides Chọn từ Kho đề link when Kho đề tab is unavailable', (t) => {
  const h = createHarness({ promptBankVisible: false });
  t.after(h.close);
  const ps = h.createPageState();

  h.renderEssays([{
    id: 'e-sp-fail-hidden',
    task_type: 'task2',
    prompt_preview: 'City transport.',
    status: 'failed',
    is_flagged: false,
    is_self_practice: true,
    created_at: '2026-12-08T00:00:00Z',
  }], ps);

  const card = h.doc.querySelector('.essay-card[data-essay-id="e-sp-fail-hidden"]');
  assert.ok(card);
  assert.equal(
    card.querySelector('.essay-card__failed-note')?.textContent,
    'Lần chấm này bị lỗi, không phải do bài của bạn. Nếu lượt chấm đã bị tính, hệ thống sẽ hoàn lại. Bạn có thể chọn đề khác trong Kho đề.',
  );
  assert.equal(card.querySelector('[data-failed-action="prompt-bank"]'), null);
});

test('loadPromptBank resolving after renderEssays reveals Chọn từ Kho đề link on failed self-practice card', async (t) => {
  const h = createHarness({
    promptBankVisible: false,
    promptBankPayload: {
      enabled: true,
      prompts: [{ id: 'p-1', task_type: 'task2', title: 'Urban Parks', prompt_text: 'Discuss parks.' }],
    },
  });
  t.after(h.close);
  const ps = h.createPageState();

  h.renderEssays([{
    id: 'e-sp-late',
    task_type: 'task2',
    prompt_preview: 'Urban parks.',
    status: 'failed',
    is_flagged: false,
    is_self_practice: true,
    created_at: '2026-12-08T00:00:00Z',
  }], ps);

  assert.equal(h.doc.querySelector('[data-failed-action="prompt-bank"]'), null);
  await h.loadPromptBank({}, ps);
  assert.equal(h.isPromptBankAvailable(), true);

  const actionBtn = h.doc.querySelector('.essay-card[data-essay-id="e-sp-late"] button[data-failed-action="prompt-bank"]');
  assert.ok(actionBtn, 'Chọn từ Kho đề button should appear once loadPromptBank enables the tab');
  actionBtn.click();
  assert.equal(h.promptBankClicks.length, 1);
});

test('card that is both is_flagged and failed keeps Bị đánh dấu and omits failed explanation', (t) => {
  const h = createHarness({ promptBankVisible: true });
  t.after(h.close);
  const ps = h.createPageState();

  h.renderEssays([{
    id: 'e-flagged-fail',
    task_type: 'task2',
    prompt_preview: 'Flagged failed essay.',
    status: 'failed',
    is_flagged: true,
    is_self_practice: true,
    created_at: '2026-12-08T00:00:00Z',
  }], ps);

  const card = h.doc.querySelector('.essay-card[data-essay-id="e-flagged-fail"]');
  assert.ok(card);
  assert.equal(card.classList.contains('clickable'), true);
  assert.equal(card.querySelector('.pill')?.textContent, '⚠ Bị đánh dấu');
  assert.ok(card.querySelector('.pill')?.classList.contains('pill-amber'));
  assert.equal(card.querySelector('.essay-card__failed-note'), null);
  assert.equal(card.querySelector('[data-failed-action="prompt-bank"]'), null);
});
