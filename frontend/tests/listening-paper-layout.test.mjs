/**
 * frontend/tests/listening-paper-layout.test.mjs
 *
 * Ba lỗi trình bày trên trang làm bài Listening, phát hiện khi mở Cambridge 18
 * Test 2 cho học viên thi thật (02/08/2026):
 *
 *  1. Ô bảng nối các ý bằng dấu cách ⇒ hai ý độc lập trên đề gốc đọc thành một
 *     câu vô nghĩa: "Checking portions, etc. are correct Making sure ___ is
 *     clean".
 *  2. Câu chọn-nhiều còn một dòng tiếng Việt ("Chọn 2 đáp án (11 + 12).") —
 *     đề IELTS thật thuần tiếng Anh — và các lựa chọn A-E xếp ngang thành đoạn
 *     văn nên không đọc nổi đâu là A đâu là B.
 *  3. Khối matching gộp câu hỏi và câu lệnh vào một đoạn vì bộ tách câu chỉ bắt
 *     dấu CHẤM, trong khi câu hỏi kết thúc bằng dấu HỎI ⇒ học viên không phân
 *     biệt được đâu là đề bài, đâu là hướng dẫn.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { listeningTableCellLines, listeningInstructionParts } from '../lib/listening-test-controller.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(__dirname, '..', '..');
const read = (rel) => readFileSync(path.join(REPO_ROOT, rel), 'utf8');

const CONTROLLER = read('frontend/lib/listening-test-controller.mjs');
const CSS = read('frontend/css/ielts-test-paper.css');
const NEXT_CSS = read('frontend/css/listening-test-next.css');

describe('ô bảng — ngắt dòng theo dữ liệu, không ngắt bừa', () => {
  const cellLines = listeningTableCellLines;

  test('hai Ý ĐỘC LẬP tách thành hai dòng (gap tự mang prefix)', () => {
    const cell = ['Checking portions, etc. are correct',
                  { q_num: 7, prefix: 'Making sure', suffix: 'is clean' }];
    assert.deepEqual(cellLines(cell), [
      ['Checking portions, etc. are correct'],
      [{ q_num: 7, prefix: 'Making sure', suffix: 'is clean' }],
    ]);
  });

  test('MẨU NỐI LIỀN quanh chỗ trống phải ở NGUYÊN một dòng (gap trần)', () => {
    // _cell_segments() dùng hình dạng này cho "Good for people who are
    // especially keen on (1) ………" — tách ra là vỡ câu và tách ô nhập khỏi
    // phần dẫn của nó.
    const cell = ['Good for people who are especially keen on', { q_num: 1 }];
    assert.equal(cellLines(cell).length, 1);
    assert.deepEqual(cellLines(cell)[0], cell);
  });

  test('ô hai chỗ trống kiểu nối liền vẫn là một dòng', () => {
    const cell = ['Set lunch costs', { q_num: 9 }, 'per person'];
    assert.equal(cellLines(cell).length, 1);
  });

  test('chữ đứng sau một chỗ trống ĐÃ CÓ đuôi thì mở ý mới', () => {
    // "Starting salary £ ___ per hour" đã trọn nghĩa, nên "Start work at 5.30
    // a.m." là ý riêng — không được dính đuôi vào.
    const cell = [{ q_num: 8, prefix: 'Starting salary £', suffix: 'per hour' },
                  'Start work at 5.30 a.m.'];
    assert.deepEqual(cellLines(cell), [
      [{ q_num: 8, prefix: 'Starting salary £', suffix: 'per hour' }],
      ['Start work at 5.30 a.m.'],
    ]);
  });

  test('nhưng chữ sau một chỗ trống KHÔNG có đuôi vẫn nối liền', () => {
    // Đó chính là hình dạng "Set lunch costs (9) ……… per person": phần đuôi
    // nằm ở segment kế tiếp chứ không nằm trong gap.
    assert.equal(cellLines([{ q_num: 9 }, 'per person']).length, 1);
    assert.equal(cellLines([{ q_num: 9, suffix: '' }, 'per person']).length, 1);
  });

  test('prefix rỗng/trắng KHÔNG được tính là mở dòng mới', () => {
    assert.equal(cellLines(['x', { q_num: 2, prefix: '' }]).length, 1);
    assert.equal(cellLines(['x', { q_num: 2, prefix: '   ' }]).length, 1);
  });

  test('gap mở đầu ô có prefix vẫn chỉ là một dòng', () => {
    const cell = [{ q_num: 1, prefix: 'Good for people who are especially keen on' }];
    assert.equal(cellLines(cell).length, 1);
  });

  test('CSS làm .ielts-table-line thành block và có khoảng cách giữa các dòng', () => {
    assert.match(CSS, /\.ielts-table-line \{[^}]*display:\s*block/);
    assert.match(CSS, /\.ielts-table-line \+ \.ielts-table-line \{[^}]*margin-top/);
  });

  test('khối `th, td` KHÔNG bị chèn vỡ — ô tiêu đề giữ nguyên viền/padding', () => {
    // Chèn quy tắc mới vào giữa `.ielts-table th,` và `.ielts-table td {…}` thì
    // trình duyệt đọc thành `.ielts-table th, .ielts-table-line {…}` và toàn bộ
    // ô tiêu đề mất định dạng (Codex review PR #895).
    assert.match(CSS, /\.ielts-table th,\s*\n\s*\.ielts-table td \{[^}]*border:/);
    const shared = CSS.indexOf('.ielts-table th,\n.ielts-table td {');
    const line = CSS.indexOf('.ielts-table-line {');
    assert.ok(shared > -1 && line > shared,
      '.ielts-table-line phải nằm SAU khối th/td đã đóng');
  });

  test('bảng rộng cuộn trong container thay vì làm tràn toàn trang', () => {
    assert.match(NEXT_CSS, /\.listening-next-shell \.ielts-table-container \{[^}]*max-width:\s*100%/);
    assert.match(NEXT_CSS, /\.listening-next-shell \.ielts-table-container \{[^}]*overflow-x:\s*auto/);
  });
});

describe('câu chọn-nhiều — CSS và giữ slot đa chọn Next', () => {
  test('mỗi lựa chọn xuống dòng riêng', () => {
    assert.match(CSS, /\.ielts-mc-opt \{[^}]*display:\s*flex/);
    assert.match(CSS, /\.ielts-mc-opt \{[^}]*margin-top/);
  });
});

describe('hướng dẫn — tách câu hỏi khỏi câu lệnh', () => {
  test('bộ tách câu bắt cả dấu hỏi và chấm than', () => {
    assert.match(CONTROLLER, /replace\(\/\(\[\.\?!\]\)\\s\+\(\?=\[A-Z\]\)\/g/);
  });

  test('vẫn KHÔNG dùng lookbehind (iOS ≤16.3 an toàn)', () => {
    const fn = CONTROLLER.match(/export function listeningInstructionParts\(raw\)[\s\S]{0,1600}?\n\}/);
    assert.ok(fn, 'không tìm thấy listeningInstructionParts');
    assert.doesNotMatch(fn[0], /\(\?<=/, 'lookbehind không được dùng trong listeningInstructionParts');
  });

  test('đánh dấu theo vai trò: câu lệnh vs câu hỏi', () => {
    const parts = listeningInstructionParts('What did they decide? Choose TWO letters, A-E.');
    assert.deepEqual(parts, [
      { text: 'What did they decide?', role: 'question' },
      { text: 'Choose TWO letters, A-E.', role: 'directive' },
    ]);
  });

  test('CSS bám vai trò và thắng quy tắc theo-vị-trí', () => {
    const iDir = CSS.indexOf('.ielts-instruction p.is-directive');
    const iSeq = CSS.indexOf('.ielts-instruction p + p');
    assert.ok(iDir > -1 && iSeq > -1, 'thiếu quy tắc');
    assert.ok(iDir > iSeq,
      'quy tắc theo vai trò phải đứng SAU quy tắc theo vị trí mới thắng được');
    assert.match(CSS, /\.ielts-instruction p\.is-directive \{[^}]*font-style:\s*normal/);
    assert.match(CSS, /\.ielts-instruction p\.is-question\s+\{[^}]*font-style:\s*italic/);
  });
});
