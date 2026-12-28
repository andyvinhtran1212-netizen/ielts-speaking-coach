// SPEAKING-CARDS-HUB-V2-1 (D-300): Behavioral browser check that the 3 reused
// Speaking tracking cards inside SkillHub's `.speakingCards` wrapper resolve
// `--av2-*` background, foreground, link, border, error, and radius tokens
// (overriding `:root` v1 `--av-*` tokens loaded on `/speaking`) and satisfy
// WCAG AA contrast (>= 4.5:1 text, >= 3:1 control border) in light and dark themes.
const { test, expect } = require('@playwright/test');
const { contrastRatio, parseCssColor } = require('../helpers/wcag-contrast');

const AA_NORMAL_TEXT = 4.5;
const AA_CONTROL_BORDER = 3.0;

function assertColorMatches(actualCss, expectedCss, label) {
  const actual = parseCssColor(actualCss);
  const expected = parseCssColor(expectedCss);
  expect(Math.round(actual.r), `${label} r`).toBe(Math.round(expected.r));
  expect(Math.round(actual.g), `${label} g`).toBe(Math.round(expected.g));
  expect(Math.round(actual.b), `${label} b`).toBe(Math.round(expected.b));
  expect(actual.a, `${label} alpha`).toBeCloseTo(expected.a, 2);
}

async function mountSpeakingHubCards(page, themeAttr) {
  await page.goto('/tests/e2e/fixtures/harness.html');
  return page.evaluate(async (theme) => {
    if (theme === null) {
      document.documentElement.removeAttribute('data-theme');
    } else {
      document.documentElement.setAttribute('data-theme', theme);
    }

    const loadCss = async (url, prefix) => {
      const text = await fetch(url).then((res) => {
        if (!res.ok) throw new Error(`Failed to fetch ${url}: ${res.status}`);
        return res.text();
      });
      if (!prefix) return text;
      return text.replace(/\.([a-zA-Z_][a-zA-Z0-9_-]*)/g, `.${prefix}_$1`);
    };

    // Load real v2 tokens + base + skill-hub module + unmodified 3 card CSS modules
    // on top of harness.html (which already has v1 /css/aver-design/tokens.css loaded).
    const [av2Tokens, av2Base, hubCss, weakCss, paceCss, shortCss] = await Promise.all([
      loadCss('/styles/av2/tokens.css', ''),
      loadCss('/styles/av2/base.css', ''),
      loadCss('/components/learner/skill-hub/skill-hub.module.css', 'hub'),
      loadCss('/components/learner/speaking-weak-phonemes-card.module.css', 'weak'),
      loadCss('/components/learner/speaking-pace-trend-card.module.css', 'pace'),
      loadCss('/components/learner/speaking-short-answers-card.module.css', 'short'),
    ]);

    const style = document.createElement('style');
    style.textContent = [av2Tokens, av2Base, hubCss, weakCss, paceCss, shortCss].join('\n');
    document.head.appendChild(style);

    const mount = document.createElement('div');
    mount.className = 'av2-root';
    mount.innerHTML = `
      <div class="hub_page">
        <div class="hub_main">
          <section class="hub_block hub_speakingTracking" aria-label="Theo dõi bài nói">
            <h2 class="hub_blockTitle">Theo dõi bài nói</h2>
            <div class="hub_speakingCards">
              <section class="weak_card" data-testid="weak-card">
                <div class="weak_header">
                  <h2 class="weak_title">Âm cần luyện</h2>
                  <p class="weak_subtitle">30 ngày gần nhất · 14 câu</p>
                </div>
                <ul class="weak_list">
                  <li class="weak_row">
                    <span class="weak_ipa">/θ/</span>
                    <div class="weak_body">
                      <div class="weak_meta"><span class="weak_examples">think, three</span> <span class="weak_count">· 6 lần</span></div>
                      <p class="weak_tip">Đặt đầu lưỡi nhẹ giữa hai hàm răng.</p>
                    </div>
                  </li>
                </ul>
                <p class="weak_errorText">Không tải được dữ liệu phát âm.</p>
                <button type="button" class="weak_retryButton">Thử lại</button>
              </section>

              <section class="pace_card" data-testid="pace-card">
                <div class="pace_header">
                  <h2 class="pace_title">Tốc độ nói của bạn</h2>
                  <p class="pace_subtitle">30 ngày gần nhất</p>
                </div>
                <ul class="pace_list">
                  <li class="pace_row">
                    <span class="pace_partLabel">Part 2</span>
                    <div class="pace_body">
                      <span class="pace_metric">128 từ/phút (6 câu)</span>
                      <span class="pace_previous">30 ngày trước: 118 từ/phút</span>
                    </div>
                  </li>
                </ul>
                <p class="pace_note">Chỉ tính bài tự luyện.</p>
              </section>

              <section class="short_card" data-testid="short-card">
                <div class="short_header">
                  <h2 class="short_title">Câu bạn trả lời ngắn nhất (30 ngày)</h2>
                </div>
                <ul class="short_list">
                  <li class="short_row">
                    <div class="short_body">
                      <span class="short_meta">Part 3 · 19 giây (ngưỡng tham khảo 50 giây)</span>
                      <p class="short_question">Why do people prefer living in cities?</p>
                    </div>
                    <a class="short_link" href="/result?id=sess-1">Xem buổi nói</a>
                  </li>
                </ul>
                <p class="short_note">Tính cả lúc im lặng đầu và cuối.</p>
              </section>
            </div>
          </section>
        </div>
      </div>
    `;
    document.body.appendChild(mount);

    const root = getComputedStyle(document.documentElement);
    const av2 = {
      surface: root.getPropertyValue('--av2-surface').trim(),
      ink: root.getPropertyValue('--av2-ink').trim(),
      muted: root.getPropertyValue('--av2-muted').trim(),
      rule: root.getPropertyValue('--av2-rule').trim(),
      link: root.getPropertyValue('--av2-link').trim(),
      danger: root.getPropertyValue('--av2-danger').trim(),
      radius: root.getPropertyValue('--av2-radius').trim(),
    };

    const pick = (sel) => {
      const el = mount.querySelector(sel);
      const cs = getComputedStyle(el);
      return {
        color: cs.color,
        backgroundColor: cs.backgroundColor,
        borderTopColor: cs.borderTopColor,
        borderTopWidth: cs.borderTopWidth,
        textDecorationLine: cs.textDecorationLine,
        height: el.getBoundingClientRect().height,
        borderTopLeftRadius: cs.borderTopLeftRadius,
      };
    };

    return {
      av2,
      weakCard: pick('.weak_card'),
      weakTitle: pick('.weak_title'),
      weakSubtitle: pick('.weak_subtitle'),
      weakTip: pick('.weak_tip'),
      weakIpa: pick('.weak_ipa'),
      weakError: pick('.weak_errorText'),
      weakRetry: pick('.weak_retryButton'),
      paceCard: pick('.pace_card'),
      paceMetric: pick('.pace_metric'),
      pacePrevious: pick('.pace_previous'),
      shortCard: pick('.short_card'),
      shortQuestion: pick('.short_question'),
      shortLink: pick('.short_link'),
    };
  }, themeAttr);
}

function assertMatchesAv2AndContrast(result, label) {
  const { av2 } = result;
  for (const card of [result.weakCard, result.paceCard, result.shortCard]) {
    assertColorMatches(card.backgroundColor, av2.surface, `${label} card bg`);
    assertColorMatches(card.borderTopColor, av2.rule, `${label} card border`);
    expect(card.borderTopLeftRadius, `${label} card radius`).toBe(av2.radius);
  }

  for (const primary of [result.weakTitle, result.paceMetric]) {
    assertColorMatches(primary.color, av2.ink, `${label} primary ink`);
    expect(contrastRatio(primary.color, result.weakCard.backgroundColor)).toBeGreaterThanOrEqual(AA_NORMAL_TEXT);
  }

  for (const muted of [result.weakSubtitle, result.weakTip, result.pacePrevious, result.shortQuestion]) {
    assertColorMatches(muted.color, av2.muted, `${label} muted text`);
    expect(contrastRatio(muted.color, result.weakCard.backgroundColor)).toBeGreaterThanOrEqual(AA_NORMAL_TEXT);
  }

  for (const linkStyled of [result.weakIpa, result.shortLink]) {
    assertColorMatches(linkStyled.color, av2.link, `${label} link/ipa text`);
    expect(contrastRatio(linkStyled.color, result.weakCard.backgroundColor)).toBeGreaterThanOrEqual(AA_NORMAL_TEXT);
  }

  // In the hub the card's link is a plain underlined link, 44 px high (item 593): no button border is left to contrast.
  expect(result.shortLink.borderTopWidth, `${label} shortLink border`).toBe('0px');
  expect(result.shortLink.textDecorationLine, `${label} shortLink underline`).toBe('underline');
  expect(result.shortLink.height, `${label} shortLink height`).toBeGreaterThanOrEqual(44);
  assertColorMatches(result.weakRetry.borderTopColor, av2.muted, `${label} retryButton border`);
  expect(contrastRatio(result.weakRetry.borderTopColor, result.weakCard.backgroundColor)).toBeGreaterThanOrEqual(AA_CONTROL_BORDER);

  assertColorMatches(result.weakError.color, av2.danger, `${label} error text`);
  expect(contrastRatio(result.weakError.color, result.weakCard.backgroundColor)).toBeGreaterThanOrEqual(AA_NORMAL_TEXT);
}

test.describe('SPEAKING-CARDS-HUB-V2-1 — Speaking tracking cards av2 token bridge & AA contrast', () => {
  test('light theme resolves av2 surface/ink/muted/link/control-border tokens and passes WCAG AA contrast', async ({ page }) => {
    const result = await mountSpeakingHubCards(page, 'light');
    assertMatchesAv2AndContrast(result, 'light');
  });

  test('dark theme resolves av2 surface/ink/muted/link/control-border tokens and passes WCAG AA contrast', async ({ page }) => {
    const result = await mountSpeakingHubCards(page, 'dark');
    assertMatchesAv2AndContrast(result, 'dark');
  });

  test('OS prefers-color-scheme: dark without data-theme resolves dark av2 tokens and passes WCAG AA contrast', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    const result = await mountSpeakingHubCards(page, null);
    assertMatchesAv2AndContrast(result, 'os-dark');
  });
});
