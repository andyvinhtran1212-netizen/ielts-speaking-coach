// js/home.js — Sprint 5.1 multi-skill student homepage.
//
// The page renders skeleton cards on first paint and replaces them with real
// data when /api/student/home-summary returns. Skill cards are templated
// from the API payload (status='active' vs 'coming_soon'), so flipping
// Reading or Listening to active later is a backend-only change.
//
// ──────────────────────────────────────────────────────────────────────

(function () {
  'use strict';

  const SKILLS_ORDER = ['writing', 'speaking', 'grammar', 'vocabulary', 'reading', 'listening'];

  // Static metadata per skill — icon, name, description copy, the
  // metric the card highlights. Coming-soon skills also live here so
  // the layout doesn't depend on backend payload for those.
  const SKILL_META = {
    writing: {
      icon: '✍︎',
      name: 'Writing',
      desc: 'Bài luận Task 1 & Task 2 với feedback chi tiết.',
    },
    speaking: {
      icon: '🎙',
      name: 'Speaking',
      desc: 'Luyện nói 3 phần và nhận điểm band tự động.',
    },
    grammar: {
      icon: '✦',
      name: 'Grammar',
      desc: 'Bài học ngữ pháp dành cho IELTS.',
    },
    vocabulary: {
      icon: '⌗',
      name: 'Vocabulary',
      desc: 'Wallet từ vựng cá nhân + flashcard SRS.',
    },
    reading: {
      icon: '✸',
      name: 'Reading',
      desc: 'Bài đọc IELTS với phân tích cấu trúc đoạn và chiến lược tìm ý chính.',
    },
    listening: {
      icon: '◐',
      name: 'Listening',
      desc: 'Bài nghe với note-taking pattern và phân tích bẫy đáp án.',
    },
  };

  // ── DOM refs ────────────────────────────────────────────────────────
  const refs = {};
  function $(id) { return document.getElementById(id); }

  // ── Time formatting ─────────────────────────────────────────────────
  // Exposed on window for the test suite (frontend/tests/home.test.js).
  function formatRelativeTime(isoString) {
    if (!isoString) return 'Chưa có hoạt động';
    const date = new Date(isoString);
    if (isNaN(date.getTime())) return 'Chưa có hoạt động';
    const now = new Date();
    const diffMs = now - date;
    const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

    if (diffDays < 0) return 'Hôm nay';
    if (diffDays === 0) return 'Hôm nay';
    if (diffDays === 1) return 'Hôm qua';
    if (diffDays < 7) return diffDays + ' ngày trước';
    if (diffDays < 30) return Math.floor(diffDays / 7) + ' tuần trước';
    if (diffDays < 365) return Math.floor(diffDays / 30) + ' tháng trước';
    return Math.floor(diffDays / 365) + ' năm trước';
  }

  // ── Per-skill metric formatters ─────────────────────────────────────
  // Each returns { primary: { value, unit }, sub: html-or-text }.
  // Pulled out into a map so adding Reading/Listening as active later is
  // a one-key addition, not a switch-statement edit.
  function bandOrCount(s, emptyHint) {
    const attempts = s.attempts_count || 0;
    const banded = Number.isInteger(s.banded_tests_count) ? s.banded_tests_count : 0;
    if (s.band_ready === true && typeof s.last_band === 'number' && Number.isFinite(s.last_band)) {
      return {
        primary: { value: s.last_band.toFixed(1), unit: 'band' },
        sub: 'Ước lượng từ đề đủ 40 câu gần nhất · không phải điểm thi',
      };
    }
    if (!attempts) return { primary: { value: '0', unit: 'bài' }, sub: emptyHint };
    return {
      primary: { value: String(attempts), unit: 'bài' },
      sub: banded > 0 ? banded + ' đề đủ 40 câu đã làm' : 'Chưa đủ bài để ước lượng band',
    };
  }

  const METRIC_FORMATTERS = {
    writing(s) {
      const band = s.last_band != null ? s.last_band.toFixed(1) : '—';
      const inProgress = s.essays_in_progress || 0;
      const newFeedback = s.new_feedback_count || 0;
      const parts = [];
      if (s.essays_count) parts.push(s.essays_count + ' bài đã nộp');
      if (newFeedback) parts.push('<span class="home-new-badge">' + newFeedback + ' mới</span>');
      if (inProgress) {
        parts.push(
          '<a class="pulse-wrap home-pending-link" href="/writing/dashboard?tab=essays&amp;filter=pending">'
            + '<span class="pulse" aria-hidden="true"></span>'
            + inProgress + ' đang chờ</a>'
        );
      }
      return {
        primary: { value: band, unit: 'band' },
        sub: parts.length ? parts.join(' · ') : 'Chưa có bài nào',
      };
    },
    speaking(s) {
      const band = s.last_band != null ? s.last_band.toFixed(1) : '—';
      const parts = [];
      if (s.sessions_count) parts.push(s.sessions_count + ' buổi đã luyện');
      const rawHref = (
        typeof s.last_session_url === 'string'
        && s.last_session_url.startsWith('/')
        && !s.last_session_url.startsWith('//')
      )
        ? s.last_session_url
        : s.last_session_id
          ? '/result?id=' + encodeURIComponent(String(s.last_session_id))
          : '';
      if (rawHref) {
        const safeHref = rawHref
          .replace(/&/g, '&amp;')
          .replace(/"/g, '&quot;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;');
        const isInProgress = s.last_session_status === 'in_progress';
        const label = isInProgress ? 'Làm tiếp phiên dở' : 'Xem kết quả bài vừa nói';
        parts.push(
          '<a class="home-pending-link home-speaking-session-link" href="' + safeHref + '">'
            + (isInProgress ? '<span class="pulse" aria-hidden="true"></span>' : '')
            + label + '</a>'
        );
      }
      return {
        primary: { value: band, unit: 'band' },
        sub: parts.length ? parts.join(' · ') : 'Chưa luyện buổi nào',
      };
    },
    grammar(s) {
      const viewed = Number(s.lessons_viewed) || 0;
      const total = Number(s.catalogue_total) || 0;
      let sub;
      if (total && viewed) sub = 'Trong thư viện ' + total + ' bài';
      else if (total) sub = 'Khám phá ' + total + ' bài học ngữ pháp';
      else if (viewed) sub = 'Xem lại các bài đã mở';
      else sub = 'Khám phá bài học ngữ pháp';
      return {
        primary: { value: String(viewed), unit: 'bài đã xem' },
        sub: sub,
      };
    },
    vocabulary(s) {
      const unavailable = Array.isArray(s.unavailable) ? s.unavailable : [];
      const dueUnavailable = s.flashcards_due === null || unavailable.includes('flashcards_due');
      const due = dueUnavailable ? null : (s.flashcards_due || 0);
      // `words_learned` is the UNION of the personal wallet and Quick-Check
      // mastery, so the sub-line must name whichever source the number actually
      // came from — calling it "Wallet từ vựng cá nhân" told a quiz-only learner
      // their empty wallet held 136 words (Codex review, PR #876).
      const wallet = s.wallet_words || 0;
      const quiz = s.quiz_words_mastered || 0;
      const quizUnavailable = s.quiz_sessions === null || unavailable.includes('quiz_sessions');
      let sub;
      if (dueUnavailable) sub = 'Chưa tải được thẻ đến hạn';
      else if (due) sub = '<span class="pulse"></span>' + due + ' thẻ đến hạn';
      else if (quizUnavailable) sub = 'Chưa tải được phần Quick-Check';
      else if (wallet && quiz) sub = 'Wallet cá nhân + Quick-Check';
      else if (quiz) sub = 'Đã thuộc qua Quick-Check';
      else if (wallet) sub = 'Wallet từ vựng cá nhân';
      else sub = 'Bắt đầu lưu từ mới';
      return {
        primary: { value: quizUnavailable && !wallet ? '—' : String(s.words_learned || 0), unit: 'từ' },
        sub: sub,
      };
    },
    // G02-T04 — kept identical to lib/home-metrics.mjs (parity test).
    reading(s) {
      return bandOrCount(s, 'Luyện đọc với bài kiểm tra IELTS thực tế');
    },
    listening(s) {
      return bandOrCount(s, 'Luyện nghe với dictation và comprehension');
    },
  };

  // ── Stat loading state ──────────────────────────────────────────────
  // The page paints `…` (class is-loading, blinking via home.css) instead of a
  // literal 0 so a not-yet-loaded number isn't misread as real data. setStat()
  // writes the value + stops the blink; clearStatLoading() is the safety sweep
  // for any stat the render path didn't touch — success → '0' (genuinely zero),
  // error → '—' (unavailable, never a misleading 0, and never blinking forever).
  function setStat(el, value) {
    if (!el) return;
    el.textContent = String(value);
    el.classList.remove('is-loading');
  }
  function clearStatLoading(fallback) {
    if (!document.querySelectorAll) return;   // defensive (also no-ops under the test DOM mock)
    document.querySelectorAll('.value-num.is-loading, .js-val.is-loading')
      .forEach((el) => { el.classList.remove('is-loading'); el.textContent = fallback; });
    const greet = document.getElementById && document.getElementById('greeting-name');
    if (greet && greet.classList && greet.classList.contains('is-loading')) {
      greet.classList.remove('is-loading');
      if (greet.removeAttribute) greet.removeAttribute('aria-hidden');
      if (!greet.textContent || greet.textContent.trim() === '…') greet.textContent = 'bạn';
    }
  }

  // ── Render: hero stats ──────────────────────────────────────────────
  function renderHero(data) {
    const greetName = $('greeting-name');
    if (greetName) {
      greetName.textContent = data.student.name || 'bạn';
      if (greetName.classList) greetName.classList.remove('is-loading');
      if (greetName.removeAttribute) greetName.removeAttribute('aria-hidden');
    }

    const sessions = data.totals.speaking_sessions || 0;
    const sessionsEl = $('hero-sessions');
    setStat(sessionsEl.querySelector('.value-num'), sessions);

    const essays = data.totals.writing_essays || 0;
    const essaysEl = $('hero-essays');
    setStat(essaysEl.querySelector('.value-num'), essays);
  }

  // ── Render: one skill card ──────────────────────────────────────────
  // `permissions` is the GET /api/student/permissions payload. When a
  // skill the user lacks permission for (Sprint 5.2: Writing) the card
  // renders in "locked" mode — same layout as coming-soon but the copy
  // points at the activation flow rather than a future release.
  function renderSkillCard(skillId, data, permissions) {
    const card = document.querySelector('[data-skill="' + skillId + '"]');
    if (!card) return;

    const meta = SKILL_META[skillId] || {};

    // Locked path: skill exists but the user's access code doesn't grant
    // it. Sprint 5.2 only checks Writing — extend to Speaking modes if
    // the same gate becomes desired there.
    if (
      skillId === 'writing'
      && permissions
      && permissions.permissions_unavailable === true
      && permissions.writing !== true
      && permissions.is_admin_override !== true
    ) {
      card.classList.remove('skeleton');
      card.classList.add('coming-soon');
      card.dataset.permissionsUnavailable = 'true';
      card.innerHTML =
        '<div class="head">'
          + '<div class="icon">' + meta.icon + '</div>'
          + '<span class="lock-tag">Tạm thời chưa tải được</span>'
        + '</div>'
        + '<h3>' + meta.name + '</h3>'
        + '<p class="desc">Chưa đọc được quyền của bạn. Tải lại trang để thử lại.</p>';
      return;
    }

    if (skillId === 'writing' && permissions && permissions.writing === false) {
      card.classList.remove('skeleton');
      card.classList.add('coming-soon');
      card.dataset.locked = 'true';
      card.innerHTML =
        '<div class="head">'
          + '<div class="icon">' + meta.icon + '</div>'
          + '<span class="lock-tag">🔒 Chưa kích hoạt</span>'
        + '</div>'
        + '<h3>' + meta.name + '</h3>'
        + '<p class="desc">Quyền Writing chưa được kích hoạt cho tài khoản này. Liên hệ giáo viên để được hỗ trợ.</p>';
      // Click → toast (no navigation). Keyboard handled identically.
      const lockedAlert = () => alert('Quyền Writing chưa được kích hoạt. Liên hệ admin để được hỗ trợ.');
      card.tabIndex = 0;
      card.addEventListener('click', lockedAlert);
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); lockedAlert(); }
      });
      return;
    }

    // Coming-soon path: render once from static metadata, no API needed.
    if (data && data.status === 'coming_soon') {
      card.classList.remove('skeleton');
      card.classList.add('coming-soon');
      card.innerHTML =
        '<div class="head">'
          + '<div class="icon">' + meta.icon + '</div>'
          + '<span class="lock-tag">Sắp ra mắt</span>'
        + '</div>'
        + '<h3>' + meta.name + '</h3>'
        + '<p class="desc">' + meta.desc + '</p>';
      return;
    }

    // Active path: pull metric formatter, build markup.
    const formatter = METRIC_FORMATTERS[skillId];
    if (!formatter) return;
    const m = formatter(data || {});

    const jsVal = card.querySelector('.js-val');
    if (jsVal) {
      // Patch mode: pre-rendered card — update data spans in-place.
      setStat(jsVal, m.primary.value);
      const jsUnit = card.querySelector('.js-unit');
      if (jsUnit) jsUnit.textContent = m.primary.unit;
      const jsSub = card.querySelector('.js-sub');
      if (jsSub) jsSub.innerHTML = m.sub;
      const jsActivity = card.querySelector('.js-activity');
      if (jsActivity) jsActivity.textContent = formatRelativeTime(data.last_activity_at);
      const jsCta = card.querySelector('.js-cta');
      if (jsCta) jsCta.textContent = data.primary_cta || meta.name;
    } else {
      // Legacy mode: JS-rendered skeleton card — replace innerHTML.
      card.classList.remove('skeleton');
      card.innerHTML =
        '<div class="head">'
          + '<div class="icon">' + meta.icon + '</div>'
          + '<span class="arrow">→</span>'
        + '</div>'
        + '<h3>' + meta.name + '</h3>'
        + '<div class="metric-row">'
          + '<span class="metric">' + m.primary.value + '<span class="unit">' + m.primary.unit + '</span></span>'
        + '</div>'
        + '<div class="sub-metric">' + m.sub + '</div>'
        + '<div class="footer">'
          + '<span class="last-activity">' + formatRelativeTime(data.last_activity_at) + '</span>'
          + '<span class="cta">' + (data.primary_cta || meta.name) + '</span>'
        + '</div>';
    }

    if (data.primary_cta_url) {
      const pendingLink = typeof card.querySelector === 'function' ? card.querySelector('.home-pending-link') : null;
      const ctaText = data.primary_cta || meta.name;
      const cardLabel = meta.name + ' — ' + (data.primary_cta || '');

      if (pendingLink) {
        if (typeof card.removeAttribute === 'function') {
          card.removeAttribute('role');
          card.removeAttribute('tabindex');
          card.removeAttribute('aria-label');
        }
        const stop = (e) => { if (e && typeof e.stopPropagation === 'function') e.stopPropagation(); };
        if (typeof pendingLink.addEventListener === 'function') {
          pendingLink.addEventListener('click', stop);
          pendingLink.addEventListener('keydown', stop);
        }
        const ctaEl = card.querySelector('.js-cta') || card.querySelector('.cta');
        if (ctaEl && ctaEl.tagName !== 'A' && typeof document.createElement === 'function' && typeof ctaEl.replaceWith === 'function') {
          const ctaLink = document.createElement('a');
          ctaLink.className = ctaEl.className;
          ctaLink.href = data.primary_cta_url;
          ctaLink.textContent = ctaText;
          ctaLink.setAttribute('aria-label', cardLabel);
          ctaLink.addEventListener('click', stop);
          ctaLink.addEventListener('keydown', stop);
          ctaEl.replaceWith(ctaLink);
        }
        card.addEventListener('click', (e) => {
          const target = e && e.target;
          if (target && typeof target.closest === 'function' && target.closest('a[href]')) return;
          window.location.href = data.primary_cta_url;
        });
      } else {
        const ctaEl = typeof card.querySelector === 'function' ? (card.querySelector('.js-cta') || card.querySelector('.cta')) : null;
        if (ctaEl && ctaEl.tagName === 'A' && typeof document.createElement === 'function' && typeof ctaEl.replaceWith === 'function') {
          const span = document.createElement('span');
          span.className = ctaEl.className;
          span.textContent = ctaText;
          ctaEl.replaceWith(span);
        }
        card.tabIndex = 0;
        card.setAttribute('role', 'link');
        card.setAttribute('aria-label', cardLabel);
        card.addEventListener('click', (e) => {
          const target = e && e.target;
          if (target && typeof target.closest === 'function' && target.closest('a[href]')) return;
          window.location.href = data.primary_cta_url;
        });
        card.addEventListener('keydown', (e) => {
          const target = e && e.target;
          if (target && typeof target.closest === 'function' && target.closest('a[href]')) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            window.location.href = data.primary_cta_url;
          }
        });
      }
    }
  }

  // ── Render: onboarding first_topic banner ──────────────────────────
  const ONBOARDING_TOPICS = {
    work: 'Công việc & Nghề nghiệp',
    technology: 'Công nghệ & Xã hội số',
    education: 'Giáo dục & Học tập',
  };
  let dismissedOnboardingTopic = false;

  function readOnboardingTopic(search) {
    if (typeof search !== 'string' || !search) return null;
    const trimmed = search.charAt(0) === '?' ? search.slice(1) : search;
    if (!trimmed) return null;
    let raw = '';
    const pairs = trimmed.split('&');
    for (let i = 0; i < pairs.length; i += 1) {
      const pair = pairs[i];
      if (!pair) continue;
      const eq = pair.indexOf('=');
      const k = eq === -1 ? pair : pair.slice(0, eq);
      const v = eq === -1 ? '' : pair.slice(eq + 1);
      try {
        if (decodeURIComponent(k.replace(/\+/g, ' ')) === 'first_topic') {
          raw = decodeURIComponent(v.replace(/\+/g, ' '));
          break;
        }
      } catch (e) {
        return null;
      }
    }
    const key = String(raw || '').trim().toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(ONBOARDING_TOPICS, key)) return null;
    const label = ONBOARDING_TOPICS[key];
    return {
      key: key,
      label: label,
      title: 'Chủ đề mở đầu bạn đã chọn',
      body: 'Vào Speaking và chọn một đề thuộc chủ đề ' + label + ' để bắt đầu buổi đầu tiên.',
      ctaLabel: 'Vào luyện Speaking →',
      href: '/speaking',
    };
  }

  function withoutFirstTopicUrl(pathname, search, hash) {
    const base = typeof pathname === 'string' && pathname.indexOf('/') === 0 && pathname.indexOf('//') !== 0
      ? pathname
      : '/home';
    const safeHash = typeof hash === 'string' && hash.indexOf('#') === 0 ? hash : '';
    if (typeof search !== 'string' || !search) return base + safeHash;
    const raw = search.charAt(0) === '?' ? search.slice(1) : search;
    const kept = [];
    const pairs = raw.split('&');
    for (let i = 0; i < pairs.length; i += 1) {
      const pair = pairs[i];
      if (!pair) continue;
      const eq = pair.indexOf('=');
      const k = eq === -1 ? pair : pair.slice(0, eq);
      let decodedKey = k;
      try {
        decodedKey = decodeURIComponent(k.replace(/\+/g, ' '));
      } catch (e) {
        // Keep unrelated parameter as-is.
      }
      if (decodedKey !== 'first_topic') kept.push(pair);
    }
    return base + (kept.length ? '?' + kept.join('&') : '') + safeHash;
  }

  function hideOnboardingTopicBanner() {
    const banner = $('onboarding-topic-banner');
    if (!banner) return;
    banner.textContent = '';
    banner.classList.add('hidden');
    banner.hidden = true;
  }

  function ensureOnboardingTopicBannerHost() {
    let banner = $('onboarding-topic-banner');
    if (banner) return banner;
    if (typeof document.createElement !== 'function') return null;
    const greeting = typeof document.querySelector === 'function' ? document.querySelector('.greeting') : null;
    if (!greeting || !greeting.parentNode || typeof greeting.parentNode.insertBefore !== 'function') return null;
    banner = document.createElement('section');
    banner.id = 'onboarding-topic-banner';
    banner.className = 'onboarding-topic-banner hidden';
    banner.setAttribute('aria-label', 'Gợi ý chủ đề Speaking');
    banner.hidden = true;
    greeting.parentNode.insertBefore(banner, greeting);
    return banner;
  }

  function renderOnboardingTopicBanner() {
    if (dismissedOnboardingTopic) {
      hideOnboardingTopicBanner();
      return;
    }
    const search = typeof window !== 'undefined' && window.location && typeof window.location.search === 'string'
      ? window.location.search
      : '';
    const topic = readOnboardingTopic(search);
    if (!topic) {
      hideOnboardingTopicBanner();
      return;
    }
    const banner = ensureOnboardingTopicBannerHost();
    if (!banner || typeof document.createElement !== 'function') return;
    banner.textContent = '';

    const copy = document.createElement('div');
    copy.className = 'onboarding-topic-banner__copy';

    const eyebrow = document.createElement('p');
    eyebrow.className = 'onboarding-topic-banner__eyebrow';
    eyebrow.textContent = topic.title;

    const title = document.createElement('strong');
    title.className = 'onboarding-topic-banner__title';
    title.textContent = topic.label;

    const desc = document.createElement('p');
    desc.className = 'onboarding-topic-banner__desc';
    desc.textContent = topic.body;

    copy.appendChild(eyebrow);
    copy.appendChild(title);
    copy.appendChild(desc);

    const actions = document.createElement('div');
    actions.className = 'onboarding-topic-banner__actions';

    if (typeof topic.href === 'string' && topic.href.indexOf('/') === 0 && topic.href.indexOf('//') !== 0) {
      const cta = document.createElement('a');
      cta.className = 'aver-link hero-action-link onboarding-topic-banner__cta';
      cta.setAttribute('href', topic.href);
      cta.textContent = topic.ctaLabel;
      actions.appendChild(cta);
    }

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'onboarding-topic-banner__close';
    closeBtn.setAttribute('aria-label', 'Đóng gợi ý chủ đề');
    closeBtn.textContent = 'Đóng';
    closeBtn.addEventListener('click', () => {
      dismissedOnboardingTopic = true;
      hideOnboardingTopicBanner();
      if (typeof window !== 'undefined' && window.history && typeof window.history.replaceState === 'function' && window.location) {
        const nextUrl = withoutFirstTopicUrl(window.location.pathname, window.location.search, window.location.hash);
        window.history.replaceState(window.history.state, '', nextUrl);
      }
    });
    actions.appendChild(closeBtn);

    banner.appendChild(copy);
    banner.appendChild(actions);
    banner.classList.remove('hidden');
    banner.hidden = false;
  }

  // ── Render: error banner ────────────────────────────────────────────
  function renderError(msg) {
    const banner = $('error-banner');
    if (banner) {
      banner.textContent = msg;
      banner.classList.remove('hidden');
    }
  }

  // ── Boot ────────────────────────────────────────────────────────────
  /**
   * GĐ 3 — the class strip.
   *
   * Its own fetch, deliberately not folded into the home summary: a learner in
   * no class (most of them, on a mass code) must not pay for it, and a failure
   * here must not take the skills grid down with it. On failure the strip stays
   * hidden — showing "0 bài cần nộp" from a request that never answered would
   * tell a student they owe nothing, which is the one thing it must never say.
   */
  async function loadClassStrip() {
    let data;
    try {
      // summary=true: the strip reads a name and two numbers, and the full
      // payload carries every published lesson body — unbounded, and growing
      // with whatever the teacher writes.
      data = await window.api.get('/api/class/me?summary=true');
    } catch (e) {
      return;                      // stay hidden; the class page reports the error
    }
    if (!data || !data.has_class) return;

    const p = data.progress;
    const cls = data.class || {};
    document.getElementById('class-strip-name').textContent = cls.name || 'Lớp của tôi';
    document.getElementById('class-strip-meta').textContent =
      cls.course ? cls.course.name : '';

    // A degraded assignments block means we do not KNOW the count. Say so
    // rather than printing a number nobody computed.
    const todoEl = document.getElementById('class-strip-todo');
    todoEl.textContent = p ? p.todo : '—';

    const alarm = document.getElementById('class-strip-alarm');
    if (p && p.missing > 0) {
      alarm.textContent = p.missing + ' bài quá hạn';
      alarm.style.color = 'var(--av-warning)';
    } else {
      alarm.textContent = '';
    }
    document.getElementById('class-strip').hidden = false;
  }

  async function loadHome() {
    let data;
    let permissions = null;
    try {
      // Fetch in parallel — home-summary is heavy, permissions is cheap.
      // Permissions failure is non-fatal: skill cards render unlocked
      // by default and the backend gate still enforces.
      const results = await Promise.allSettled([
        window.api.get('/api/student/home-summary'),
        window.api.get('/api/student/permissions'),
      ]);
      if (results[0].status === 'fulfilled') data = results[0].value;
      else throw results[0].reason;
      // The home-summary call above proves we are authenticated, which is the
      // precondition for settling a Speaking-report debt: an unauthenticated
      // POST 401s, api.js redirects to login and resolves null, and the student
      // is bounced out (Codex review, PR #847). Fire-and-forget — a stuck
      // sitting must never delay the page.
      if (window.SpeakingDebt) window.SpeakingDebt.retryAll();
      if (results[1].status === 'fulfilled') permissions = results[1].value;
      else console.warn('permissions fetch failed:', results[1].reason);
    } catch (err) {
      console.error('home-summary fetch failed:', err);
      renderError('Không tải được trang chủ. Vui lòng thử lại sau.');
      clearStatLoading('—');   // stop the blink; '—' = unavailable (not a misleading 0)
      return;
    }
    if (!data) return; // 401 → api.js redirects to login

    renderHero(data);
    SKILLS_ORDER.forEach(id => renderSkillCard(id, data.skills[id], permissions));
    // Any stat the render path didn't set (e.g. a skill with no formatter) is no
    // longer loading — show a genuine 0 rather than leaving it blinking forever.
    clearStatLoading('0');

    // Inform <aver-chrome> the user is logged in so the vocab nav link
    // updates to /pages/vocabulary.html synchronously — eliminates the race
    // where async session polling hasn't completed before the user clicks nav.
    const chrome = document.querySelector('aver-chrome');
    if (chrome && typeof chrome.setUser === 'function') {
      const student = (data && data.student) || {};
      chrome.setUser({ name: student.name || 'bạn' });
    }
  }

  // Wait for Supabase + auth to be ready before fetching.
  function bootstrap() {
    // GĐ 3 — fired here, NOT inside loadHome(): /api/student/home-summary is an
    // unrelated endpoint, and hanging the class strip off its success meant a
    // failure there took away the learner's only link to their class page.
    loadClassStrip();
    if (typeof window.api === 'undefined') {
      // api.js hasn't loaded yet — try again next tick.
      return setTimeout(bootstrap, 30);
    }
    loadHome();
  }

  function start() {
    renderOnboardingTopicBanner();
    bootstrap();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }

  // Test surface — keep these names stable; tests reach in via window.
  window.__home = {
    formatRelativeTime,
    renderSkillCard,
    METRIC_FORMATTERS,
    readOnboardingTopic,
    withoutFirstTopicUrl,
  };
})();
