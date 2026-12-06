/**
 * frontend/tests/listening-paper-layout.test.mjs
 *
 * Contract checks for table cell line splitting, semantic instruction roles,
 * and CSS rules shared by the Listening test paper (`ielts-test-paper.css`,
 * `listening-test-next.css`, and `lib/listening-test-controller.mjs`).
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  listeningInstructionParts,
  listeningTableCellLines,
} from '../lib/listening-test-controller.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(__dirname, '..', '..');
const read = (rel) => readFileSync(path.join(REPO_ROOT, rel), 'utf8');

const CSS = read('frontend/css/ielts-test-paper.css');
const NEXT_CSS = read('frontend/css/listening-test-next.css');

describe('ô bảng — ngắt dòng theo dữ liệu, không ngắt bừa', () => {
  test('hai Ý ĐỘC LẬP tách thành hai dòng (gap tự mang prefix)', () => {
    const cell = ['Checking portions, etc. are correct',
                  { q_num: 7, prefix: 'Making sure', suffix: 'is clean' }];
    assert.deepEqual(listeningTableCellLines(cell), [
      ['Checking portions, etc. are correct'],
      [{ q_num: 7, prefix: 'Making sure', suffix: 'is clean' }],
    ]);
  });

  test('MẨU NỐI LIỀN quanh chỗ trống phải ở NGUYÊN một dòng (gap trần)', () => {
    const cell = ['Good for people who are especially keen on', { q_num: 1 }];
    assert.equal(listeningTableCellLines(cell).length, 1);
    assert.deepEqual(listeningTableCellLines(cell)[0], cell);
  });

  test('ô hai chỗ trống kiểu nối liền vẫn là một dòng', () => {
    const cell = ['Set lunch costs', { q_num: 9 }, 'per person'];
    assert.equal(listeningTableCellLines(cell).length, 1);
  });

  test('chữ đứng sau một chỗ trống ĐÃ CÓ đuôi thì mở ý mới', () => {
    const cell = [{ q_num: 8, prefix: 'Starting salary £', suffix: 'per hour' },
                  'Start work at 5.30 a.m.'];
    assert.deepEqual(listeningTableCellLines(cell), [
      [{ q_num: 8, prefix: 'Starting salary £', suffix: 'per hour' }],
      ['Start work at 5.30 a.m.'],
    ]);
  });

  test('nhưng chữ sau một chỗ trống KHÔNG có đuôi vẫn nối liền', () => {
    assert.equal(listeningTableCellLines([{ q_num: 9 }, 'per person']).length, 1);
    assert.equal(listeningTableCellLines([{ q_num: 9, suffix: '' }, 'per person']).length, 1);
  });

  test('prefix rỗng/trắng KHÔNG được tính là mở dòng mới', () => {
    assert.equal(listeningTableCellLines(['x', { q_num: 2, prefix: '' }]).length, 1);
    assert.equal(listeningTableCellLines(['x', { q_num: 2, prefix: '   ' }]).length, 1);
  });

  test('gap mở đầu ô có prefix vẫn chỉ là một dòng', () => {
    const cell = [{ q_num: 1, prefix: 'Good for people who are especially keen on' }];
    assert.equal(listeningTableCellLines(cell).length, 1);
  });

  test('CSS làm .ielts-table-line thành block và có khoảng cách giữa các dòng', () => {
    assert.match(CSS, /\.ielts-table-line \{[^}]*display:\s*block/);
    assert.match(CSS, /\.ielts-table-line \+ \.ielts-table-line \{[^}]*margin-top/);
  });

  test('khối `th, td` KHÔNG bị chèn vỡ — ô tiêu đề giữ nguyên viền/padding', () => {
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

describe('câu chọn-nhiều — thuần tiếng Anh, mỗi lựa chọn một dòng', () => {
  test('mỗi lựa chọn xuống dòng riêng', () => {
    assert.match(CSS, /\.ielts-mc-opt \{[^}]*display:\s*flex/);
    assert.match(CSS, /\.ielts-mc-opt \{[^}]*margin-top/);
  });
});

describe('hướng dẫn — tách câu hỏi khỏi câu lệnh', () => {
  test('tách được câu hỏi (?/!) và đánh dấu directive vs question', () => {
    const parts = listeningInstructionParts(
      'What comment do the students make? Choose TWO letters, A-E! Write ONE WORD ONLY.',
    );
    assert.deepEqual(parts, [
      { text: 'What comment do the students make?', role: 'question' },
      { text: 'Choose TWO letters, A-E!', role: 'directive' },
      { text: 'Write ONE WORD ONLY.', role: 'directive' },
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
