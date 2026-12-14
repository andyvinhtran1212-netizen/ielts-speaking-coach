// Bản Next của trang chủ phải cho ĐÚNG cùng kết quả với bản legacy.
//
// VÌ SAO KHÔNG CHỈ TEST BẢN MỚI: hai bản render cùng một trang cho cùng một
// người dùng, và cổng parity G1 so CHỮ trên màn hình. Một khác biệt trong
// formatter — '6.5' vs '6.50', 'Hôm qua' vs '1 ngày trước' — là parity gãy.
// Nên bộ ca dưới đây chạy QUA CẢ HAI: `lib/home-metrics.mjs` (Next) và
// `public/js/home.js` (legacy, nạp qua `window.__home`).
//
// Đây là "test ĐƯỜNG, đừng test HÀM": ghim riêng bản mới thì hai bản vẫn trôi
// khỏi nhau mà test vẫn xanh.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import * as next from '../lib/home-metrics.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Nạp IIFE legacy trong sandbox và lấy ra mặt test `window.__home`. */
function loadLegacy() {
  const win = {};
  const ctx = vm.createContext({
    window: win,
    document: {
      // IIFE chỉ gắn listener lúc nạp; các hàm thuần không chạm DOM.
      readyState: 'complete',
      addEventListener() {},
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    setTimeout() {},
    console,
  });
  vm.runInContext(readFileSync(join(ROOT, 'public/js/home.js'), 'utf8'), ctx);
  assert.ok(win.__home, 'legacy home.js phải phơi window.__home');
  return win.__home;
}

const legacy = loadLegacy();

// `vm` tạo realm riêng nên object legacy có prototype KHÁC — `deepStrictEqual`
// sẽ đỏ dù nội dung trùng hệt. Chuẩn hoá về plain object trước khi so.
const plain = (o) => JSON.parse(JSON.stringify(o));

// ── Hai bản, cùng bộ ca ────────────────────────────────────────────────────
const IMPLS = [
  ['Next  (lib/home-metrics.mjs)', next],
  ['legacy (public/js/home.js)', legacy],
];

for (const [label, impl] of IMPLS) {
  test(`${label} — formatRelativeTime`, () => {
    const f = impl.formatRelativeTime;
    assert.equal(f(null), 'Chưa có hoạt động');
    assert.equal(f(''), 'Chưa có hoạt động');
    assert.equal(f('not-a-date'), 'Chưa có hoạt động');

    const day = 86400_000;
    const ago = (ms) => new Date(Date.now() - ms).toISOString();
    assert.equal(f(ago(0)), 'Hôm nay');
    // +2h để không rơi qua mốc ngày khi test chạy sát nửa đêm.
    assert.equal(f(ago(day + 2 * 3600_000)), 'Hôm qua');
    assert.equal(f(ago(3 * day + 2 * 3600_000)), '3 ngày trước');
    assert.equal(f(ago(14 * day + 2 * 3600_000)), '2 tuần trước');
    assert.equal(f(ago(60 * day + 2 * 3600_000)), '2 tháng trước');
    assert.equal(f(ago(400 * day)), '1 năm trước');
    // Mốc ở TƯƠNG LAI (lệch giờ máy khách) → 'Hôm nay', không phải số âm.
    assert.equal(f(new Date(Date.now() + day).toISOString()), 'Hôm nay');
  });

  test(`${label} — METRIC_FORMATTERS`, () => {
    const M = impl.METRIC_FORMATTERS;

    const w = M.writing({ last_band: 6.5, essays_count: 3, essays_in_progress: 1 });
    assert.equal(w.primary.value, '6.5');
    assert.equal(w.primary.unit, 'band');
    assert.match(w.sub, /3 bài đã nộp/);
    assert.match(w.sub, /href="\/writing\/dashboard\?tab=essays&amp;filter=pending"[^>]*>.*1 đang chờ<\/a>/);
    assert.doesNotMatch(w.sub, /mới/);
    const wNew = M.writing({ last_band: 7.0, essays_count: 4, essays_in_progress: 1, new_feedback_count: 2 });
    assert.match(wNew.sub, /4 bài đã nộp/);
    assert.match(wNew.sub, /2 mới/);
    assert.match(wNew.sub, /href="\/writing\/dashboard\?tab=essays&amp;filter=pending"[^>]*>.*1 đang chờ<\/a>/);
    const wNoPending = M.writing({ last_band: 7.0, essays_count: 2, essays_in_progress: 0 });
    assert.equal(wNoPending.sub, '2 bài đã nộp');
    assert.deepEqual(plain(M.writing({})), { primary: { value: '—', unit: 'band' }, sub: 'Chưa có bài nào' });

    const s = M.speaking({ last_band: 6.0, sessions_count: 12 });
    assert.equal(s.primary.value, '6.0');
    assert.equal(s.sub, '12 buổi đã luyện');
    assert.equal(M.speaking({}).sub, 'Chưa luyện buổi nào');

    assert.deepEqual(plain(M.grammar({ lessons_viewed: 7, catalogue_total: 137 })),
      { primary: { value: '7', unit: 'bài đã xem' }, sub: 'Trong thư viện 137 bài' });
    assert.equal(M.grammar({ catalogue_total: 137 }).sub, 'Khám phá 137 bài học ngữ pháp');
    assert.equal(M.grammar({ lessons_viewed: 7 }).sub, 'Xem lại các bài đã mở');
    assert.equal(M.grammar({}).sub, 'Khám phá bài học ngữ pháp');

    // Ví + Quick-Check: dòng phụ phải gọi ĐÚNG nguồn con số (PR #876).
    assert.match(M.vocabulary({ words_learned: 42, flashcards_due: 5 }).sub, /5 thẻ đến hạn/);
    assert.equal(M.vocabulary({ words_learned: 10, wallet_words: 10 }).sub, 'Wallet từ vựng cá nhân');
    assert.equal(M.vocabulary({ words_learned: 136, quiz_words_mastered: 136 }).sub, 'Đã thuộc qua Quick-Check');
    assert.equal(M.vocabulary({ words_learned: 5, wallet_words: 2, quiz_words_mastered: 3 }).sub,
      'Wallet cá nhân + Quick-Check');
    assert.equal(M.vocabulary({}).sub, 'Bắt đầu lưu từ mới');

    // G02-T04 (FR-02-003): a band only when the backend says enough full tests
    // carry one; never a band number while band_ready is false.
    assert.deepEqual(plain(M.reading({ last_band: 7, band_ready: true, banded_tests_count: 1, attempts_count: 3 })),
      { primary: { value: '7.0', unit: 'band' }, sub: 'Ước lượng từ đề đủ 40 câu gần nhất · không phải điểm thi' });
    assert.deepEqual(plain(M.reading({ last_band: 7, band_ready: false, attempts_count: 3 })),
      { primary: { value: '3', unit: 'bài' }, sub: 'Chưa đủ bài để ước lượng band' });
    assert.equal(M.reading({ last_band: 7 }).primary.unit, 'bài', 'a payload without band_ready never shows a band');
    assert.deepEqual(plain(M.reading({})),
      { primary: { value: '0', unit: 'bài' }, sub: 'Luyện đọc với bài kiểm tra IELTS thực tế' });

    assert.deepEqual(plain(M.listening({})),
      { primary: { value: '0', unit: 'bài' }, sub: 'Luyện nghe với dictation và comprehension' });
    // 1 full test + 6 exercises: the 7 must not sit next to a band.
    assert.deepEqual(plain(M.listening({ last_band: 5.5, band_ready: true, banded_tests_count: 1, attempts_count: 7 })),
      { primary: { value: '5.5', unit: 'band' }, sub: 'Ước lượng từ đề đủ 40 câu gần nhất · không phải điểm thi' });
    assert.deepEqual(plain(M.listening({ attempts_count: 4, banded_tests_count: 0, band_ready: false })),
      { primary: { value: '4', unit: 'bài' }, sub: 'Chưa đủ bài để ước lượng band' });
    // Ready, but the latest test was a mini test (no band): count, not a fake "not enough".
    assert.deepEqual(plain(M.listening({ last_band: null, band_ready: true, banded_tests_count: 2, attempts_count: 5 })),
      { primary: { value: '5', unit: 'bài' }, sub: '2 đề đủ 40 câu đã làm' });
  });
}

// ── Chốt chặn thật: hai bản phải TRÙNG trên cùng đầu vào ────────────────────
test('hai bản cho kết quả TRÙNG KHỚP trên mọi ca', () => {
  const CASES = {
    writing: [
      {},
      { last_band: 6.5, essays_count: 3, essays_in_progress: 1 },
      { last_band: 7.0, essays_count: 4, essays_in_progress: 1, new_feedback_count: 2 },
      { new_feedback_count: 1 },
      { essays_count: 2 },
    ],
    speaking: [{}, { last_band: 7.5, sessions_count: 1 }],
    grammar: [{}, { lessons_viewed: 0 }, { lessons_viewed: 99 },
      { catalogue_total: 137 }, { lessons_viewed: 7, catalogue_total: 137 }],
    vocabulary: [{}, { words_learned: 42, flashcards_due: 5 },
      { words_learned: 3, wallet_words: 3 }, { words_learned: 9, quiz_words_mastered: 9 },
      { words_learned: 9, wallet_words: 4, quiz_words_mastered: 5 }],
    reading: [{}, { last_band: 6, attempts_count: 2 }, { last_band: 6, attempts_count: 2, band_ready: true, banded_tests_count: 1 }],
    listening: [{}, { attempts_count: 4 }, { last_band: 5.5, attempts_count: 4 },
      { last_band: 5.5, attempts_count: 7, band_ready: true, banded_tests_count: 1 },
      { last_band: null, attempts_count: 5, band_ready: true, banded_tests_count: 2 }],
  };
  for (const [skill, cases] of Object.entries(CASES)) {
    for (const c of cases) {
      assert.deepEqual(
        plain(next.METRIC_FORMATTERS[skill](c)),
        plain(legacy.METRIC_FORMATTERS[skill](c)),
        `${skill} lệch nhau với đầu vào ${JSON.stringify(c)}`,
      );
    }
  }
});

test('thứ tự kỹ năng và metadata trùng nhau', () => {
  // Legacy không phơi SKILLS_ORDER/SKILL_META ra `window.__home`, nên đọc thẳng
  // mã nguồn: thứ tự thẻ trên trang là thứ tự người dùng NHÌN THẤY, lệch là
  // parity gãy dù từng thẻ đều đúng.
  const src = readFileSync(join(ROOT, 'public/js/home.js'), 'utf8');
  const order = /const SKILLS_ORDER = \[([^\]]+)\]/.exec(src)[1]
    .split(',').map((x) => x.trim().replace(/^'|'$/g, '')).filter(Boolean);
  assert.deepEqual([...next.SKILLS_ORDER], order);

  for (const id of order) {
    const re = new RegExp(`${id}:\\s*\\{[^}]*?name:\\s*'([^']+)'`, 's');
    const m = re.exec(src);
    assert.ok(m, `không đọc được name của ${id} trong home.js`);
    assert.equal(next.SKILL_META[id].name, m[1], `${id}: tên kỹ năng lệch`);
  }
});

// G02-T05 (FR-02-004): the Home mock tile shows an Overall only with enough
// banded skills. Next-only — the legacy tile script is not deployed.
test('mockOverallReady — Overall only once enough skills are banded', () => {
  const f = next.mockOverallReady;
  assert.equal(f({ overall: 9, banded_skill_count: 1, overall_min_skills: 4 }), false);
  assert.equal(f({ overall: 6.5, banded_skill_count: 4, overall_min_skills: 4 }), true);
  assert.equal(f({ overall: 6.5, banded_skill_count: 3, overall_min_skills: 3 }), true);
  assert.equal(f({ overall: null, banded_skill_count: 4, overall_min_skills: 4 }), false);
  assert.equal(f({ overall: 6.5 }), false, 'a payload without the count never shows an Overall');
  assert.equal(f({ overall: 6.5, banded_skill_count: 4 }), true, 'threshold defaults to four');
  assert.equal(f(null), false);
});

test('latestReleasedOverall — selects newest by released_at and requires backend readiness', () => {
  const f = next.latestReleasedOverall;
  assert.equal(f(null), null);
  assert.equal(f([]), null);
  assert.equal(f([{ sitting_id: 's0', released: true, overall: 6.5, banded_skill_count: 3, overall_min_skills: 4, released_at: '2026-12-10T10:00:00Z' }]), null);
  assert.equal(f([{ sitting_id: 's1', released: false, overall: 6.5, banded_skill_count: 4, overall_min_skills: 4, released_at: '2026-12-10T10:00:00Z' }]), null);

  const picked = f([
    { sitting_id: 'created-later-released-earlier', title: 'Đề B', released: true, overall: 6.0, banded_skill_count: 4, overall_min_skills: 4, released_at: '2026-12-08T10:00:00Z' },
    { sitting_id: 'created-earlier-released-later', title: 'Đề A', released: true, overall: 7.0, banded_skill_count: 4, overall_min_skills: 4, released_at: '2026-12-10T10:00:00Z' },
    { sitting_id: 'newer-but-incomplete', title: 'Đề C', released: true, overall: 8.0, banded_skill_count: 2, overall_min_skills: 4, released_at: '2026-12-11T10:00:00Z' },
  ]);
  assert.equal(picked?.sitting_id, 'created-earlier-released-later');
  assert.equal(picked?.overall, 7.0);
});

test('K-D52-S067: countOpenSkills & openSkillsLabel map API permissions (Writing + 3 Speaking modes) and coming_soon', () => {
  const fullPerms = {
    writing: true,
    speaking_practice_single: true,
    speaking_practice_part: true,
    speaking_practice_full: true,
    is_admin_override: false,
  };
  assert.equal(next.countOpenSkills({}, fullPerms), 6);
  assert.equal(next.countOpenSkills({}, { ...fullPerms, writing: false }), 5);
  assert.equal(
    next.countOpenSkills({}, {
      ...fullPerms,
      speaking_practice_single: false,
      speaking_practice_part: false,
      speaking_practice_full: false,
    }),
    5,
    'Speaking is excluded when all three speaking modes are denied',
  );
  assert.equal(
    next.countOpenSkills({}, {
      ...fullPerms,
      speaking_practice_single: false,
      speaking_practice_part: true,
      speaking_practice_full: false,
    }),
    6,
    'Speaking counts as 1 skill when at least one mode is granted',
  );
  assert.equal(
    next.countOpenSkills(
      { reading: { status: 'coming_soon' }, listening: { status: 'coming_soon' } },
      {
        writing: false,
        speaking_practice_single: false,
        speaking_practice_part: false,
        speaking_practice_full: false,
        is_admin_override: false,
      },
    ),
    2,
  );
  assert.equal(
    next.countOpenSkills({}, {
      writing: false,
      speaking_practice_single: false,
      speaking_practice_part: false,
      speaking_practice_full: false,
      is_admin_override: true,
    }),
    6,
  );
  assert.equal(next.countOpenSkills({}, null), 6);
  assert.equal(next.openSkillsLabel(5, true), '5 kỹ năng đang mở');
  assert.equal(next.openSkillsLabel(6, true), '6 kỹ năng đang mở');
  assert.equal(next.openSkillsLabel(5, false), '5 kỹ năng');
});

for (const [label, impl] of IMPLS) {
  test(`${label} — readOnboardingTopic & withoutFirstTopicUrl (K-D52-S017 / D-103)`, () => {
    // D-103 (ONBOARDING-PROMISE-COPY-1): banner copy points to /speaking without
    // claiming the topic is pre-loaded or ready inside /speaking.
    const workTopic = plain(impl.readOnboardingTopic('?first_topic=work'));
    assert.deepEqual(workTopic, {
      key: 'work',
      label: 'Công việc & Nghề nghiệp',
      title: 'Chủ đề mở đầu bạn đã chọn',
      body: 'Vào Speaking và chọn một đề thuộc chủ đề Công việc & Nghề nghiệp để bắt đầu buổi đầu tiên.',
      ctaLabel: 'Vào luyện Speaking →',
      href: '/speaking',
    });
    assert.equal(workTopic.body.includes(workTopic.label), true);
    const techTopic = plain(impl.readOnboardingTopic('?utm=1&first_topic=%20Technology%20'));
    assert.equal(techTopic.key, 'technology');
    assert.equal(techTopic.body.includes(techTopic.label), true);
    const eduTopic = plain(impl.readOnboardingTopic('?first_topic=education'));
    assert.equal(eduTopic.label, 'Giáo dục & Học tập');
    assert.equal(eduTopic.body.includes(eduTopic.label), true);
    for (const bad of ['', '?foo=bar', '?first_topic=', '?first_topic=other', '?first_topic=%E0%A4%A', '?first_topic=<script>']) {
      assert.equal(impl.readOnboardingTopic(bad), null, `reject ${bad}`);
    }
    assert.equal(impl.withoutFirstTopicUrl('/home', '?first_topic=work', ''), '/home');
    assert.equal(impl.withoutFirstTopicUrl('/home', '?foo=1&first_topic=work&bar=2', '#sec'), '/home?foo=1&bar=2#sec');
    assert.equal(impl.withoutFirstTopicUrl('//evil.example', '?first_topic=work', 'javascript:alert(1)'), '/home');
  });
}
