/**
 * mock-cockpit-consolidation.test.mjs — một lối vào, nút chuyển đề, tab cấp khoá.
 *
 * The admin met two different layouts depending on how they arrived: the hub
 * linked three mock pages directly, while /pages/admin/mock-tests/ already
 * existed as the cockpit that EMBEDS those same pages. These pin the single
 * door, the de-duplicated chrome, and the two-way convert buttons.
 *
 * Source-sentinels. The retired HTML fixtures stay pinned (ADR-005); the
 * assertions on the deleted `admin-mock-tests.js`, `admin-exam-content.js` and
 * `admin-mock-live.js` now pin their Next owners (LEGACYJS-0075 W2).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pub = (...p) => readFileSync(join(__dirname, '..', 'public', ...p), 'utf8');

const HUB = pub('pages', 'admin', 'index.html');
const app = (...p) => readFileSync(join(__dirname, '..', 'app', ...p), 'utf8');
const COCKPIT = app('(authed-admin)', '(mock-tests)', 'admin', 'mock-tests', 'admin-mock-tests.tsx');
const COCKPIT_MODEL = readFileSync(join(__dirname, '..', 'lib', 'admin-mock-tests-model.mjs'), 'utf8');
const LIBRARY = app('(authed-admin)', '(mock-exams)', 'admin', 'mock-exams', 'exam-content-library.tsx');
const LIVE = app('(authed-admin)', '(mock-live)', 'admin', 'mock-live', 'admin-mock-live.tsx');
const COCKPIT_HTML = pub('pages', 'admin', 'mock-tests', 'index.html');
// LEGACYJS-0075 W4a: admin-embed.js is deleted. The Next owners of the three
// embedded pages read ?embed=1 themselves and drop their own hero/heading.
const EMBEDDED_OWNERS = {
  'mock-exams': app('(authed-admin)', '(mock-exams)', 'admin', 'mock-exams', 'admin-mock-exams.tsx'),
  'mock-live': app('(authed-admin)', '(mock-live)', 'admin', 'mock-live', 'admin-mock-live.tsx'),
  'mock-reviews': app('(authed-admin)', '(mock-reviews)', 'admin', 'mock-reviews', 'admin-mock-reviews.tsx'),
};
const EMBED_PAGES = {
  'mock-live': app('(authed-admin)', '(mock-live)', 'admin', 'mock-live', 'page.tsx'),
  'mock-reviews': app('(authed-admin)', '(mock-reviews)', 'admin', 'mock-reviews', 'page.tsx'),
};

const MOCK_PAGES = ['mock-exams', 'mock-live', 'mock-reviews'];

describe('một lối vào duy nhất', () => {
  test('hub chỉ còn MỘT thẻ, trỏ vào cockpit', () => {
    assert.match(HUB, /href="\/pages\/admin\/mock-tests\/index\.html"/);
    for (const p of MOCK_PAGES) {
      assert.doesNotMatch(HUB, new RegExp(`href="/pages/admin/${p}/index\\.html"`),
        `hub still advertises ${p} as its own door`);
    }
  });

  test('cockpit có đủ 4 tab', () => {
    for (const t of ['manage', 'live', 'review', 'writing']) {
      assert.match(COCKPIT_HTML, new RegExp(`data-tab="${t}"`), t);
      assert.match(COCKPIT, new RegExp(`\\{ id: '${t}', label: `), t);
    }
  });

  test('tab cần chọn đề thì nói ĐÚNG tab đang hỏi', () => {
    // "để duyệt bài thi" on the live-console tab sends the admin looking for
    // the wrong thing.
    assert.match(COCKPIT, /\$\{tab === 'live' \? 'mở phòng thi trực tiếp' : 'duyệt bài thi'\}/);
  });

  test('phòng thi trực tiếp được nhúng KÈM exam_id', () => {
    // A console that opens on somebody else's classroom is worse than one that
    // asks which class you mean.
    assert.match(COCKPIT_MODEL, /return `\/admin\/mock-live\?exam_id=\$\{encodeURIComponent\(id\)\}&embed=1`;/);
  });
});

describe('chrome nhúng — không lộ tiêu đề lần hai', () => {
  test('helper dùng chung, không ba bản sao', () => {
    // Retired fixtures still load the shared helper (ADR-005).
    for (const p of MOCK_PAGES) {
      assert.match(pub('pages', 'admin', p, 'index.html'), /\/js\/admin-embed\.js/, p);
    }
  });

  test('helper nạp KHÔNG defer và TRƯỚC script trang', () => {
    // The class has to be on <body> before first paint, or the heading flashes
    // in and then vanishes.
    for (const p of MOCK_PAGES) {
      const html = pub('pages', 'admin', p, 'index.html');
      const at = html.indexOf('/js/admin-embed.js');
      const tag = html.slice(html.lastIndexOf('<script', at), html.indexOf('>', at) + 1);
      assert.doesNotMatch(tag, /defer|type="module"/, p);
      assert.ok(at < html.indexOf('/js/runtime-config.js'), `${p}: loads after page scripts`);
    }
  });

  test('ẩn theo dấu opt-in, không ẩn mọi h1', () => {
    // These pages use headings inside panels too; a blanket rule would gut the
    // page instead of de-duplicating its chrome.
    const css = pub('css', 'aver-design', 'admin-components.css');
    assert.match(css, /body\.is-embedded \[data-embed-hide\]/);
    assert.doesNotMatch(css, /body\.is-embedded h1\s*\{/);
    for (const p of MOCK_PAGES) {
      assert.match(pub('pages', 'admin', p, 'index.html'), /data-embed-hide/, p);
    }
  });

  test('mở trực tiếp thì KHÔNG ẩn gì', () => {
    // Every page must still work standalone — the hero is only dropped when the
    // query param says so.
    assert.match(EMBEDDED_OWNERS['mock-exams'], /const embedded = searchParams\?\.get\('embed'\) === '1'/);
    for (const [p, page] of Object.entries(EMBED_PAGES)) {
      assert.match(page, /params\.embed === '1'/, p);
    }
    for (const [p, src] of Object.entries(EMBEDDED_OWNERS)) {
      assert.match(src, /\{!embedded && <>/, p);
    }
  });
});

describe('nút chuyển đề 2 chiều', () => {
  // LEGACYJS-0075 W4c: admin-reading.js is deleted; Reading visibility lives in Next.
  const READING_CLIENT = app(
    '(authed-admin-reading-content)', 'admin', 'reading', 'content', 'admin-reading-content.tsx',
  );

  test('Reading Next library dùng visibility canonical', () => {
    assert.match(READING_CLIENT, /\/admin\/reading\/content\/tests\/\$\{encodeURIComponent\(row\.slug\)\}\/visibility/);
    assert.match(READING_CLIENT, /Ẩn khỏi web/);
    assert.match(READING_CLIENT, /Mở công khai/);
    assert.match(READING_CLIENT, /\{\s*is_public:\s*next\s*\}/);
    assert.doesNotMatch(READING_CLIENT, /\{\s*exam_only:\s*next\s*\}/);
  });

  test('Writing vẫn dùng contract exam_only riêng', () => {
    const src = pub('pages', 'admin', 'writing', 'prompts.html');
    assert.match(src, /data-action="exam-only"/);
    assert.match(src, /exam_only \?/);
    assert.match(src, /Chuyển sang đề kỳ thi/);
    assert.match(src, /Trả về thư viện/);
  });

  test('xác nhận nói rõ visibility độc lập với mock/lớp', () => {
    assert.match(READING_CLIENT, /mock test/);
    assert.match(READING_CLIENT, /lớp học/);
    assert.match(LIBRARY, /Việc gán mock test và giao lớp không thay đổi\./);
  });

  test('KHÔNG chép luật chặn sang trình duyệt', () => {
    const toggleAction = READING_CLIENT.slice(
      READING_CLIENT.indexOf("action.kind === 'exam'"),
      READING_CLIENT.indexOf("else if (action.kind === 'lock')"),
    );
    assert.ok(toggleAction.length > 0);
    assert.doesNotMatch(toggleAction, /status\s*!==\s*'archived'/);
    assert.doesNotMatch(READING_CLIENT, /disabled=\{[^}]*archived/);
  });

  test('bảng Đề kỳ thi mở public qua endpoint canonical', () => {
    // Reading/Listening go through the public-tests endpoint; Writing keeps its
    // own exam_only contract in the Writing library, so this table never sets it.
    assert.match(LIBRARY, /\/admin\/mock-corrections\/public-tests\/\$\{encodeURIComponent\(row\.kind\)\}/);
    assert.match(LIBRARY, /is_public: true,/);
    assert.match(LIBRARY, /if \(row\.kind === 'writing'\) return;/);
    assert.doesNotMatch(LIBRARY, /exam_only: false/);
  });
});

describe('tab theo cấp khoá', () => {
  test('tab SINH TỪ dữ liệu, không liệt kê cứng', () => {
    // course_level is free text on purpose (a CHECK would need a migration per
    // new course), so a hardcoded strip goes stale the first time one is added.
    assert.match(LIBRARY, /const tabLevels = useMemo\(\(\) => \[\.\.\.new Set\(\[\.\.\.levels, /);
    assert.doesNotMatch(LIBRARY, /\['C1',\s*'C2'/);
  });

  test('có tab "Chưa đặt cấp khoá" và nó xếp cuối', () => {
    assert.match(LIBRARY, /\{level \|\| 'Chưa đặt'\}/);
    assert.match(LIBRARY, /\.sort\(\(a, b\) => !a \? 1 : !b \? -1 : a\.localeCompare\(b\)\)/);
  });

  test('bảng render theo tab đang chọn, không render toàn bộ', () => {
    // The level tab is a server filter: changing it resets paging and refetches one page.
    assert.match(LIBRARY, /useEffect\(\(\) => \{ setPage\(1\); \}, \[attention, cohortFilter, deferredQuery, kind, levelTab, visibility\]\);/);
    assert.match(LIBRARY, /pageRows\.map\(/);
  });
});

describe('vỏ cockpit — thiết kế lại (Giai đoạn 4)', () => {
  const HTML = COCKPIT_HTML;

  test('panel nói ĐANG thao tác trên đề nào', () => {
    // Two tabs act on ONE class, and the only place that said which was the
    // rail — an admin scrolled back to check before doing something
    // irreversible (thu bài, mở phần sau).
    assert.match(HTML, /id="mt-context"/);
    // The Next bar is derived from the selected exam on every render.
    assert.match(COCKPIT, /\{activeTab\.needsExam && selected && <div className="mts-context"><span>Đang thao tác trên<\/span><strong>\{selected\.code \|\| selected\.id\}<\/strong>/);
  });

  test('thanh ngữ cảnh dựng bằng DOM, không nối chuỗi HTML', () => {
    // Exam codes and titles are admin-authored; innerHTML here would be an
    // injection surface for a value nobody thinks of as untrusted.
    assert.doesNotMatch(COCKPIT, /dangerouslySetInnerHTML/);
  });

  test('tab cần chọn đề nói ra ĐIỀU ĐÓ, không chỉ bằng chấm tròn', () => {
    // A glyph is not an explanation. title= is announced and shows on hover.
    // EVERY such tab, not "at least one" — a bare `assert.match` here passed
    // while one of the two tabs had already lost its title.
    const tabs = HTML.match(/<button[^>]*data-needs-exam[^>]*>/g) || [];
    assert.ok(tabs.length >= 2, 'expected the live and review tabs to be marked');
    for (const t of tabs) assert.match(t, /title="Cần chọn một đề/, t);
    // …and the dot is decoration, so screen readers must not read "bullet".
    assert.match(HTML, /content: "⦁" \/ ""/);
  });

  test('một biến duy nhất cho chiều cao khung', () => {
    // It was written three times and drifted the moment the panel grew a
    // context bar — frame and empty state then disagreed and the panel jumped.
    assert.match(HTML, /--mt-chrome:/);
    assert.doesNotMatch(HTML, /calc\(100vh - 110px\)/);
  });

  test('focus thấy được trên MỌI control, không riêng tab', () => {
    const block = HTML.slice(HTML.indexOf('.mt-tab:focus-visible'));
    const rule = block.slice(0, block.indexOf('}'));
    for (const sel of ['.mt-chip:focus-visible', '.mt-exam:focus-visible']) {
      assert.ok(rule.includes(sel), `${sel} has no visible focus`);
    }
  });

  test('chip lọc đủ lớn để bấm', () => {
    // 3px of vertical padding made these ~18px tall — a filter you have to aim at.
    assert.match(HTML, /\.mt-chip \{[\s\S]{0,400}min-height: 32px/);
  });

  test('tablist khai báo đủ: selected, controls, và một tabpanel thật', () => {
    assert.match(HTML, /role="tabpanel"/);
    assert.match(HTML, /aria-controls="mt-panel-body"/);
    assert.doesNotMatch(HTML, /aria-controls="mt-frame"/);
    assert.match(COCKPIT, /role="tab" aria-selected=\{tab === item\.id\} aria-controls="mts-panel"/);
    assert.match(COCKPIT, /id="mts-panel" className="mts-frame-wrap" role="tabpanel"/);
  });

  test('bàn phím đi được giữa các tab', () => {
    // role="tablist" promises arrow-key navigation; it did not keep that.
    assert.match(COCKPIT, /const onTabKey = \(event: KeyboardEvent<HTMLButtonElement>, index: number\) => \{/);
    assert.match(COCKPIT, /if \(event\.key === 'ArrowRight'\)/);
    assert.match(COCKPIT, /tabIndex=\{tab === item\.id \? 0 : -1\}/);
  });

  test('chip lọc báo trạng thái cho trình đọc màn hình', () => {
    assert.match(COCKPIT, /aria-pressed=\{stage === item\.id\}/);
  });

  test('CHỈ data-needs-exam biết tab nào cần đề — JS không kể lại tên tab', () => {
    // The rule was written three times: the CSS marker, the reload-on-select
    // branch and the guard in renderFrame(). The dot could then say "pick an
    // exam" while the guard had stopped asking for one.
    // In Next the TABS table is the single source: the marker and the guard both read `needsExam`.
    assert.match(COCKPIT, /data-needs-exam=\{item\.needsExam \? '' : undefined\}/);
    assert.match(COCKPIT, /activeTab\.needsExam/);
    assert.doesNotMatch(COCKPIT, /=== 'review' \|\| tab === 'live'/);
  });

  test('panel mang tên của tab đang chọn', () => {
    // role="tabpanel" with no accessible name drops a screen reader into an
    // unnamed region that it has to guess the purpose of.
    assert.match(COCKPIT, /role="tabpanel" aria-labelledby=\{`mts-tab-\$\{tab\}`\}/);
    assert.match(COCKPIT, /id=\{`mts-tab-\$\{item\.id\}`\}/);
    for (const t of ['manage', 'live', 'review', 'writing']) {
      assert.match(HTML, new RegExp(`id="mt-tab-${t}"`), t);
    }
  });

  test('mũi tên chỉ dời tiêu điểm, KHÔNG tự mở tab', () => {
    // Each panel is a whole admin page loading in an iframe. Activating on arrow
    // would fire three page loads just to walk across the strip.
    const fn = COCKPIT.slice(COCKPIT.indexOf('const onTabKey'));
    const body = fn.slice(0, fn.indexOf('\n  };'));
    assert.doesNotMatch(body, /activateTab\(|setTab\(/);
    assert.match(body, /\.focus\(\)/);
  });

  test('đề biến khỏi danh sách thì bỏ chọn, không để khung trỏ ID mồ côi', () => {
    assert.match(COCKPIT, /setSelectedId\(''\);/);
  });

  test('nhúng thì CHỈ thanh bên trái chọn kỳ thi, không có bộ chọn thứ hai', () => {
    // The live console carries its own picker. Two pickers over ONE console means
    // the rail can name exam A while thu bài / mở phần sau act on exam B — and
    // those do not undo.
    const live = pub('pages', 'admin', 'mock-live', 'index.html');
    assert.match(live, /id="exam-picker"[^>]*data-embed-hide/);
    // …and the handler refuses to move the console even if something changes the
    // hidden control programmatically.
    // In Next the embedded console renders no picker at all.
    assert.match(LIVE, /\{!embedded && <label>Kỳ thi<select /);
  });

  test('tab "Tất cả" dùng sentinel qua được bộ phân tích HTML', () => {
    // A literal U+0000 would be rewritten to U+FFFD by the HTML parser, so the
    // "all" option could never match and the tab rendered an empty table.
    assert.doesNotMatch(LIBRARY, /\\u0000/);
    assert.match(LIBRARY, /<option value="__all__">Tất cả<\/option>/);
  });

  test('nhãn nút theo visibility THẬT của từng loại', () => {
    assert.match(LIBRARY, /\{row\.isPublic \? 'Ẩn khỏi web' : 'Mở công khai'\}/);
    assert.match(LIBRARY, /row\.kind === 'writing' \? '—' : row\.isPublic \?/);
  });

  test('không còn số ma nào cho chiều cao', () => {
    assert.doesNotMatch(HTML, /calc\(100vh - \d+px\)/);
    assert.match(HTML, /--mt-rail-chrome:/);
  });
});

describe('nhúng phòng thi trực tiếp — không để lại ngõ cụt', () => {
  test('báo lỗi chỉ tới bộ chọn CÓ THẬT trong ngữ cảnh đang mở', () => {
    // The rail lists every exam; this page only opens published ones. Clicking a
    // draft therefore lands on the error branch — which pointed at the picker
    // above, the one now hidden inside the cockpit. Nowhere to go.
    assert.match(LIVE, /embedded \? 'Không mở được kỳ này\. Chọn một đề đã publish ở rail bên trái\.'/);
  });
});
