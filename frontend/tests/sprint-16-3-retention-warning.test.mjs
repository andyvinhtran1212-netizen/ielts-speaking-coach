/**
 * frontend/tests/sprint-16-3-retention-warning.test.mjs — Sprint 16.3.1 (Warning UI v2)
 *
 * Deletion-warning chips + banner for the speaking.html history list, consuming
 * the Sprint 16.2.1 v2 retention block (audio 15d / content 60d). Functionally
 * exercises retention-warning.js (3 variants + priority), pins Pattern #25/#26
 * (token-only, no inline literals), Pattern #29 (legacy/missing block → no chip,
 * no crash), and the speaking.html / ds.css wiring — no headless browser.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const front = (...p) => readFileSync(join(__dirname, '..', ...p), 'utf8');

const SRC      = front('js', 'retention-warning.js');
const DS_CSS   = front('css', 'ds.css');
const SPEAKING = front('pages', 'speaking.html');

function build() {
  const win = {};
  new Function('window', SRC)(win);
  return win.RetentionWarning;
}
const RW = build();

// v2 retention block helpers.
const block = (o) => Object.assign({
  days_until_audio_purge: 15, days_until_content_purge: 60,
  is_audio_purged: false, is_content_purged: false, is_hidden: false,
}, o);


// ── chipFor — 3 variants + priority ─────────────────────────────────────────

describe('Sprint 16.3.1 — chipFor v2 variants', () => {
  test('fresh session (both far) → no chip', () => {
    assert.strictEqual(RW.chipFor(block({})), null);
  });

  test('audio purge imminent (≤3d, not purged) → audio-soon', () => {
    const c = RW.chipFor(block({ days_until_audio_purge: 2 }));
    assert.ok(c && c.variant === 'audio-soon' && c.days === 2);
  });

  test('D2: audio gone but content far → NO chip (audio-gone variant removed)', () => {
    assert.strictEqual(
      RW.chipFor(block({ days_until_audio_purge: 0, is_audio_purged: true, days_until_content_purge: 40 })),
      null,
    );
  });

  test('content purge imminent (≤7d, audio already gone) → content-soon', () => {
    const c = RW.chipFor(block({ days_until_content_purge: 5, days_until_audio_purge: 0, is_audio_purged: true }));
    assert.ok(c && c.variant === 'content-soon' && c.days === 5);
  });

  test('content already purged → no chip (gone from list)', () => {
    assert.strictEqual(RW.chipFor(block({ is_content_purged: true, is_audio_purged: true, days_until_content_purge: 0 })), null);
  });

  test('Pattern #29: null / missing / legacy(v1) block → no chip, no throw', () => {
    assert.strictEqual(RW.chipFor(null), null);
    assert.strictEqual(RW.chipFor(undefined), null);
    assert.strictEqual(RW.chipFor({}), null);
    // A v1 block (days_until_hide only) has none of the v2 numeric fields → null.
    assert.strictEqual(RW.chipFor({ days_until_hide: 2, is_hidden: false }), null);
  });
});


// ── chipHtml / countSoonHidden / bannerHtml ─────────────────────────────────

describe('Sprint 16.3.1 — render helpers', () => {
  test('chipHtml emits the variant class + VN label; empty when no chip', () => {
    assert.match(RW.chipHtml(block({ days_until_content_purge: 4 })),
      /class="ds-retention-chip ds-retention-chip--content-soon".*Báo cáo sắp xóa trong 4 ngày/);
    assert.match(RW.chipHtml(block({ days_until_audio_purge: 1 })),
      /ds-retention-chip--audio-soon.*Audio sắp xóa trong 1 ngày/);
    // audio-gone variant removed (D2): audio purged + content far → no chip.
    assert.strictEqual(RW.chipHtml(block({ is_audio_purged: true, days_until_audio_purge: 0, days_until_content_purge: 40 })), '');
    assert.strictEqual(RW.chipHtml(block({})), '');
    assert.strictEqual(RW.chipHtml(null), '');
  });

  test('countSoonHidden counts warnings; audio-gone-only sessions no longer count', () => {
    const sessions = [
      { retention: block({ days_until_audio_purge: 2 }) },                                 // audio-soon ✓
      { retention: block({ days_until_content_purge: 6, is_audio_purged: true }) },        // content-soon ✓
      { retention: block({ is_audio_purged: true, days_until_audio_purge: 0, days_until_content_purge: 40 }) }, // no chip ✗
      { retention: block({}) },                                                            // fresh ✗
      {},                                                                                  // legacy ✗
    ];
    assert.strictEqual(RW.countSoonHidden(sessions), 2);
    assert.strictEqual(RW.countSoonHidden([]), 0);
    assert.strictEqual(RW.countSoonHidden(undefined), 0);
  });

  test('bannerHtml: empty for 0, alert banner with count for ≥1', () => {
    assert.strictEqual(RW.bannerHtml(0), '');
    const b = RW.bannerHtml(3);
    assert.match(b, /class="ds-warning-banner"/);
    assert.match(b, /role="alert"/);
    assert.match(b, /3 phiên/);
  });
});


// ── Pattern #25 / #26 — token-only, no inline color/bg/hex literals ─────────

describe('Sprint 16.3.1 — retention-warning.js carries no inline color/bg/hex (Pattern #26)', () => {
  test('no inline style="...color:" / background literal', () => {
    assert.doesNotMatch(SRC, /style\s*=\s*["'][^"']*color\s*:/);
    assert.doesNotMatch(SRC, /style\s*=\s*["'][^"']*background/);
  });
  test('no rgba()/hex colour literals — colour comes from ds.css tokens only', () => {
    assert.doesNotMatch(SRC, /rgba\(\s*\d+\s*,/);
    assert.doesNotMatch(SRC, /#[0-9a-fA-F]{3,6}\b/);
  });
});

describe('Sprint 16.3.1 — ds.css variants bind tokens (both themes, Pattern #25)', () => {
  test('content-soon chip uses var(--ds-danger-*); audio-gone variant removed (D2)', () => {
    assert.match(DS_CSS, /\.ds-retention-chip--content-soon\s*\{[\s\S]*?var\(--ds-danger-bg\)/);
    assert.match(DS_CSS, /\.ds-retention-chip--content-soon\s*\{[\s\S]*?var\(--ds-danger-text\)/);
    assert.doesNotMatch(DS_CSS, /\.ds-retention-chip--audio-gone\s*\{/);
  });
  test('--ds-danger-* defined in :root (dark) AND light override (WCAG AA)', () => {
    assert.match(DS_CSS, /:root\s*\{[\s\S]*?--ds-danger-bg\s*:/);
    assert.match(DS_CSS, /:root\[data-theme="light"\]\s*\{[\s\S]*?--ds-danger-text\s*:\s*#991b1b/);
  });
});


// ── Integration: speaking.html wiring unchanged (Pattern #34) ───────────────

describe('Sprint 16.3.1 — speaking.html wiring (stable public API)', () => {
  test('includes retention-warning.js + banner mount + renderHistory calls', () => {
    assert.match(SPEAKING, /<script src="\.\.\/js\/retention-warning\.js"><\/script>/);
    assert.match(SPEAKING, /id="history-retention-banner"/);
    assert.match(SPEAKING, /RW\.chipHtml\(s\.retention\)/);
    assert.match(SPEAKING, /RW\.bannerHtml\(RW\.countSoonHidden\(visible\)\)/);
  });
});


// ── RETENTION-CHIP-NO-FIXED-DAYS-1 (D-345) — titles carry no fixed day count ──

function titleOf(html) {
  const m = html.match(/ title="([^"]*)"/);
  assert.ok(m, 'chip has a title: ' + html);
  return m[1];
}

describe('RETENTION-CHIP-NO-FIXED-DAYS-1 — chip titles follow the server days', () => {
  test('audio-soon days=2 → "sẽ được xóa sau 2 ngày nữa"', () => {
    const t = titleOf(RW.chipHtml(block({ days_until_audio_purge: 2 })));
    assert.strictEqual(t, 'Audio sẽ được xóa sau 2 ngày nữa. Vào phiên để tải audio.');
  });

  test('audio-soon days=0 (defensive branch) → "Audio sắp được xóa."', () => {
    const t = titleOf(RW.chipHtml(block({ days_until_audio_purge: 0 })));
    assert.strictEqual(t, 'Audio sắp được xóa.');
  });

  test('content-soon → no fixed window in the sentence', () => {
    const t = titleOf(RW.chipHtml(block({ days_until_content_purge: 5, days_until_audio_purge: 0, is_audio_purged: true })));
    assert.strictEqual(
      t,
      'Báo cáo bị xóa khi phiên lâu không được mở. Vào phiên để tải báo cáo PDF, hoặc mở lại (Xem lại) để gia hạn.',
    );
  });

  test('neither variant title mentions 15 or 60', () => {
    const cases = [
      block({ days_until_audio_purge: 1 }),
      block({ days_until_audio_purge: 3 }),
      block({ days_until_content_purge: 7, days_until_audio_purge: 0, is_audio_purged: true }),
      block({ days_until_content_purge: 0, days_until_audio_purge: 0, is_audio_purged: true }),
    ];
    for (const r of cases) {
      const t = titleOf(RW.chipHtml(r));
      assert.ok(!/15|60/.test(t), 'title has a fixed window: ' + t);
    }
  });
});
