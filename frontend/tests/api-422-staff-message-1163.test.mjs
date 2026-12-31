import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { grantExtraErrorView } from '../lib/admin-class-grant-extra-model.mjs';
import { classifyCareNoteError } from '../lib/admin-learner-profile-model.mjs';
import { extendErrorText } from '../lib/admin-practice-grant-model.mjs';
import { CLIENT_ERROR_COPY, learnerErrorMessage } from '../lib/learner-error-message.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const API_JS_PATH = path.resolve(HERE, '../public/js/api.js');

function loadApi(fetchImpl) {
  const code = fs.readFileSync(API_JS_PATH, 'utf8');
  const windowObj = {
    location: { origin: 'https://staging.averlearning.com', hostname: 'staging.averlearning.com', href: 'https://staging.averlearning.com/admin' },
    __AVER_API_BASE__: 'https://api.staging.averlearning.com',
    dispatchEvent: () => true,
    addEventListener: () => {},
    averAuth: { getAccessToken: async () => 'tok' },
    crypto: { randomUUID: () => 'req-1163' },
  };
  const ctx = {
    window: windowObj,
    document: { cookie: '', querySelector: () => null },
    navigator: { onLine: true },
    fetch: fetchImpl,
    CustomEvent: class CustomEvent { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
    Event: class Event { constructor(t) { this.type = t; } },
    AbortController,
    Headers,
    Response,
    URL,
    URLSearchParams,
    console,
    setTimeout,
    clearTimeout,
    crypto: windowObj.crypto,
    Promise,
    JSON,
    Error,
    Math,
    Date,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx, { filename: 'api.js' });
  return windowObj.api;
}

function make422Response(body) {
  return new Response(JSON.stringify(body), {
    status: 422,
    headers: { 'content-type': 'application/json' },
  });
}

test('api.js uses top-level Vietnamese message on /admin and /instructor 422 list errors', async () => {
  const detail = [{ loc: ['body', 'title'], msg: 'String should have at most 200 characters', type: 'string_too_long' }];
  const api = loadApi(async () => make422Response({
    detail,
    message: 'Tiêu đề dài quá 200 ký tự.',
    code: 'validation_failed',
  }));

  for (const p of ['/admin/cohorts', '/admin/cohorts?limit=10', '/instructor/assignments', '/instructor']) {
    let thrown = null;
    try {
      await api.post(p, { title: 'x'.repeat(201) });
    } catch (e) {
      thrown = e;
    }
    assert.ok(thrown, `expected error for ${p}`);
    assert.equal(thrown.status, 422);
    assert.equal(thrown.message, 'Tiêu đề dài quá 200 ký tự.');
    assert.deepEqual(thrown.detail, detail);
    assert.equal(thrown.code, 'validation_failed');
  }
});

test('api.js preserves HTTP 422 on learner and non-staff paths so learnerErrorMessage stays unchanged', async () => {
  const detail = [{ loc: ['body', 'title'], msg: 'String should have at most 200 characters', type: 'string_too_long' }];
  const api = loadApi(async () => make422Response({
    detail,
    message: 'Tiêu đề dài quá 200 ký tự.',
  }));

  for (const p of ['/api/reading/test/1/attempts', '/sessions/1/complete', '/admin-other/foo', '/instructor-other']) {
    let thrown = null;
    try {
      await api.post(p, {});
    } catch (e) {
      thrown = e;
    }
    assert.ok(thrown, `expected error for ${p}`);
    assert.equal(thrown.status, 422);
    assert.equal(thrown.message, 'HTTP 422');
    assert.deepEqual(thrown.detail, detail);
    assert.equal(learnerErrorMessage(thrown), CLIENT_ERROR_COPY);
  }
});

test('api.js stays backward-compatible when old backend returns 422 list without top-level message', async () => {
  const detail = [{ loc: ['body', 'title'], msg: 'Field required', type: 'missing' }];
  const api = loadApi(async () => make422Response({ detail }));

  let thrown = null;
  try {
    await api.post('/admin/cohorts', {});
  } catch (e) {
    thrown = e;
  }
  assert.ok(thrown);
  assert.equal(thrown.status, 422);
  assert.equal(thrown.message, 'HTTP 422');
  assert.deepEqual(thrown.detail, detail);
});

test('grantExtraErrorView and extendErrorText no longer surface English detail[0].msg', () => {
  const errWithListAndVi = Object.assign(new Error('Tiêu đề dài quá 200 ký tự.'), {
    status: 422,
    detail: [{ loc: ['body', 'title'], msg: 'String should have at most 200 characters', type: 'string_too_long' }],
  });
  assert.equal(grantExtraErrorView(errWithListAndVi).message, 'Tiêu đề dài quá 200 ký tự.');
  assert.equal(extendErrorText(errWithListAndVi), 'Tiêu đề dài quá 200 ký tự.');

  // Old server without Vietnamese message falls back safely instead of showing English msg
  const oldServerErr = Object.assign(new Error('HTTP 422'), {
    status: 422,
    detail: [{ loc: ['body', 'title'], msg: 'String should have at most 200 characters', type: 'string_too_long' }],
  });
  assert.doesNotMatch(grantExtraErrorView(oldServerErr).message, /String should have/);
  assert.doesNotMatch(extendErrorText(oldServerErr), /String should have/);
});

test('classifyCareNoteError keeps Vietnamese per-field errors and falls back to top-level message', () => {
  const knownLocErr = Object.assign(new Error('Nội dung ghi chú không hợp lệ.'), {
    status: 422,
    detail: [{ loc: ['body', 'body'], msg: 'String should have at least 1 character', type: 'string_too_short' }],
  });
  const knownView = classifyCareNoteError(knownLocErr, 'create');
  assert.equal(knownView.kind, 'validation');
  assert.equal(knownView.fieldErrors.body, 'Nội dung ghi chú không hợp lệ (1–4.000 ký tự).');
  assert.equal(knownView.text, '');

  const unknownLocErr = Object.assign(new Error('Có ô chưa đúng, hãy xem lại rồi gửi lại.'), {
    status: 422,
    detail: [{ loc: ['body', 'unknown_field'], msg: 'Extra inputs are not permitted', type: 'extra_forbidden' }],
  });
  const unknownView = classifyCareNoteError(unknownLocErr, 'create');
  assert.equal(unknownView.kind, 'validation');
  assert.deepEqual(unknownView.fieldErrors, {});
  assert.equal(unknownView.text, 'Có ô chưa đúng, hãy xem lại rồi gửi lại.');
});
