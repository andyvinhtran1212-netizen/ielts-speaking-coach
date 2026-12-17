// Vỏ Next của trang Speaking phải là phép CHÉP TRUNG THỰC từ bản legacy.
//
// VÌ SAO CẦN TEST NÀY THAY VÌ DỰA VÀO CỔNG PARITY: cổng authed cần một cặp
// legacy ↔ Next mà cả hai vế đều dựng đủ. Vỏ chưa có tầng hành vi (1736 dòng JS
// nội tuyến, chia làm hai PR sau), nên thêm cặp vào cổng lúc này sẽ khiến nó đỏ
// suốt hai PR — tức PR không merge được, và cám dỗ là allow-list các khác biệt
// THẬT để ép xanh. Cổng tự cấp phép còn tệ hơn không có cổng.
//
// Nên PR vỏ tự gác bằng thứ kiểm được OFFLINE: mọi `id`, mọi class, mọi đoạn
// chữ hiển thị của bản legacy phải có mặt trong vỏ. Cặp parity thật sẽ vào ở PR
// hành vi cuối cùng.
//
// ID QUAN TRỌNG NHẤT: tầng hành vi (PR sau) với tay vào DOM theo id — đúng như
// `home-behavior.tsx` đang làm. Trang này có 89 id; mất một cái là hỏng một
// tính năng mà build vẫn xanh.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FRONTEND = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const LEGACY_FILE = path.join(FRONTEND, 'public/pages/speaking.html');
const SHELL_FILE = path.join(FRONTEND, 'app/(authed-speaking)/speaking/page-shell.tsx');

/** Phần `<body>` của bản legacy, đã bỏ script/style/chú thích. */
function legacyBody() {
  const src = readFileSync(LEGACY_FILE, 'utf8');
  let body = /<body[^>]*>([\s\S]*?)<\/body>/.exec(src)[1];
  body = body.replace(/<script[\s\S]*?<\/script>/g, '');
  body = body.replace(/<style[\s\S]*?<\/style>/g, '');
  return body.replace(/<!--[\s\S]*?-->/g, '');
}

/** Thân JSX của vỏ, đã bỏ chú thích. */
function shellBody() {
  const src = readFileSync(SHELL_FILE, 'utf8');
  return src.slice(src.indexOf('return (')).replace(/\{\/\*[\s\S]*?\*\/\}/g, '');
}

/** Đoạn chữ hiển thị — bỏ thẻ, bỏ biểu thức JSX, gộp khoảng trắng. */
function visibleText(src, { jsx = false } = {}) {
  let s = src.replace(/<[^>]+>/g, ' ');
  if (jsx) s = s.replace(/\{[^{}]*\}/g, ' ');
  s = s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
       .replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&quot;/g, '"');
  return new Set(s.split(/\s{2,}|\n/).map((x) => x.trim()).filter((x) => x.length > 2));
}

const LEGACY = legacyBody();
const SHELL = shellBody();

// Chữ legacy được ĐỔI có chủ ý sau cutover (bản legacy là bằng chứng đóng
// băng, không sửa). Mỗi mục: chữ cũ → chữ mới BẮT BUỘC có trong vỏ, kèm lý do.
// Chỉ thêm khi có ticket; không dùng để ép xanh một chữ bị mất.
const INTENTIONAL_COPY = new Map([
  // UIA-1028-03: dịch nhãn tiếng Anh học viên thấy ở /speaking.
  ['Practice studio', 'Phòng luyện tập'],
  ['Part simulator', 'Luyện theo từng Part'],
  ['Exam simulation', 'Mô phỏng phòng thi'],
  ['1 cue card', '1 thẻ đề (cue card)'],
  // Q-91 (owner duyệt 2026-10-28): "session(s)" → "buổi" ở /speaking.
  ['Hoàn thành ít nhất một session để xem thống kê và biểu đồ tiến độ.',
    'Hoàn thành ít nhất một buổi luyện để xem thống kê và biểu đồ tiến độ.'],
  ['Cần ít nhất 2 sessions để hiện biểu đồ', 'Cần ít nhất 2 buổi luyện để hiện biểu đồ'],
  ['5 sessions gần nhất', '5 buổi gần nhất'],
  ['Lịch sử sessions', 'Lịch sử buổi luyện'],
  ['0 sessions', '0 buổi'],
  ['Bạn chưa có session nào.', 'Bạn chưa có buổi luyện nào.'],
]);

const RETIRED_TO_REACT_TESTS = new Set([
  // K-D52-S065 (TESTPOLICY-0057): retired TSX source checks moved to speaking-fulltest-label-s065.test.tsx.
  'Full Test',
  '🏆 Bắt đầu Full Test',
  // K-D52-S066 (TESTPOLICY-0057): retired TSX source checks moved to speaking-start-buttons-s066.test.tsx.
  'Luyện tập ngay →',
  'Bắt đầu ngay →',
  // D-190 SPK-MIC-CHECK-1: checklist item replaced with <MicCheck /> (verified in mic-check.test.tsx).
  'Kiểm tra microphone trước khi bắt đầu',
]);

describe('vỏ Speaking — trung thực với bản legacy', () => {
  test('giữ ĐỦ mọi id (tầng hành vi với tay vào DOM theo id)', () => {
    const lids = new Set([...LEGACY.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
    const sids = new Set([...SHELL.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
    assert.ok(lids.size >= 80, `legacy phải có ~89 id, đếm được ${lids.size} — regex hỏng?`);
    assert.deepEqual([...lids].filter((x) => !sids.has(x)), [],
      'thiếu id ⇒ tầng hành vi sẽ im lặng không tìm thấy phần tử');
  });

  test('giữ ĐỦ mọi class (cascade CSS bám vào class — bài học pilot 2 #741)', () => {
    const cls = (re, src) => new Set(
      [...src.matchAll(re)].flatMap((m) => m[1].split(/\s+/)).filter(Boolean));
    const l = cls(/\bclass="([^"]+)"/g, LEGACY);
    const s = cls(/className="([^"]+)"/g, SHELL);
    assert.ok(l.size >= 140, `legacy phải có ~148 class, đếm được ${l.size} — regex hỏng?`);
    assert.deepEqual([...l].filter((x) => !s.has(x)), [],
      'thiếu class ⇒ trang vẫn dựng nhưng mất style, và build không báo gì');
  });

  test('giữ ĐỦ mọi đoạn chữ hiển thị', () => {
    const l = visibleText(LEGACY);
    const s = visibleText(SHELL, { jsx: true });
    assert.ok(l.size >= 100, `legacy phải có ~108 đoạn chữ, đếm được ${l.size} — regex hỏng?`);
    assert.deepEqual([...l].filter((x) => !s.has(x) && !INTENTIONAL_COPY.has(x) && !RETIRED_TO_REACT_TESTS.has(x)), [],
      'thiếu chữ trong shell Next so với baseline đã lưu');
    for (const legacyText of RETIRED_TO_REACT_TESTS) {
      assert.ok(l.has(legacyText), `"${legacyText}" không còn trong legacy`);
    }
  });

  test('chữ đổi có chủ ý: chữ cũ có trong legacy, chữ mới có trong vỏ', () => {
    const l = visibleText(LEGACY);
    const s = visibleText(SHELL, { jsx: true });
    for (const [before, after] of INTENTIONAL_COPY) {
      assert.ok(l.has(before), `"${before}" không còn trong legacy — bỏ mục thừa khỏi INTENTIONAL_COPY`);
      assert.ok(s.has(after), `vỏ phải hiện "${after}" thay cho "${before}"`);
      assert.ok(!s.has(before), `vỏ vẫn còn chữ cũ "${before}"`);
    }
  });

  test('vỏ KHÔNG mang handler nội tuyến (chúng thuộc tầng hành vi)', () => {
    // Bản legacy có 27 handler nội tuyến; đo được 0/27 cái ĐIỀU HƯỚNG, mà
    // phép quét điều hướng cũ chỉ trích navigation nên mù với cả 27 handler.
    // Chúng sẽ được gắn bằng listener theo id ở PR hành vi,
    // giống khuôn `home-behavior.tsx`. Để lẫn vào vỏ là trộn hai loại lỗi.
    const inline = [...SHELL.matchAll(/\son[a-z]+=/gi)].map((m) => m[0].trim());
    assert.deepEqual(inline, [], 'handler nội tuyến phải nằm ở tầng hành vi');
  });

  test('vỏ là fragment, không tự dựng <body> (bài học review #741)', () => {
    assert.ok(!SHELL.includes('<body'), 'layout gốc mới sở hữu <body>');
    assert.ok(!SHELL.includes("'use client'"), 'vỏ phải là Server Component');
  });
});
