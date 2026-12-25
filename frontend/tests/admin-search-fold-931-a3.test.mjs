import test from 'node:test';
import assert from 'node:assert/strict';

import { regradeMatches, regradeHref } from '../lib/admin-writing-regrade-model.mjs';
import { filterComments } from '../lib/comment-bank-model.mjs';
import { writingTipMatches } from '../lib/admin-writing-tips-model.mjs';
import { promptMatches, promptsPageHref } from '../lib/admin-writing-prompts-model.mjs';

const DECOMPOSED_DANG = 'Đa\u0306ng'.normalize('NFD');
const DECOMPOSED_CHAM = 'cha\u0323\u0302m'.normalize('NFD');

test('regradeMatches folds Vietnamese accents, handles NFD, preserves raw studentCode and URL q', () => {
  const row = {
    status: 'pending',
    studentName: 'Nguyễn Minh Đức',
    studentCode: 'HV-0042',
    cohortName: 'Lớp Viết Tối',
    essayPrompt: 'Tác động của công nghệ',
    reason: 'Điểm chấm chưa sát bài',
  };
  assert.equal(regradeMatches(row, { status: 'new', q: 'minh duc' }), true);
  assert.equal(regradeMatches(row, { status: 'new', q: 'lop viet toi' }), true);
  assert.equal(regradeMatches(row, { status: 'new', q: 'diem cham'.normalize('NFD') }), true);
  assert.equal(regradeMatches(row, { status: 'new', q: 'Đie\u0302\u0309m' }), true);
  assert.equal(regradeMatches(row, { status: 'new', q: 'HV-0042' }), true);
  assert.equal(regradeMatches(row, { status: 'new', q: '\u0301\u0302  ' }), true);
  assert.equal(regradeHref({ status: 'new', q: 'Đức' }).includes('q=%C4%90%E1%BB%A9c'), true);
});

test('filterComments folds Vietnamese accents, handles NFD, and empty-after-fold returns all', () => {
  const items = [
    'Cần nêu rõ luận điểm chính.',
    'Lập luận chặt chẽ, từ vựng tự nhiên.',
    `Câu ${DECOMPOSED_DANG} sửa lỗi ${DECOMPOSED_CHAM}.`,
  ];
  assert.deepEqual(filterComments(items, 'luan diem chinh'), [items[0]]);
  assert.deepEqual(filterComments(items, 'chat che'), [items[1]]);
  assert.deepEqual(filterComments(items, 'tu\u0300 vu\u031b\u0323ng'), [items[1]]);
  assert.deepEqual(filterComments(items, 'dang sua loi cham'), [items[2]]);
  assert.equal(filterComments(items, '\u0300\u0301').length, 3);
});

test('writingTipMatches folds Vietnamese accents, handles NFD, preserves raw slug match', () => {
  const row = {
    title: 'Cách mở bài ấn tượng',
    slug: 'cach-mo-bai-01',
    category: 'Cấu trúc',
    bodyMarkdown: 'Đoạn mở bài nên ngắn gọn.',
  };
  assert.equal(writingTipMatches(row, { q: 'an tuong' }), true);
  assert.equal(writingTipMatches(row, { q: 'cau truc' }), true);
  assert.equal(writingTipMatches(row, { q: 'ngă\u0301n go\u0323n' }), true);
  assert.equal(writingTipMatches(row, { q: 'cach-mo-bai-01' }), true);
  assert.equal(writingTipMatches(row, { q: '\u0301 ' }), true);
});

test('promptMatches folds Vietnamese accents, handles NFD, and preserves URL q', () => {
  const row = {
    title: 'Biến đổi khí hậu',
    promptText: 'Nhiều thành phố đang đối mặt với ngập lụt.',
    tags: ['môi trường', 'đô thị'],
    examOnly: false,
  };
  assert.equal(promptMatches(row, { q: 'bien doi khi hau' }), true);
  assert.equal(promptMatches(row, { q: 'moi truong' }), true);
  assert.equal(promptMatches(row, { q: 'do thi' }), true);
  assert.equal(promptMatches(row, { q: 'ngâ\u0323p lu\u0323t' }), true);
  assert.equal(promptMatches(row, { q: '\u0302' }), true);
  assert.equal(promptsPageHref({ q: 'Biến đổi' }).includes('q=Bi%E1%BA%BFn'), true);
});
