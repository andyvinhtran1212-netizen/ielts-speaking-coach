/**
 * Báo cáo bài làm — MỘT bộ vẽ cho HAI người đọc.
 *
 * Việc chính của nó KHÔNG phải đếm điểm. Một em sai 47/90 câu thì "47" không
 * nói được gì để làm tiếp; điều cần biết là YẾU TRỤC NÀO.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { renderReport, renderAttemptHistory, groupByAxis, needsWork, optLabel }
  from '../public/js/course-report.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const CSS = readFileSync(join(HERE, '..', 'public', 'css', 'course-report.css'), 'utf8');

const Q = (over = {}) => ({
  qid: 'q1', item_key: 'trục A', prompt: 'Câu hỏi', options: ['A', 'B', 'C', 'D'],
  picked: 1, picked_text: 'B', answer: 0, answer_text: 'A',
  is_correct: false, why_wrong: 'vì sao sai', explain: 'lời giải', seconds: 12,
  ...over,
});
const data = (qs, totals = {}) => ({
  questions: qs,
  totals: { answered: qs.length, correct: qs.filter((q) => q.is_correct).length,
            median_sec: 20, active_sec: 600, idle_sec: 0, ...totals },
});

describe('gom theo TRỤC, không liệt kê 47 câu', () => {
  test('trục sai nhiều nhất lên đầu', () => {
    const g = groupByAxis([
      Q({ item_key: 'ít sai', is_correct: true }),
      Q({ item_key: 'ít sai', is_correct: false }),
      Q({ item_key: 'sai nhiều', is_correct: false }),
      Q({ item_key: 'sai nhiều', is_correct: false }),
      Q({ item_key: 'sai nhiều', is_correct: false }),
    ]);
    assert.equal(g[0].axis, 'sai nhiều');
    assert.equal(g[0].wrong, 3);
  });

  test('hoà thì trục DÀI hơn đứng trước', () => {
    // Nhiều câu = nhiều bằng chứng hơn. Một trục 1 câu sai 1 chưa nói được gì.
    const g = groupByAxis([
      Q({ item_key: 'ngắn', is_correct: false }),
      Q({ item_key: 'dài', is_correct: false }),
      Q({ item_key: 'dài', is_correct: true }),
      Q({ item_key: 'dài', is_correct: true }),
    ]);
    assert.equal(g[0].axis, 'dài');
  });

  test('trục VỮNG vẫn giữ lại, chỉ nằm dưới', () => {
    // Học viên cần thấy mình được gì, giáo viên cần biết trục nào KHÔNG phải lo.
    const g = groupByAxis([Q({ item_key: 'vững', is_correct: true })]);
    assert.equal(g.length, 1);
    assert.equal(needsWork(g[0]), false);
  });

  test('"cần ôn" đòi ít nhất 2 câu làm bằng chứng', () => {
    assert.equal(needsWork({ total: 1, wrong: 1, rate: 1 }), false, 'một câu chưa đủ kết luận');
    assert.equal(needsWork({ total: 2, wrong: 1, rate: 0.5 }), true);
    assert.equal(needsWork({ total: 4, wrong: 1, rate: 0.25 }), false);
  });
});

describe('màn hình nói được bốn điều học viên hỏi', () => {
  const html = renderReport(data([
    Q({ item_key: 'give/send SVOO', is_correct: false }),
    Q({ item_key: 'give/send SVOO', is_correct: false }),
    Q({ item_key: 'vững', is_correct: true, picked: 0, picked_text: 'A' }),
  ]));

  test('mở đầu bằng TRỤC YẾU NHẤT, không phải điểm số', () => {
    // Điểm số nói em ấy đứng đâu; trục yếu nói em ấy phải làm gì tiếp.
    const hero = html.slice(html.indexOf('cr-hero'), html.indexOf('cr-stats'));
    assert.match(hero, /Yếu nhất/);
    assert.match(hero, /give\/send SVOO/);
    assert.ok(!/\d+\/\d+ đúng/.test(hero), 'điểm số KHÔNG được là thứ đầu tiên đọc thấy');
  });

  test('em chọn gì · đáp án là gì · vì sao sai', () => {
    assert.match(html, /Bạn chọn/);
    assert.match(html, /Đáp án/);
    assert.match(html, /vì sao sai/);
  });

  test('câu ĐÚNG không hiện dòng "Đáp án" thừa', () => {
    const one = renderReport(data([Q({ is_correct: true, picked: 0, picked_text: 'A' })]));
    assert.ok(!/Đáp án/.test(one), 'em ấy chọn đúng rồi, nhắc lại là nhiễu');
  });

  test('phương án hiện bằng CHỮ CÁI, không phải chỉ số', () => {
    assert.equal(optLabel(0), 'A');
    assert.equal(optLabel(3), 'D');
    assert.equal(optLabel(null), '—');
    assert.match(html, /<b>B<\/b>/);
  });

  test('in đậm trong đề bài được giữ — nó chỉ đúng cụm đang hỏi', () => {
    const one = renderReport(data([Q({ prompt: 'The museum gave **the visitors** free tickets.' })]));
    assert.match(one, /<strong>the visitors<\/strong>/);
  });

  test('đề bài vẫn được thoát HTML', () => {
    const one = renderReport(data([Q({ prompt: '<img src=x onerror=alert(1)>' })]));
    assert.ok(!/<img/.test(one));
  });
});

describe('màn tự review sau khi học viên đã đạt', () => {
  const qs = [
    Q({
      qid: 'q1', prompt: 'She bought ___ umbrella.',
      options: ['a', 'an', 'the', '—'], picked: 0, picked_text: 'a',
      answer: 1, answer_text: 'an', is_correct: false,
      why_wrong: 'a đứng trước âm phụ âm.', explain: 'umbrella mở đầu bằng nguyên âm.',
    }),
    Q({
      qid: 'q2', prompt: 'There are ___ students today.',
      options: ['much', 'many', 'little', 'less'], picked: 1, picked_text: 'many',
      answer: 1, answer_text: 'many', is_correct: true,
      why_wrong: null, explain: 'many dùng với danh từ đếm được số nhiều.',
    }),
  ];
  const html = renderReport(data(qs), {
    learner: true,
    verdict: { passed: true, pct: 82 },
  });

  test('kết quả đạt dẫn thẳng tới việc học, không dẫn bằng dải thống kê trục', () => {
    assert.match(html, /Đã đạt — giờ hãy hiểu rõ từng câu/);
    assert.match(html, /Xem lại toàn bộ bài làm/);
    assert.match(html, /82%/);
    assert.doesNotMatch(html, /class="cr-axes"/);
    assert.doesNotMatch(html, /class="cr-strip"/);
  });

  test('mặc định dựng đủ toàn bộ bài theo thứ tự câu', () => {
    assert.equal((html.match(/class="cr-review-q"/g) || []).length, 2);
    assert.ok(html.indexOf('She bought') < html.indexOf('There are'));
    assert.match(html, /Câu 1/);
    assert.match(html, /Câu 2/);
  });

  test('câu sai có đủ lựa chọn, đáp án chuẩn, bẫy và lời giải', () => {
    for (const option of ['a', 'an', 'the', '—']) assert.match(html, new RegExp(`>${option}<`));
    assert.match(html, /data-state="picked-wrong"/);
    assert.match(html, /data-state="correct"/);
    assert.match(html, /Bạn chọn/);
    assert.match(html, /Đáp án đúng/);
    assert.match(html, /Vì sao bạn dễ nhầm ở đây/);
    assert.match(html, /umbrella mở đầu bằng nguyên âm/);
  });

  test('câu đúng vẫn có lời giải để củng cố', () => {
    assert.match(html, /data-state="picked-correct"/);
    assert.match(html, /Bạn chọn · Đúng/);
    assert.match(html, /many dùng với danh từ đếm được số nhiều/);
  });

  test('bộ lọc có trạng thái truy cập được và số lượng đúng', () => {
    assert.match(html, /data-cr-filter="all" aria-pressed="true">Tất cả <span>2<\/span>/);
    assert.match(html, /data-cr-filter="wrong" aria-pressed="false">Câu sai <span>1<\/span>/);
    assert.match(html, /data-cr-filter="correct" aria-pressed="false">Câu đúng <span>1<\/span>/);
  });

  test('mặt giáo viên vẫn giữ báo cáo theo trục hiện hành', () => {
    const admin = renderReport(data(qs));
    assert.match(admin, /class="cr-axes"/);
    assert.doesNotMatch(admin, /class="cr-review-list"/);
  });

  test('response fail-open không được đọc thành đã đạt khi verdict hiện tại chưa đạt', () => {
    const unlocked = data(qs);
    unlocked.summary = { latest_pct: 70, latest_action: 'retake', pass_pct: 80 };
    const failed = renderReport(unlocked, {
      learner: true,
      verdict: { passed: false, pct: 70 },
    });
    assert.match(failed, /class="cr-axes"/);
    assert.doesNotMatch(failed, /Đã đạt — giờ hãy hiểu rõ từng câu/);
    assert.doesNotMatch(failed, /Kết quả đạt/);
  });

  test('chế độ chỉ xem dùng điểm mastery mới nhất khi không còn verdict trong bộ nhớ', () => {
    const d = data(qs);
    d.summary = { latest_pct: 85, latest_action: 'passed', pass_pct: 80 };
    const review = renderReport(d, { learner: true });
    assert.match(review, /85%/);
    assert.match(review, /Đã đạt — giờ hãy hiểu rõ từng câu/);
  });
});

describe('con số', () => {
  test('rời máy CHỈ hiện khi có', () => {
    // Một dòng "rời máy 0 giây" là nhiễu.
    const no = renderReport(data([Q()], { idle_sec: 0 }));
    assert.ok(!/rời máy/.test(no));
    const yes = renderReport(data([Q()], { idle_sec: 600 }));
    assert.match(yes, /rời máy/);
  });

  test('chưa có câu nào thì nói ra, không vẽ bảng rỗng', () => {
    assert.match(renderReport({ questions: [], totals: {} }), /Chưa có câu nào được chấm/);
  });

  // PC-J373: bài một lượt hết giờ ở 15/300 — mẫu số là cả bank, đúng như điểm.
  test('đúng lượt đầu chia cho baseline_total khi backend gửi', () => {
    const qs = Array.from({ length: 15 }, (_, i) => Q({ qid: `q${i}`, is_correct: true }));
    const html = renderReport({ ...data(qs), summary: {
      completion_mode: 'single_attempt', baseline_quiz_pct: 5, baseline_total: 300 } });
    assert.match(html, /trắc nghiệm lượt đầu<\/span><b>5%/);
    assert.match(html, /đúng lượt đầu<\/span><b>15\/300/);
  });

  test('backend cũ thiếu baseline_total thì giữ correct/answered', () => {
    const qs = [Q({ qid: 'a', is_correct: true }), Q({ qid: 'b', is_correct: false })];
    const html = renderReport({ ...data(qs), summary: { baseline_quiz_pct: 50 } });
    assert.match(html, /đúng lượt đầu<\/span><b>1\/2/);
  });
});

describe('bảng session & revision', () => {
  const history = [
    { number: 1, phase: 'run', pct: 62, session_count: 10,
      next_action: 'retry_full', at: '2026-08-08T01:00:00Z' },
    { number: 2, phase: 'run', pct: 70, session_count: 10,
      next_action: 'retake', at: '2026-08-08T02:00:00Z' },
    { number: 3, phase: 'retake', pct: 80, session_count: 1,
      next_action: 'passed', at: '2026-08-08T03:00:00Z' },
  ];

  test('phân biệt full session và revision, hiện số session thật', () => {
    const html = renderAttemptHistory(history);
    assert.match(html, /Session &amp; revision/);
    assert.match(html, /Buổi đầy đủ/);
    assert.match(html, /Ôn lại/);
    assert.match(html, /data-label="Session">10/);
  });

  test('thời gian theo giờ Việt Nam, khác năm nay thì có năm (mục 1073)', (t) => {
    const zone = process.env.TZ;
    process.env.TZ = 'America/New_York';
    t.after(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
    assert.equal(new Date('2026-12-31T23:30:00+07:00').getHours(), 11);
    const shown = (at, now) => {
      t.mock.method(Date, 'now', () => Date.parse(now));
      const [, copy] = renderAttemptHistory([{ ...history[0], at }]).match(/data-label="Thời gian">(.*?)<\/td>/);
      t.mock.restoreAll();
      return copy;
    };
    const [before, after] = ['2026-12-31T23:40:00+07:00', '2027-01-01T00:10:00+07:00'];
    assert.equal(shown('2026-12-31T23:30:00+07:00', before), '23:30 31/12');
    assert.equal(shown('2026-12-31T23:30:00+07:00', after), '23:30 31/12/2026');
    assert.equal(shown('2027-01-01T00:30:00+07:00', before), '00:30 01/01/2027');
    assert.equal(shown('2027-01-01T00:30:00+07:00', after), '00:30 01/01');
    for (const broken of [null, '', 'không phải ngày']) assert.equal(shown(broken, after), '—');
  });

  test('nói đúng bước tiếp theo của từng lượt', () => {
    const html = renderAttemptHistory(history);
    assert.match(html, /Làm lại toàn bộ/);
    assert.match(html, /Revision ngắn/);
    assert.match(html, /Đã đạt/);
  });

  test('báo cáo vẫn hiện lịch sử khi chưa có chi tiết câu', () => {
    const html = renderReport({ questions: [], totals: {}, history });
    assert.match(html, /cr-history/);
    assert.ok(!/Chưa có câu nào được chấm/.test(html));
  });

  test('báo cáo không có câu quiz vẫn hiện kết luận mastery', () => {
    const html = renderReport({
      questions: [], totals: {}, history,
      summary: { latest_pct: 80, latest_action: 'passed', pass_pct: 75 },
    });
    assert.match(html, /Kết luận gần nhất/);
    assert.match(html, /Đã đạt/);
    assert.match(html, /80% · ngưỡng đạt 75%/);
  });

  test('bài một lượt hiện phần trăm và lời giải nhưng không bịa ngưỡng đạt', () => {
    const payload = data([Q({ is_correct: false })], { answered: 1, correct: 0 });
    payload.summary = {
      completion_mode: 'single_attempt', latest_pct: 42,
      latest_action: 'completed', pass_pct: null,
    };
    const html = renderReport(payload, {
      learner: true,
      verdict: { result_only: true, next_action: 'completed', pct: 42, passed: null },
    });
    assert.match(html, /Đã hoàn thành — xem lại từng câu/);
    assert.match(html, /Kết quả một lượt/);
    assert.match(html, /cr-review-list/);
    assert.doesNotMatch(html, /ngưỡng đạt/);
    assert.doesNotMatch(html, /Đã đạt —/);
  });

  test('lượt chưa đủ phần không bịa phần trăm hay kết luận đã ghi nhận', () => {
    const html = renderAttemptHistory([{
      number: 1, phase: 'run', completed: false, pct: null,
      session_count: 1, next_action: null, at: null,
    }]);
    assert.match(html, /Đang hoàn thành/);
    assert.match(html, /Làm nốt các phần/);
    assert.doesNotMatch(html, /Kết quả"><strong>%/);
    assert.doesNotMatch(html, /Đã ghi nhận/);
  });
});

describe('mực = chỗ cần chú ý (cùng quy ước với bảng Speaking)', () => {
  test('ô SAI tô kín, ô đúng chỉ một nét mảnh', () => {
    assert.match(CSS, /\.cr-strip i\s*\{[^}]*background:\s*var\(--av-border-subtle\)/);
    assert.match(CSS, /\.cr-strip i\[data-ok='0'\]\s*\{\s*background:\s*var\(--av-error\)/);
  });

  test('amber chỉ dùng cho ĐÚNG MỘT con số: số trục cần ôn', () => {
    // Tô nhấn hai chỗ là không tô nhấn chỗ nào.
    // `<= 2` là quá lỏng và chính nó đã để lọt một lần dùng thứ hai (viền "vì
    // sao sai"). Luật là MỘT con số, nên chốt phải đếm đúng một.
    const uses = (CSS.match(/var\(--av-accent\)/g) || []).length;
    assert.equal(uses, 1, `--av-accent dùng ${uses} lần — luật là ĐÚNG MỘT`);
    assert.match(CSS, /\.cr-hero__count b\s*\{[^}]*color:\s*var\(--av-accent\)/);
  });

  test('không có mã màu thô — mọi màu đi qua token', () => {
    assert.equal((CSS.match(/#[0-9a-fA-F]{3,8}\b/g) || []).length, 0);
  });
});

describe('trang bài tập của học viên nói rõ CHƯA HOÀN TẤT', () => {
  const MC = readFileSync(join(HERE, '..', 'public', 'js', 'my-class.js'), 'utf8');
  const MCH = readFileSync(join(HERE, '..', 'public', 'pages', 'my-class.html'), 'utf8');

  test('xong trắc nghiệm mà chưa nộp tự luận là một trạng thái RIÊNG', () => {
    // Không nói ra thì bài nằm im ở "Cần nộp" y như một bài chưa mở — mà em ấy
    // đã làm chín chặng rồi và chỉ còn một bước.
    assert.match(MC, /const awaitingWriting = \(a\) => a\.assignment\.skill === 'course'/);
    assert.match(MC, /!!a\.passed_at && !a\.submitted_at/);
    assert.match(MC, /Chưa hoàn tất — còn phần tự luận/);
  });

  test('chỉ áp cho bài theo buổi', () => {
    // Bài Speaking/Reading không có phần tự luận — thêm nhãn ở đó là nói sai.
    const i = MC.indexOf('const awaitingWriting');
    assert.match(MC.slice(i, i + 200), /skill === 'course'/);
  });

  test('nhãn ấy có kiểu riêng, không màu lỗi và KHÔNG chiếm màu nhấn', () => {
    // Em ấy không làm sai gì cả — tô đỏ là một lời trách. Nhưng cũng không được
    // dùng --av-accent: màu ấy để dành cho ĐÚNG MỘT con số quan trọng nhất trên
    // mỗi màn, và tô nhấn hai chỗ là không tô nhấn chỗ nào.
    const i = MCH.indexOf('.mc-partial');
    // Cắt ĐÚNG một quy tắc CSS (cửa sổ rộng sẽ trùm sang quy tắc kế tiếp), rồi
    // BỎ CHÚ THÍCH — khối này có chữ `--av-accent` nằm trong chính lời chú giải
    // thích vì sao không dùng nó. Bộ quét đọc MÃ, không đọc lời chú.
    const block = MCH.slice(i, MCH.indexOf('}', i) + 1)
      .replace(/\/\*[\s\S]*?\*\//g, '');
    assert.match(block, /var\(--av-warning\)/);
    assert.ok(!/--av-error/.test(block), 'không phải lỗi của em ấy');
    assert.ok(!/--av-accent/.test(block), 'màu nhấn dành cho con số, không cho nhãn');
  });
});

describe('đọc thiếu thì NÓI RA (codex cục bộ 06/08)', () => {
  test('có câu nhưng thiếu → vẫn vẽ, kèm cảnh báo', () => {
    const html = renderReport({ ...data([Q()]), stale: true });
    assert.match(html, /Chưa đọc được đầy đủ bài làm/);
    assert.match(html, /cr-hero/, 'vẫn phải vẽ phần đọc được');
  });

  test('thiếu SẠCH thì KHÔNG được nói "chưa có câu nào được chấm"', () => {
    // Đó là một khẳng định mà lượt đọc hỏng không chứng minh được.
    const html = renderReport({ questions: [], totals: {}, stale: true });
    assert.match(html, /Chưa đọc được đầy đủ bài làm/);
    assert.ok(!/Chưa có câu nào được chấm/.test(html));
  });

  test('đọc đủ mà thật sự chưa làm thì vẫn nói đúng như cũ', () => {
    const html = renderReport({ questions: [], totals: {}, stale: false });
    assert.match(html, /Chưa có câu nào được chấm/);
  });
});

describe('nhãn tự luận không được ĐOÁN (codex cục bộ 06/08)', () => {
  const MC2 = readFileSync(join(HERE, '..', 'public', 'js', 'my-class.js'), 'utf8');

  test('đòi cờ từ máy chủ, không suy từ hai mốc thời gian', () => {
    // Bộ đề KHÔNG có tự luận + một lượt ghi sổ hỏng (best-effort) cũng cho ra
    // đúng hình dạng `passed_at && !submitted_at` — học viên khi ấy đọc thành
    // "còn phần tự luận" cho một phần không tồn tại.
    const i = MC2.indexOf('const awaitingWriting');
    const body = MC2.slice(i, i + 700);
    assert.match(body, /!!a\.writing_expected/);
    assert.match(body, /!!a\.passed_at && !a\.submitted_at/);
  });
});

// ── Hai mức: trục yếu mở luôn, từng câu chờ đạt ───────────────────────────
//
// Em CHƯA đạt mới là em cần biết mình yếu chỗ nào nhất. Nhưng chi tiết từng
// câu phải chờ: kỳ kiểm tra lại bốc mẫu từ chính bộ câu ấy.

describe('bản rút gọn khi chưa đạt', () => {
  const lockedData = {
    locked: true,
    threshold: 75,
    totals: { answered: 4, correct: 1 },
    questions: [
      { item_key: 'chia động từ', is_correct: false },
      { item_key: 'chia động từ', is_correct: false },
      { item_key: 'mạo từ', is_correct: true },
      { item_key: 'mạo từ', is_correct: false },
    ],
  };

  test('vẫn vẽ được trục yếu', () => {
    const html = renderReport(lockedData);
    assert.match(html, /chia động từ/);
    assert.match(html, /Yếu nhất/);
  });

  test('KHÔNG vẽ thẻ câu nào', () => {
    const html = renderReport(lockedData);
    assert.doesNotMatch(html, /class="cr-qs"/,
      'danh sách câu là chỗ đáp án hiện ra');
    assert.doesNotMatch(html, /cr-q__prompt/);
  });

  test('cờ learner không được vượt cổng khi chưa đạt', () => {
    const html = renderReport(lockedData, { learner: true, verdict: { pct: 70 } });
    assert.match(html, /cr-locked/);
    assert.doesNotMatch(html, /cr-review-list/);
    assert.doesNotMatch(html, /Đáp án đúng/);
  });

  test('nói ra ĐIỀU KIỆN mở mức hai', () => {
    // Không nói thì bảng trục trông như đã đầy đủ, và em ấy không biết còn gì.
    const html = renderReport(lockedData);
    assert.match(html, /cr-locked/);
    assert.match(html, /75%/);
  });

  test('đầu trục không bấm được — đừng mời một cú bấm không mở gì', () => {
    assert.match(renderReport(lockedData), /cr-axis__head[^>]*disabled/);
  });

  test('đã đạt thì mọi thứ trở lại như cũ', () => {
    const open = {
      totals: { answered: 2, correct: 1 },
      questions: [
        { item_key: 'mạo từ', is_correct: false, prompt: '___ apple',
          picked: 0, picked_text: 'a', answer: 1, answer_text: 'an',
          why_wrong: 'a đi với phụ âm', explain: 'trước nguyên âm' },
        { item_key: 'mạo từ', is_correct: true, prompt: 'x', picked: 1, answer: 1 },
      ],
    };
    const html = renderReport(open);
    assert.match(html, /class="cr-qs"/);
    assert.match(html, /trước nguyên âm/);
    assert.doesNotMatch(html, /cr-locked/);
    assert.doesNotMatch(html, /cr-axis__head[^>]*disabled/);
  });

  test('D5(b): lượt làm có qid không còn trong bộ trả questions rỗng vẫn giữ kết luận và lịch sử không crash', () => {
    const retiredOnly = {
      stale: false,
      locked: false,
      questions: [],
      totals: { answered: 0, correct: 0, median_sec: null, active_sec: 0, idle_sec: 0, bank_title: 'C1-B01' },
      summary: {
        completion_mode: 'mastery',
        pass_pct: 75,
        latest_pct: 85,
        latest_action: 'passed',
        baseline_quiz_pct: null,
      },
      history: [
        { number: 1, phase: 'run', session_count: 1, pct: 85, next_action: 'passed', at: '2026-08-12T02:00:00Z' },
      ],
    };
    const html = renderReport(retiredOnly, { learner: true });
    assert.match(html, /cr-decision/);
    assert.match(html, /85%/);
    assert.match(html, /Hành trình học/);
    assert.doesNotMatch(html, /cr-review-list/);
    assert.doesNotMatch(html, /Chưa có câu nào được chấm/);

    const lockedEmpty = renderReport({ ...retiredOnly, locked: true, threshold: 75, summary: { latest_pct: 60, latest_action: 'retake', pass_pct: 75 } }, { learner: true });
    assert.match(lockedEmpty, /cr-decision/);
    assert.match(lockedEmpty, /60%/);
    assert.doesNotMatch(lockedEmpty, /cr-review-list/);
  });

  test('K-D52-S052: mặt học viên gắn link Grammar Wiki & quiz cho trục yếu, kể cả khi bị khoá đáp án', () => {
    const html = renderReport(lockedData, {
      learner: true,
      verdict: { pct: 25, passed: false },
    });
    assert.match(html, /href="\/grammar\/search\?q=chia%20%C4%91%E1%BB%99ng%20t%E1%BB%AB"/);
    assert.match(html, /href="\/grammar\/exercises"/);
    assert.doesNotMatch(renderReport(lockedData), /cr-axis__actions/);

    const passedWithMistake = renderReport(data([
      Q({ is_correct: false }),
      Q({ is_correct: true, picked: 0, picked_text: 'A' }),
    ]), { learner: true, verdict: { passed: true, pct: 50 } });
    assert.match(passedWithMistake, /cr-review-next/);
    assert.match(passedWithMistake, /href="\/grammar"/);
    assert.match(passedWithMistake, /href="\/grammar\/exercises"/);
  });
});
