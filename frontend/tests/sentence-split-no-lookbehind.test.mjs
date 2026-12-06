/**
 * sentence-split-no-lookbehind.test.mjs — DEBT-2026-07-29-K, review #882 vòng 6.
 *
 * `public/js/**` được phục vụ NGUYÊN XI, không qua bundler, nên một cú pháp
 * vượt sàn ở đó làm CẢ FILE không parse được trên iOS ≤16.3. Đợt quét tìm ra
 * regexp lookbehind ở hai chỗ, trong đó `listening-test-player.js` là file học
 * viên nạp khi làm bài nghe — tức trên iPhone cũ, trình phát bài nghe chết
 * hoàn toàn, không riêng hàm đó.
 *
 * Bản vá thay lookbehind bằng "bắt dấu câu vào nhóm + chèn ký tự mốc". Bài test
 * này chứng minh cách viết mới cho KẾT QUẢ Y HỆT cách cũ: nó ĐỌC biểu thức thật
 * từ file nguồn (không chép lại) rồi so với bản lookbehind chạy trên Node.
 */

// LEGACYJS-0075 W1/W5c: admin-listening-segments.js and listening-test-player.js
// were deleted; both Next splitters (lib/admin-listening-segments-model.mjs and
// lib/listening-test-controller.mjs) keep the lookbehind-free implementation.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listeningInstructionParts } from '../lib/listening-test-controller.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONTROLLER_PATH = path.join(__dirname, '..', 'lib', 'listening-test-controller.mjs');

const CORPUS = [
  'Write NO MORE THAN TWO WORDS. Answer all questions.',
  'One sentence only',
  'A. B. C.',
  'Đọc kỹ. Sau đó trả lời. OK?',
  'Multiple   spaces. Then text.',
  'Ends with period.',
  '',
  'Câu hỏi? Trả lời! Xong.',
  'no capital after. lowercase stays joined',
  'Dr. Smith went home. He slept.',
];

describe('tách câu không dùng lookbehind (DEBT-2026-07-29-K)', () => {
  const reference = (raw) => String(raw).split(/(?<=[.?!])\s+(?=[A-Z])/).map((s) => s.trim()).filter(Boolean);

  test('listeningInstructionParts: kết quả GIỐNG HỆT bản lookbehind cũ', () => {
    for (const input of CORPUS) {
      assert.deepEqual(
        listeningInstructionParts(input).map((part) => part.text),
        reference(input),
        `khác nhau ở: ${JSON.stringify(input)}`,
      );
    }
  });

  test('listening-test-controller.mjs: không còn lookbehind hay byte NUL trong nguồn', () => {
    const src = readFileSync(CONTROLLER_PATH, 'utf8');
    assert.ok(!src.includes('(?<='), 'lookbehind không được quay lại trong trình tách câu');
    assert.ok(!src.includes('\u0000'), 'ký tự mốc phải viết bằng escape \\u0000, không nhúng byte NUL');
  });
});
