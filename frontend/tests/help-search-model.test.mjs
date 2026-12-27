// LEARNERCORE-0063 FR-062: /help search is case- and accent-insensitive over
// question and answer; the six groups are fixed.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { HELP_GROUPS } from '../lib/help-faq.mjs';
import { filterHelp, foldVietnamese } from '../lib/help-search-model.mjs';

describe('help search model', () => {
  test('folds case, accents and đ', () => {
    assert.equal(foldVietnamese('  Học   PHÍ  '), 'hoc phi');
    assert.equal(foldVietnamese('Đăng ký'), 'dang ky');
    assert.equal(foldVietnamese(null), '');
  });

  test('"hoc phi" finds "Học phí" in an answer', () => {
    const { groups, hits, searching } = filterHelp(HELP_GROUPS, 'hoc phi');
    assert.equal(searching, true);
    assert.ok(hits >= 1);
    assert.ok(groups.some((g) => g.items.some((it) => it.a.includes('học phí'))));
  });

  test('matches the question too, and drops groups with no match', () => {
    const { groups } = filterHelp(HELP_GROUPS, 'MICRO');
    assert.deepEqual(groups.map((g) => g.id), ['ky-thuat']);
  });

  test('no match → zero hits; empty query → every group whole', () => {
    assert.deepEqual(filterHelp(HELP_GROUPS, 'zzqx').hits, 0);
    const all = filterHelp(HELP_GROUPS, '   ');
    assert.equal(all.searching, false);
    assert.equal(all.groups.length, HELP_GROUPS.length);
  });

  test('six fixed groups, unique ids, no placeholder copy, internal links only', () => {
    assert.equal(HELP_GROUPS.length, 6);
    const ids = HELP_GROUPS.flatMap((g) => g.items.map((it) => it.id));
    assert.equal(new Set(ids).size, ids.length);
    for (const item of HELP_GROUPS.flatMap((g) => g.items)) {
      assert.doesNotMatch(`${item.q} ${item.a}`, /XXX|\.dc\.html/, item.id);
      if (item.href) assert.match(item.href, /^\/[a-z]/, item.id);
      assert.equal(Boolean(item.href), Boolean(item.link), `${item.id}: link label and href go together`);
    }
  });

  test('mot-luot-la-gi states per-course skill scope instead of one global pool (D-101)', () => {
    const item = HELP_GROUPS.flatMap((g) => g.items).find((it) => it.id === 'mot-luot-la-gi');
    assert.ok(item);
    assert.match(item.a, /Lượt của khoá nào chỉ dùng cho kỹ năng có trong khoá đó; khoá có cả Writing và Speaking thì hai kỹ năng dùng chung\./);
    assert.doesNotMatch(item.a, /Writing và Speaking dùng chung một kho lượt/);
  });

  test('nhap-ma-kich-hoat explains first-login activation without stale Account link', () => {
    const item = HELP_GROUPS.flatMap((g) => g.items).find((it) => it.id === 'nhap-ma-kich-hoat');
    assert.ok(item);
    assert.equal(item.a.includes('Menu tài khoản'), false);
    assert.equal(item.a.includes('lần đăng nhập đầu tiên'), true);
    assert.equal(item.a.includes('nhắn giáo viên'), true);
    assert.equal(item.href, undefined);
    assert.equal(item.link, undefined);
  });

  const byId = (id) => HELP_GROUPS.flatMap((g) => g.items).find((it) => it.id === id);

  test('het-luot defers credit expiry to the course page, no fixed day count (HELP-CREDIT-EXPIRY-COPY-1)', () => {
    const item = byId('het-luot');
    assert.ok(item);
    assert.match(item.a, /hết hiệu lực theo hạn dùng lượt ghi ở trang khoá \(không muộn hơn ngày khoá hết hạn\)/);
    assert.doesNotMatch(item.a, /hết hiệu lực khi khoá hết hạn/);
    assert.doesNotMatch(item.a, /\d+\s*ngày/);
    assert.match(item.a, /Học viên lớp offline: liên hệ giáo viên/);
    const { groups } = filterHelp(HELP_GROUPS, 'hết lượt');
    assert.ok(groups.some((g) => g.items.some((it) => it.id === 'het-luot')));
  });

  test('dang-ky-khoa-online matches the real order page: no VietQR, no email promise (HELP-BUYER-FAQ-1)', () => {
    const item = byId('dang-ky-khoa-online');
    assert.ok(item);
    assert.doesNotMatch(item.a, /VietQR/);
    assert.doesNotMatch(item.a, /email khi khoá mở/);
    assert.match(item.a, /số tài khoản, số tiền và mã đơn hiện trên trang đơn \(mỗi dòng có nút Sao chép\)/);
    // Review on #3375: Today does not always show a newly opened course, so the
    // order page is the one place promised to show it.
    assert.match(item.a, /trang đơn hiện khoá đã mở khi admin xác nhận xong/);
    assert.doesNotMatch(item.a, /Hôm nay/);
    assert.equal(item.href, '/courses');
  });

  test('chon-khoa-theo-trinh-do points to /courses with no band promise (HELP-BUYER-FAQ-1)', () => {
    const group = HELP_GROUPS.find((g) => g.id === 'khoa-hoc');
    const ids = group.items.map((it) => it.id);
    assert.equal(ids.indexOf('chon-khoa-theo-trinh-do'), ids.indexOf('dang-ky-khoa-online') + 1);
    const item = byId('chon-khoa-theo-trinh-do');
    assert.equal(item.q, 'Khoá nào hợp với trình độ của tôi?');
    assert.equal(item.href, '/courses');
    assert.match(item.a, /mục tiêu/);
    assert.doesNotMatch(item.a, /Trình độ đầu ra|trình độ đầu ra/);
    assert.doesNotMatch(item.a, /\b[4-9](\.[05])?\b/);
    assert.doesNotMatch(item.a, /cam kết|đảm bảo/i);
    const { groups } = filterHelp(HELP_GROUPS, 'trình độ');
    assert.ok(groups.some((g) => g.items.some((it) => it.id === 'chon-khoa-theo-trinh-do')));
  });

  test('hoc-vien-lop-co-can-mua tells class learners no purchase is needed, no discount (HELP-CLASS-NO-PURCHASE-1)', () => {
    const group = HELP_GROUPS.find((g) => g.id === 'khoa-hoc');
    const item = group.items.find((it) => it.id === 'hoc-vien-lop-co-can-mua');
    assert.ok(item);
    assert.equal(item.q, 'Tôi học lớp của Aver, có cần mua khoá online không?');
    assert.equal(item.a, 'Học viên lớp học bằng mã lớp, không cần đăng ký khoá online; muốn học thêm khoá online thì đăng ký như mọi người.');
    assert.doesNotMatch(`${item.q} ${item.a}`, /ưu đãi|giảm/i);
    const { groups } = filterHelp(HELP_GROUPS, 'mã lớp');
    assert.ok(groups.some((g) => g.items.some((it) => it.id === 'hoc-vien-lop-co-can-mua')));
  });
});

describe('HELP-FAQ-SENTENCE-FREE-1 (D-346): sentence-lab grading costs no credit', () => {
  const group = HELP_GROUPS.find((g) => g.id === 'luot-cham');
  const ids = group.items.map((it) => it.id);

  test('item sits right after "mot-luot-la-gi" with Andy\'s exact wording', () => {
    assert.equal(ids[ids.indexOf('mot-luot-la-gi') + 1], 'cham-cau-khoa-viet-cau');
    const item = group.items.find((it) => it.id === 'cham-cau-khoa-viet-cau');
    assert.equal(item.q, 'Chấm câu trong khoá luyện viết câu có trừ lượt không?');
    assert.equal(
      item.a,
      'Chấm câu trong khoá luyện viết câu không trừ lượt chấm AI; mỗi người có giới hạn số lần chấm mỗi ngày.',
    );
  });

  test('ids are unique across the whole FAQ', () => {
    const all = HELP_GROUPS.flatMap((g) => g.items.map((it) => it.id));
    assert.equal(new Set(all).size, all.length);
  });

  test('searching "viết câu" finds it', () => {
    const { groups } = filterHelp(HELP_GROUPS, 'viết câu');
    assert.ok(groups.some((g) => g.items.some((it) => it.id === 'cham-cau-khoa-viet-cau')));
  });
});

describe('HELP-FAQ-REFUND-RENEW-1 (D-316, wording 19/12): course expiry answer', () => {
  const group = HELP_GROUPS.find((g) => g.id === 'khoa-hoc');

  test('"het-han-gia-han" keeps the approved wording', () => {
    // HELP-BUYER-RULES-COPY-1 (D-367) puts three buyer rules after it, so it is
    // found by id rather than as the last item of the group.
    const item = group.items.find((it) => it.id === 'het-han-gia-han');
    assert.ok(item);
    assert.equal(item.q, 'Khoá hết hạn thì sao? Đăng ký lại ở đâu?');
    assert.equal(
      item.a,
      'Khi khoá hết hạn, bạn cần đăng ký lại để học tiếp bài trong lộ trình; tiến độ của bạn được giữ. Vào trang của khoá: nếu có nút "Đăng ký lại", bấm và chuyển khoản như lần đầu, khoá mở lại thì bạn học tiếp từ bài đang dở. Nếu không có nút này thì khoá chưa nhận đăng ký lại; đừng chuyển khoản khi chưa tạo được đơn. Nếu không đăng ký lại thì số lượt chấm AI còn lại hết hiệu lực.',
    );
    // A closed or paused course shows no "Đăng ký lại" button, so the answer
    // must tell the learner not to transfer before an order exists.
    assert.match(item.a, /Nếu không có nút này thì khoá chưa nhận đăng ký lại; đừng chuyển khoản khi chưa tạo được đơn\./);
    // No /courses link: it 404s while AVER_PUBLIC_COMMERCE is off (item 333 adds the gated link).
    assert.equal(item.href, undefined);
    assert.equal(item.link, undefined);
  });

  for (const query of ['hết hạn', 'đăng ký lại']) {
    test(`searching "${query}" finds it`, () => {
      const { groups } = filterHelp(HELP_GROUPS, query);
      assert.ok(groups.some((g) => g.items.some((it) => it.id === 'het-han-gia-han')));
    });
  }

  test('"hết lượt" still finds the credit-expiry answer', () => {
    const { groups } = filterHelp(HELP_GROUPS, 'hết lượt');
    assert.ok(groups.some((g) => g.items.some((it) => it.id === 'het-luot')));
  });
});

describe('HELP-BUYER-RULES-COPY-1 (D-367, Andy 20/12 09:27 VN): three buyer rules', () => {
  const group = HELP_GROUPS.find((g) => g.id === 'khoa-hoc');
  const ids = group.items.map((it) => it.id);
  const byId = (id) => group.items.find((it) => it.id === id);

  test('the three items follow "het-han-gia-han" in order', () => {
    const at = ids.indexOf('het-han-gia-han');
    assert.ok(at >= 0);
    assert.deepEqual(ids.slice(at + 1, at + 4), ['gia-han-co-ly-do', 'doi-khoa', 'chuyen-nhuong']);
  });

  test('answers are Andy\'s wording, letter for letter', () => {
    assert.equal(
      byId('gia-han-co-ly-do').a,
      'Khoá không tự tạm dừng. Nếu bạn ốm, đi thi hoặc bận việc gia đình, hãy nhắn cho chúng tôi, tốt nhất trước ngày hết hạn; mỗi khoá được gia hạn một lần, tối đa 14 ngày.',
    );
    // Second sentence: item 756, awaiting Andy's line before production. Only Terms 4.1 states the 7 days.
    assert.equal(
      byId('doi-khoa').a,
      'Hệ thống không đổi khoá trực tiếp. Khi còn đủ điều kiện hoàn tiền ở Điều 4.1, bạn có thể xin hoàn tiền rồi mua khoá khác. Lượt của khoá cũ không chuyển sang khoá mới.',
    );
    assert.equal(
      byId('chuyen-nhuong').a,
      'Khoá và tài khoản dành cho một người, không chuyển nhượng cho người khác.',
    );
  });

  test('extension links to /contact; course change to the refund article of the Terms', () => {
    assert.equal(byId('gia-han-co-ly-do').href, '/contact');
    assert.equal(byId('gia-han-co-ly-do').link, 'Liên hệ');
    // "Điều 4.1" alone is ambiguous (Privacy also has a 4.1): the link names it.
    assert.equal(byId('doi-khoa').href, '/terms#hoan-tien');
    assert.equal(byId('doi-khoa').link, 'Điều khoản hoàn tiền');
    assert.equal(byId('chuyen-nhuong').href, undefined);
  });

  test('ids stay unique across the whole FAQ', () => {
    const all = HELP_GROUPS.flatMap((g) => g.items.map((it) => it.id));
    assert.equal(new Set(all).size, all.length);
  });

  for (const [query, id] of [['tạm dừng', 'gia-han-co-ly-do'], ['đổi khoá', 'doi-khoa'], ['chuyển nhượng', 'chuyen-nhuong']]) {
    test(`searching "${query}" finds ${id}`, () => {
      const { groups } = filterHelp(HELP_GROUPS, query);
      assert.ok(groups.some((g) => g.items.some((it) => it.id === id)));
    });
  }
});

describe('HELP-FAQ-REFUND-RENEW-1 answer (1) (D-316, after item 279): refund', () => {
  const group = HELP_GROUPS.find((g) => g.id === 'khoa-hoc');

  test('"hoan-tien" follows the three buyer rules (D-367), before "mua-cho-nguoi-khac" (D-322), with the approved wording', () => {
    const ids = group.items.map((it) => it.id);
    assert.deepEqual(ids.slice(-3), ['chuyen-nhuong', 'hoan-tien', 'mua-cho-nguoi-khac']);
    const item = group.items.find((it) => it.id === 'hoan-tien');
    assert.equal(item.q, 'Hoàn tiền thế nào?');
    assert.equal(
      item.a,
      'Trong 7 ngày kể từ ngày đơn được xác nhận, nếu bạn chưa nộp bài Writing hoặc Speaking nào để AI chấm kể từ ngày đó, bạn được hoàn 100% số tiền chúng tôi đã nhận cho đơn. Nếu bạn đăng ký lại khi khoá cũ còn hạn, 7 ngày và điều kiện chưa nộp bài được tính từ ngày kỳ mới bắt đầu. Khoá của lớp offline và khoá mở bằng mã kích hoạt do admin cấp không thuộc chính sách này. Gửi yêu cầu qua trang Liên hệ, ghi mã đơn (AVER-…); đừng gửi số tài khoản trong yêu cầu đầu tiên. Chi tiết xem Điều khoản, mục Hoàn tiền.',
    );
    assert.equal(item.href, '/terms#hoan-tien');
    assert.equal(item.link, 'Đọc mục Hoàn tiền');
  });

  for (const query of ['hoàn tiền', 'hoan tien']) {
    test(`searching "${query}" finds it`, () => {
      const { groups } = filterHelp(HELP_GROUPS, query);
      assert.ok(groups.some((g) => g.items.some((it) => it.id === 'hoan-tien')));
    });
  }

  test('"hết lượt" still finds the credit-expiry answer', () => {
    const { groups } = filterHelp(HELP_GROUPS, 'hết lượt');
    assert.ok(groups.some((g) => g.items.some((it) => it.id === 'het-luot')));
  });
});

describe('BUY-FOR-OTHERS-MINOR-CLASS-1 part A (D-322): registering a course for someone else', () => {
  const group = HELP_GROUPS.find((g) => g.id === 'khoa-hoc');

  test('"mua-cho-nguoi-khac" closes the group with the approved wording and the /courses link', () => {
    const item = group.items.at(-1);
    assert.equal(item.id, 'mua-cho-nguoi-khac');
    assert.equal(item.q, 'Đăng ký khoá cho người khác được không, ví dụ mua cho con hay mua hộ bạn?');
    assert.equal(
      item.a,
      'Khoá được mở trên tài khoản tạo đơn, nên hãy để người học đăng nhập bằng tài khoản của chính họ rồi tạo đơn. Người học gửi hướng dẫn chuyển khoản trên trang đơn cho người trả tiền; ai chuyển cũng được, miễn ghi đúng nội dung là mã đơn. Bạn không tự chuyển khoá sang tài khoản khác được. Nếu lỡ tạo đơn bằng tài khoản khác, hãy liên hệ chúng tôi kèm mã đơn. Khoá học online hiện chỉ dành cho người học từ đủ 18 tuổi trở lên; cha mẹ vẫn có thể chuyển khoản hộ, nhưng đơn phải tạo trên tài khoản của chính người học.',
    );
    assert.equal(item.link, 'Xem các khoá');
    assert.equal(item.href, '/courses');
  });

  // The search is a substring match over q + a, so the phrases a parent types
  // must be in the copy itself; "mua ho" is the unaccented form.
  for (const query of ['mua cho con', 'người khác', 'mua hộ', 'mua ho', '18 tuổi']) {
    test(`searching "${query}" finds it`, () => {
      const { groups } = filterHelp(HELP_GROUPS, query);
      assert.ok(groups.some((g) => g.items.some((it) => it.id === 'mua-cho-nguoi-khac')));
    });
  }

  test('ids stay unique across the whole FAQ', () => {
    const all = HELP_GROUPS.flatMap((g) => g.items.map((it) => it.id));
    assert.equal(new Set(all).size, all.length);
  });
});

describe('HELP-SEARCH-PLAIN-WORDS-1 (D-1160): plain typed words find the answer', () => {
  const found = (query) => filterHelp(HELP_GROUPS, query).groups.flatMap((g) => g.items.map((it) => it.id));

  for (const [query, id] of [
    ['micro không nghe', 'khong-nhan-micro'],
    ['mic không hoạt động', 'khong-nhan-micro'],
    ['không thu âm được', 'khong-nhan-micro'],
    ['gia hạn khoá', 'het-han-gia-han'],
    ['thêm lượt chấm', 'het-luot'],
    ['điểm sai', 'yeu-cau-cham-lai'],
    ['chấm lại bài', 'yeu-cau-cham-lai'],
    ['bao lâu có điểm', 'bai-lop-chua-co-diem'],
    ['mất bài đang viết', 'tu-luu-bai'],
    ['xác nhận đơn', 'da-chuyen-khoan-chua-mo'],
    ['tôi muốn gia hạn', 'het-han-gia-han'],
    ['quên mật khẩu', 'quen-mat-khau'],
    ['không có mã', 'nhap-ma-kich-hoat'],
    ['điểm không đúng', 'yeu-cau-cham-lai'],
    ['lấy lại tiền', 'hoan-tien'],
    ['lay lai tien', 'hoan-tien'],
    ['trả lại tiền', 'hoan-tien'],
    ['tra lai tien', 'hoan-tien'],
    ['lấy lại mật khẩu', 'quen-mat-khau'],
  ]) {
    test(`"${query}" finds ${id}`, () => {
      const ids = found(query);
      assert.ok(ids.includes(id), `got: ${ids.join(', ') || 'nothing'}`);
    });
  }

  test('"không có mã" does not lead to the password answer, nor "điểm không đúng" to the sign-out one', () => {
    assert.ok(!found('không có mã').includes('quen-mat-khau'));
    assert.ok(!found('điểm không đúng').includes('bi-dang-xuat'));
  });

  test('accents do not matter, and an unknown word still finds nothing', () => {
    assert.deepEqual(found('cham lai bai'), found('chấm lại bài'));
    assert.deepEqual(found('zzqx'), []);
  });
});
