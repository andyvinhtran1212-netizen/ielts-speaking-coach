/**
 * Đường `keepalive` không được CHỜ lấy token trước khi gọi `fetch`.
 *
 * `keepalive` chỉ cứu được một request ĐÃ TỒN TẠI. Chờ một `await` trước đó là
 * nhường quyền cho trình duyệt: nó có thể dừng JS ngay sau `pagehide`, và khi
 * ấy `fetch` chưa bao giờ được tạo ra — mọi lượt lưu lúc rời trang thành trang
 * trí. Sáu chỗ đang dùng `keepalive` đều dính, kể cả báo cáo tính toàn vẹn của
 * bài thi thử (codex cục bộ 05/08).
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(join(HERE, '..', 'public', 'js', 'api.js'), 'utf8');
// Bỏ chú thích DÒNG TRƯỚC, khối SAU — thứ tự này quan trọng.
//
// Trong tệp có dòng `// pages/*.html are one level deep`. Bỏ khối trước thì
// `/*` trong dòng ấy bắt cặp với một `*/` mãi phía dưới và nuốt gọn 1351 ký tự
// — kể cả chính hàm cần soi. Bộ quét khi ấy đọc một tệp đã vỡ và báo xanh vì
// không tìm thấy gì để kiểm.
//
// Và chỉ bỏ dòng BẮT ĐẦU bằng `//`: cắt mọi `//` sẽ nuốt luôn `https://…` nằm
// trong chuỗi.
const CODE = SRC
  .split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n')
  .replace(/\/\*[\s\S]*?\*\//g, '');

function loadRealApi({ getSession, fetchImpl }) {
  const windowObj = {
    location: { hostname: 'x.invalid', pathname: '/', search: '', href: '/' },
    __AVER_RUNTIME_CONFIG__: { apiBase: 'https://x.invalid' },
    __AVER_SUPABASE_CLIENT__: { auth: { getSession } },
    localStorage: { getItem() { return null; } },
    dispatchEvent() { return true; },
  };
  vm.runInNewContext(SRC, {
    window: windowObj,
    fetch: fetchImpl,
    console,
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    AbortController,
    TypeError,
    Date,
    Math,
    setTimeout,
    clearTimeout,
  });
  return windowObj.api;
}

describe('keepalive tạo fetch NGAY, không chờ token', () => {
  test('đã có token, gọi keepalive: fetch được gọi ngay trong cùng nhịp trước mọi await', async () => {
    const fetchCalls = [];
    let sessionCalls = 0;
    let nextToken = 'tok-old';
    let sessionShouldHang = false;
    const api = loadRealApi({
      getSession: () => {
        sessionCalls += 1;
        if (sessionShouldHang) return new Promise(() => {});
        return Promise.resolve({ data: { session: { access_token: nextToken } } });
      },
      fetchImpl: (url, init) => {
        fetchCalls.push({ url, init });
        return Promise.resolve({
          status: 200,
          ok: true,
          headers: { get: () => 'application/json' },
          text: async () => '{"ok":true}',
          json: async () => ({ ok: true }),
        });
      },
    });

    // Warm `_lastToken` with a normal request first.
    await api.get('/api/warm');
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].init.headers.Authorization, 'Bearer tok-old');
    const sessionsBeforeKeepalive = sessionCalls;

    // Now session lookup would hang forever; keepalive MUST still invoke fetch
    // synchronously in the very same turn without awaiting `getSession`.
    nextToken = 'tok-new';
    sessionShouldHang = true;
    const keepalivePromise = api.patchWith('/api/leave', { leaving: true }, null, { keepalive: true });
    assert.equal(fetchCalls.length, 2, 'fetch must be invoked synchronously before any await on keepalive');
    assert.equal(sessionCalls, sessionsBeforeKeepalive, 'keepalive must not await getSession when token is cached');
    assert.equal(fetchCalls[1].init.keepalive, true);
    assert.equal(fetchCalls[1].init.headers.Authorization, 'Bearer tok-old');
    await keepalivePromise;
  });

  test('token được nhớ lại ở mỗi lần lấy thành công', () => {
    // Không nhớ thì nhánh trên chẳng bao giờ dùng được, và bản vá thành vô hiệu.
    const i = CODE.indexOf('async function _getAuthToken(');
    const body = CODE.slice(i, CODE.indexOf('\n  }', i));
    assert.match(body, /_lastToken =/);
  });

  test('chỉ đường keepalive mới đi tắt — lượt gọi thường lấy phiên mới rồi mới gửi token mới', async () => {
    const fetchCalls = [];
    let sessionCalls = 0;
    let nextToken = 'tok-old';
    let releaseSecondSession;
    const api = loadRealApi({
      getSession: () => {
        sessionCalls += 1;
        if (sessionCalls === 1) {
          return Promise.resolve({ data: { session: { access_token: nextToken } } });
        }
        return new Promise((resolve) => {
          releaseSecondSession = () => resolve({ data: { session: { access_token: nextToken } } });
        });
      },
      fetchImpl: (url, init) => {
        fetchCalls.push({ url, init });
        return Promise.resolve({
          status: 200,
          ok: true,
          headers: { get: () => 'application/json' },
          text: async () => '{"ok":true}',
          json: async () => ({ ok: true }),
        });
      },
    });

    await api.get('/api/warm');
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].init.headers.Authorization, 'Bearer tok-old');

    // Switch session token; a normal call must wait for the fresh session read
    // and send `tok-new`, NOT the cached `tok-old`.
    nextToken = 'tok-new';
    const normalPromise = api.get('/api/fresh');
    assert.equal(sessionCalls, 2, 'normal call must request fresh session token');
    assert.equal(fetchCalls.length, 1, 'normal call must NOT invoke fetch before fresh session resolves');
    releaseSecondSession();
    await normalPromise;
    assert.equal(fetchCalls.length, 2);
    assert.equal(fetchCalls[1].init.headers.Authorization, 'Bearer tok-new');
  });

  test('mọi chỗ gọi keepalive đều đi qua đúng đường này', () => {
    // Ghim ĐƯỜNG, không ghim hàm: thêm một `fetch` thứ hai trong api.js là bản
    // vá này lặng lẽ không áp dụng cho nó.
    const fetches = (CODE.match(/fetch\(/g) || []).length;
    assert.equal(fetches, 1, `api.js chỉ được có MỘT lệnh fetch, đang có ${fetches}`);
  });
});
