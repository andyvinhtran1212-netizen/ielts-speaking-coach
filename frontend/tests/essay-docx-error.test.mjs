// Item 127 (ERR-VI-COPY-1-B2): every branch of the shared Writing .docx error copy.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { essayDocxErrorCopy, essayDocxErrorDetail } from '../lib/essay-docx-error.mjs';

const BAD = ['Cannot', '[object Object]', 'HTTP ', 'Essay', 'undefined', 'null'];

describe('essayDocxErrorCopy', () => {
  const cases = [
    ['403 chuỗi máy chủ', 403, 'Bài chưa được giáo viên duyệt — chưa thể tải xuống.', 'Bài chưa được giáo viên duyệt — chưa thể tải xuống. (mã 403)'],
    ['403 không có chuỗi', 403, { code: 'x' }, 'Bạn chưa tải được bài này. (mã 403)'],
    ['404 bỏ chữ nửa tiếng Anh', 404, 'Essay không tìm thấy', 'Không tìm thấy bài viết này.'],
    ['410 object có message', 410, { error_code: 'content_expired', message: 'Bài làm này đã quá thời hạn xem. Đăng ký lại để xem tiếp các bài sau.' }, 'Bài làm này đã quá thời hạn xem. Đăng ký lại để xem tiếp các bài sau.'],
    ['410 không có message', 410, 'gone', 'Bài làm này đã quá thời hạn xem.'],
    ['401', 401, 'Not authenticated', 'Phiên đăng nhập đã hết. Đăng nhập lại rồi tải lại nhé.'],
    ['500', 500, 'Internal Server Error', 'Chưa tải được file .docx (mã 500). Thử lại sau ít phút.'],
    ['mất mạng', null, undefined, 'Không kết nối được máy chủ nên chưa tải được file. Kiểm tra mạng rồi thử lại.'],
  ];
  for (const [name, status, detail, expected] of cases) {
    test(name, () => {
      const copy = essayDocxErrorCopy(status, detail);
      assert.equal(copy, expected);
      for (const bad of BAD) assert.ok(!copy.includes(bad), `${name}: "${bad}"`);
    });
  }
});

describe('essayDocxErrorDetail', () => {
  test('đọc detail chuỗi hoặc object, body hỏng thì undefined', async () => {
    assert.equal(await essayDocxErrorDetail({ json: async () => ({ detail: 'x' }) }), 'x');
    assert.deepEqual(await essayDocxErrorDetail({ json: async () => ({ detail: { message: 'm' } }) }), { message: 'm' });
    assert.equal(await essayDocxErrorDetail({ json: async () => { throw new SyntaxError('bad'); } }), undefined);
    assert.equal(await essayDocxErrorDetail({ json: async () => null }), undefined);
  });
});
