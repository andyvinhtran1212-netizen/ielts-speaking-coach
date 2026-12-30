'use client';

// HomeBehavior — bản port của `public/js/home.js` (IIFE) sang Client Component.
//
// VÌ SAO VÁ THẲNG VÀO DOM THAY VÌ DỰNG BẰNG STATE REACT: đây là khuôn đã dùng ở
// pilot 3/4 (`profile-behavior.tsx`) và nó có lý do — vỏ trang là Server
// Component tĩnh (PPR), dữ liệu riêng tư chỉ tới ở phía client qua `window.api`
// (ADR-003 §3: bearer token không đi qua ranh giới RSC). Dựng lại bằng state sẽ
// biến cả trang thành client và làm lệch DOM so với bản legacy — mà chính DOM
// là thứ cổng parity G1 đang so.
//
// Các hàm dưới đây port SÁT NGHĨA bản legacy: `formatRelativeTime`,
// `METRIC_FORMATTERS`, `setStat`, `clearStatLoading`, `renderHero`,
// `renderSkillCard`, `renderError`, `loadClassStrip`, `loadHome`. Đổi hành vi ở
// đây là làm lệch parity, nên khi sửa phải sửa CẢ HAI bản hoặc không sửa bản nào.
//
// Khác legacy có chủ ý — đúng hai chỗ:
//   1. Cổng đăng nhập đi qua `useAuth()` (máy trạng thái ADR-011) thay vì
//      `getSession()` thô như legacy, giống hệt pilot 3/4.
//   2. Chờ `window.api` bằng `whenGlobalReady` (có hạn giờ, có báo lỗi) thay vì
//      `setTimeout(bootstrap, 30)` lặp vô hạn của legacy.
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';

import { useAuth } from '@/lib/auth/auth-provider';
import { getAuthMeProfile, subscribeAuthMeProfile } from '@/lib/auth/auth-me-single-flight.mjs';
import { learnerV2Enabled } from '@/lib/auth-wire-model.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';
// Phần THUẦN nằm ở module riêng để `node --test` kiểm được hành vi thật —
// `node --test` không nạp được `.tsx`. Cùng khuôn `when-global-ready.mjs`.
import {
  METRIC_FORMATTERS, SKILLS_ORDER, SKILL_META, countOpenSkills, formatRelativeTime, hasSpeakingPermission, isSkillComingSoon, isWritingLocked, latestReleasedOverall, mockOverallReady, openSkillsLabel, readOnboardingTopic, withoutFirstTopicUrl,
} from '@/lib/home-metrics.mjs';

function $(id: string) { return document.getElementById(id); }

// Trang vẽ `…` (class is-loading, nhấp nháy theo home.css) chứ KHÔNG vẽ số 0,
// để một con số chưa tải xong không bị đọc nhầm thành dữ liệu thật. `setStat`
// ghi giá trị và tắt nhấp nháy; `clearStatLoading` là lượt quét vét cho ô nào
// đường render không chạm tới — thành công → '0' (đúng là không), lỗi → '—'
// (không có dữ liệu, không bao giờ là số 0 gây hiểu lầm, và không nhấp nháy mãi).
function setStat(el: Element | null, value: string | number) {
  if (!el) return;
  el.textContent = String(value);
  el.classList.remove('is-loading');
  // The static shell marks the `…` placeholder aria-hidden so a screen reader
  // never announces a not-yet-loaded number. Once a real value lands the span
  // must rejoin the accessibility tree — same as the greeting below.
  el.removeAttribute('aria-hidden');
}
function clearStatLoading(fallback: string) {
  document.querySelectorAll('.value-num.is-loading, .js-val.is-loading')
    .forEach((el) => {
      el.classList.remove('is-loading');
      el.textContent = fallback;
      el.removeAttribute('aria-hidden');   // swept stats rejoin the a11y tree too
    });
  const greet = $('greeting-name');
  if (greet?.classList.contains('is-loading')) {
    greet.classList.remove('is-loading');
    greet.removeAttribute('aria-hidden');
    if (!greet.textContent || greet.textContent.trim() === '…') greet.textContent = 'bạn';
  }
}

function renderHero(data: any) {
  const greetName = $('greeting-name');
  if (greetName) {
    greetName.textContent = data.student?.name || 'bạn';
    greetName.classList.remove('is-loading');
    greetName.removeAttribute('aria-hidden');
  }

  const sessionsEl = $('hero-sessions');
  if (sessionsEl) setStat(sessionsEl.querySelector('.value-num'), data.totals?.speaking_sessions || 0);

  const essaysEl = $('hero-essays');
  if (essaysEl) setStat(essaysEl.querySelector('.value-num'), data.totals?.writing_essays || 0);
}

/**
 * `permissions` là payload của GET /api/student/permissions. Kỹ năng người dùng
 * không có quyền (Sprint 5.2: Writing) render ở chế độ "locked" — cùng bố cục
 * với sắp-ra-mắt nhưng lời văn trỏ tới luồng kích hoạt thay vì bản phát hành sau.
 *
 * Ghi `innerHTML` đè lên node do React dựng là AN TOÀN ở đây vì component này
 * không giữ state nào — React không bao giờ render lại nhánh đó. Đây cũng đúng
 * là điều `profile-behavior.tsx` làm.
 */
function renderSkillCard(
  skillId: string,
  data: any,
  permissions: any,
  cleanups: Array<() => void>,
) {
  const card = document.querySelector<HTMLElement>('[data-skill="' + skillId + '"]');
  if (!card) return;

  // Module thuần là `.mjs` nên TS suy ra kiểu literal, không có index
  // signature — ép kiểu ở ĐÚNG hai chỗ tra cứu thay vì làm loãng module.
  const meta = (SKILL_META as Record<string, any>)[skillId] || ({} as any);

  if (
    skillId === 'writing'
    && permissions?.permissions_unavailable === true
    && permissions?.writing !== true
    && permissions?.is_admin_override !== true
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

  if (skillId === 'writing' && isWritingLocked(permissions)) {
    card.classList.remove('skeleton');
    card.classList.add('coming-soon');
    card.dataset.locked = 'true';
    card.innerHTML =
      '<div class="head">'
        + '<div class="icon">' + meta.icon + '</div>'
        + '<span class="lock-tag">🔒 Chưa kích hoạt</span>'
      + '</div>'
      + '<h3>' + meta.name + '</h3>'
      + '<p class="desc">Quyền Writing chưa được kích hoạt cho tài khoản này. Liên hệ giáo viên để được hỗ trợ.</p>'
      // Live region exists (empty) before the click so screen readers announce
      // the text when it is filled. Replaces the old browser alert box.
      + '<p class="lock-note" role="status"></p>';
    const lockedAlert = () => {
      const note = card.querySelector<HTMLElement>('.lock-note');
      if (note) note.textContent = 'Bạn chưa có quyền dùng Writing. Hỏi giáo viên hoặc quản trị viên lớp để được mở.';
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); lockedAlert(); }
    };
    card.tabIndex = 0;
    card.addEventListener('click', lockedAlert);
    card.addEventListener('keydown', onKey);
    cleanups.push(() => {
      card.removeEventListener('click', lockedAlert);
      card.removeEventListener('keydown', onKey);
    });
    return;
  }

  if (isSkillComingSoon(data)) {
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

  const formatter = (METRIC_FORMATTERS as Record<string, (s: any) => any>)[skillId];
  if (!formatter) return;
  const m = formatter(data || {});

  const speakingRestricted = skillId === 'speaking' && !hasSpeakingPermission(permissions);
  if (speakingRestricted) card.dataset.practiceLocked = 'true';
  else delete card.dataset.practiceLocked;
  const subMetricHtml = speakingRestricted ? 'Chế độ luyện Speaking chưa kích hoạt' : m.sub;
  const ctaLabel = speakingRestricted ? 'Xem lịch sử' : (data?.primary_cta || meta.name);

  const jsVal = card.querySelector('.js-val');
  if (jsVal) {
    // Chế độ VÁ: thẻ đã render sẵn — cập nhật các span dữ liệu tại chỗ. Bản
    // Next luôn đi nhánh này vì vỏ tĩnh đã dựng đủ các hook `.js-*`.
    setStat(jsVal, m.primary.value);
    const jsUnit = card.querySelector('.js-unit');
    if (jsUnit) jsUnit.textContent = m.primary.unit;
    const jsSub = card.querySelector('.js-sub');
    if (jsSub) jsSub.innerHTML = subMetricHtml;
    const jsActivity = card.querySelector('.js-activity');
    if (jsActivity) jsActivity.textContent = formatRelativeTime(data?.last_activity_at);
    const jsCta = card.querySelector('.js-cta');
    if (jsCta) jsCta.textContent = ctaLabel;
  } else {
    // Chế độ legacy: thẻ skeleton do JS dựng — thay cả innerHTML. Giữ lại để
    // hai bản không rẽ nhánh khác nhau nếu vỏ đổi.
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
      + '<div class="sub-metric">' + subMetricHtml + '</div>'
      + '<div class="footer">'
        + '<span class="last-activity">' + formatRelativeTime(data?.last_activity_at) + '</span>'
        + '<span class="cta">' + ctaLabel + '</span>'
      + '</div>';
  }

  if (data?.primary_cta_url) {
    const pendingLink = card.querySelector<HTMLAnchorElement>('.home-pending-link');
    const ctaText = ctaLabel;
    const cardLabel = meta.name + ' — ' + ctaLabel;

    if (pendingLink) {
      // Avoid nested-interactive `<a>` inside `role="link"` on the outer <article>:
      // promote `.js-cta` / `.cta` into a real sibling anchor and keep the card
      // background clickable via mouse while exposing two clean tab stops.
      card.removeAttribute('role');
      card.removeAttribute('tabindex');
      card.removeAttribute('aria-label');

      const stop = (e: Event) => { e.stopPropagation(); };
      pendingLink.addEventListener('click', stop);
      pendingLink.addEventListener('keydown', stop);
      cleanups.push(() => {
        pendingLink.removeEventListener('click', stop);
        pendingLink.removeEventListener('keydown', stop);
      });

      const ctaEl = card.querySelector<HTMLElement>('.js-cta') || card.querySelector<HTMLElement>('.cta');
      if (ctaEl && ctaEl.tagName !== 'A') {
        const ctaLink = document.createElement('a');
        ctaLink.className = ctaEl.className;
        ctaLink.href = data.primary_cta_url;
        ctaLink.textContent = ctaText;
        ctaLink.setAttribute('aria-label', cardLabel);
        ctaLink.addEventListener('click', stop);
        ctaLink.addEventListener('keydown', stop);
        ctaEl.replaceWith(ctaLink);
        cleanups.push(() => {
          ctaLink.removeEventListener('click', stop);
          ctaLink.removeEventListener('keydown', stop);
        });
      }

      const goCard = (e: MouseEvent) => {
        const target = e.target as HTMLElement | null;
        if (target && typeof target.closest === 'function' && target.closest('a[href]')) return;
        window.location.href = data.primary_cta_url;
      };
      card.addEventListener('click', goCard);
      cleanups.push(() => {
        card.removeEventListener('click', goCard);
      });
    } else {
      const ctaEl = card.querySelector<HTMLElement>('.js-cta') || card.querySelector<HTMLElement>('.cta');
      if (ctaEl && ctaEl.tagName === 'A') {
        const span = document.createElement('span');
        span.className = ctaEl.className;
        span.textContent = ctaText;
        ctaEl.replaceWith(span);
      }
      const go = (e?: Event) => {
        const target = e?.target as HTMLElement | null;
        if (target && typeof target.closest === 'function' && target.closest('a[href]')) return;
        window.location.href = data.primary_cta_url;
      };
      const onKey = (e: KeyboardEvent) => {
        const target = e?.target as HTMLElement | null;
        if (target && typeof target.closest === 'function' && target.closest('a[href]')) return;
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); }
      };
      card.tabIndex = 0;
      card.setAttribute('role', 'link');
      card.setAttribute('aria-label', cardLabel);
      card.addEventListener('click', go);
      card.addEventListener('keydown', onKey);
      cleanups.push(() => {
        card.removeEventListener('click', go);
        card.removeEventListener('keydown', onKey);
      });
    }
  }
}

function hideError() {
  const banner = $('error-banner');
  if (banner) {
    banner.textContent = '';
    banner.classList.add('hidden');
    banner.hidden = true;
  }
}

function hideOnboardingTopicBanner() {
  const banner = $('onboarding-topic-banner');
  if (banner) {
    banner.textContent = '';
    banner.classList.add('hidden');
    banner.hidden = true;
  }
}

function ensureOnboardingTopicBannerHost(): HTMLElement | null {
  let banner = $('onboarding-topic-banner');
  if (banner) return banner;
  const greeting = document.querySelector('.greeting');
  if (!greeting || !greeting.parentNode) return null;
  banner = document.createElement('section');
  banner.id = 'onboarding-topic-banner';
  banner.className = 'onboarding-topic-banner hidden';
  banner.setAttribute('aria-label', 'Gợi ý chủ đề Speaking');
  banner.hidden = true;
  greeting.parentNode.insertBefore(banner, greeting);
  return banner;
}

function renderOnboardingTopicBanner(
  topic: NonNullable<ReturnType<typeof readOnboardingTopic>>,
  onDismiss: () => void,
) {
  const banner = ensureOnboardingTopicBannerHost();
  if (!banner) return;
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

  if (typeof topic.href === 'string' && topic.href.startsWith('/') && !topic.href.startsWith('//')) {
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
  closeBtn.addEventListener('click', onDismiss);
  actions.appendChild(closeBtn);

  banner.appendChild(copy);
  banner.appendChild(actions);
  banner.classList.remove('hidden');
  banner.hidden = false;
}

function renderError(msg: string, onRetry?: () => void) {
  const banner = $('error-banner');
  if (!banner) return;
  banner.textContent = '';
  const textEl = document.createElement('span');
  textEl.className = 'error-banner-msg';
  textEl.textContent = msg;
  banner.appendChild(textEl);
  if (onRetry) {
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'error-banner-retry';
    retryBtn.textContent = 'Thử lại';
    retryBtn.addEventListener('click', () => {
      retryBtn.disabled = true;
      onRetry();
    });
    banner.appendChild(retryBtn);
  }
  banner.classList.remove('hidden');
  banner.hidden = false;
}

function restoreStatLoading() {
  // Not the class count: it has its own request. Marked as loading here, it would be
  // overwritten with "0" when home-summary answers after /api/class/me.
  document.querySelectorAll('.value-num, .js-val:not(#class-strip-todo)').forEach((el) => {
    el.classList.add('is-loading');
    el.textContent = '…';
    el.setAttribute('aria-hidden', 'true');
  });
  const greet = $('greeting-name');
  if (greet) {
    greet.classList.add('is-loading');
    greet.textContent = '…';
    greet.setAttribute('aria-hidden', 'true');
  }
  const openCountEl = $('skills-open-count');
  if (openCountEl) openCountEl.textContent = 'Đang kiểm tra…';
}

function setSkillsOpenMeta(text: string) {
  const el = $('skills-open-count');
  if (el) el.textContent = text;
}

function hideAndResetClassStrip() {
  const strip = $('class-strip') as HTMLElement | null;
  if (strip) strip.hidden = true;
  const stripName = $('class-strip-name');
  if (stripName) stripName.textContent = '—';
  const stripMeta = $('class-strip-meta');
  if (stripMeta) stripMeta.textContent = '';
  const stripTodo = $('class-strip-todo');
  if (stripTodo) stripTodo.textContent = '—';
  const stripAlarm = $('class-strip-alarm') as HTMLElement | null;
  if (stripAlarm) {
    stripAlarm.textContent = '';
    stripAlarm.style.color = '';
  }
}

function resetHomeDom() {
  hideError();
  hideOnboardingTopicBanner();
  restoreStatLoading();
  hideAndResetClassStrip();
  $('mock-hub-grid')?.querySelectorAll('.mock-result-tile').forEach((el) => el.remove());
  SKILLS_ORDER.forEach((id) => {
    const card = document.querySelector<HTMLElement>('[data-skill="' + id + '"]');
    if (!card) return;
    const meta = (SKILL_META as Record<string, any>)[id] || {};
    card.removeAttribute('data-locked');
    card.removeAttribute('data-practice-locked');
    card.classList.remove('coming-soon', 'skeleton');
    card.removeAttribute('role');
    card.removeAttribute('tabindex');
    card.removeAttribute('aria-label');
    const sub = card.querySelector('.js-sub');
    if (sub) sub.textContent = meta.desc || '';
    const activity = card.querySelector('.js-activity');
    if (activity) activity.textContent = '—';
    const ctaEl = card.querySelector<HTMLElement>('.js-cta');
    if (ctaEl) {
      if (ctaEl.tagName === 'A') {
        const span = document.createElement('span');
        span.className = ctaEl.className;
        span.textContent = meta.name || '';
        ctaEl.replaceWith(span);
      } else {
        ctaEl.textContent = meta.name || '';
      }
    }
  });
}

/**
 * Dải "Lớp của tôi" — fetch RIÊNG, cố ý không gộp vào home-summary: học viên
 * không thuộc lớp nào (phần lớn, vào bằng mã đại trà) không phải trả giá cho nó,
 * và một lỗi ở đây không được kéo sập lưới kỹ năng. Lỗi thì dải ở yên trạng thái
 * ẩn — hiện "0 bài cần nộp" từ một request chưa từng trả lời là điều DUY NHẤT nó
 * không bao giờ được nói.
 */
const CLASS_STRIP_REFRESH_MIN_MS = 60_000;

async function loadClassStrip(api: any, cancelled: () => boolean) {
  let data: any;
  try {
    // summary=true: dải chỉ đọc một cái tên và hai con số, còn payload đầy đủ
    // mang theo mọi bài học đã publish — không giới hạn, và phình theo những gì
    // giáo viên viết.
    data = await api.get('/api/class/me?summary=true');
  } catch {
    return;                       // lần đầu giữ ẩn; lần tải lại giữ số máy chủ đã xác nhận trước đó
  }
  if (cancelled()) return;
  if (!data || typeof data !== 'object' || typeof data.has_class !== 'boolean') return;
  const strip = $('class-strip') as HTMLElement | null;
  if (!data.has_class) {
    hideAndResetClassStrip();
    return;
  }

  const p = data.progress;
  const cls = data.class || {};
  const classes = Array.isArray(data.classes) ? data.classes : [];
  const nameEl = $('class-strip-name');
  if (nameEl) nameEl.textContent = classes.length > 1
    ? `${classes.length} lớp đang học` : cls.name || 'Lớp của tôi';
  const metaEl = $('class-strip-meta');
  if (metaEl) metaEl.textContent = classes.length > 1
    ? classes.map((item: any) => item?.name).filter(Boolean).join(' · ')
    : cls.course ? cls.course.name : '';

  // Khối assignments suy giảm nghĩa là ta KHÔNG BIẾT con số. Nói vậy, đừng in
  // ra một con số không ai tính.
  // Máy chủ mới tách `missing` thành hai: `overdue_open` (quá hạn, vẫn nộp
  // được) và `overdue_past` (đã đóng hoặc quá cũ). Máy chủ cũ không gửi hai
  // trường này — khi đó giữ nguyên cách hiện trước đây.
  const split = !!p && typeof p.overdue_open === 'number' && typeof p.overdue_past === 'number';
  const todoEl = $('class-strip-todo');
  if (todoEl) {
    todoEl.textContent = p && p.todo != null
      ? String(split ? p.todo + p.overdue_open : p.todo) : '—';
  }

  const alarm = $('class-strip-alarm') as HTMLElement | null;
  if (alarm) {
    alarm.textContent = '';
    alarm.style.color = '';
    if (split) {
      // Chỉ bài còn nộp được mới mang chữ đỏ. Bài đã đóng xuống dòng xám: học
      // viên không còn nộp được nên không được gọi là việc "cần nộp". Cả thẻ đã
      // là liên kết tới /course/assigned, nơi có nhóm "Quá hạn".
      if (p.overdue_open > 0) {
        const open = document.createElement('span');
        open.id = 'class-strip-overdue-open';
        open.style.color = 'var(--av-warning)';
        open.textContent = p.overdue_open + ' bài quá hạn, vẫn nộp được';
        alarm.appendChild(open);
      }
      if (p.overdue_past > 0) {
        if (alarm.childNodes.length) alarm.appendChild(document.createTextNode(' · '));
        const past = document.createElement('span');
        past.id = 'class-strip-overdue-past';
        past.textContent = p.overdue_past + ' bài cũ đã quá hạn';
        alarm.appendChild(past);
      }
    } else if (p && p.missing > 0) {
      alarm.textContent = p.missing + ' bài quá hạn';
      alarm.style.color = 'var(--av-warning)';
    }
  }
  if (strip) strip.hidden = false;
}

/**
 * Ô kết quả thi thử đã CÔNG BỐ — port của `public/js/home-mock-tiles.js`.
 *
 * VÌ SAO PORT THAY VÌ NẠP TỆP ĐÓ: bản legacy tự chạy lúc `DOMContentLoaded`.
 * Trên trang legacy thứ tự thẻ script bảo đảm `initSupabase` đã chạy trước;
 * trong Next mọi script ngoài đều `defer` còn script nội tuyến chạy lúc parse,
 * nên nó bắn `/api/mock-exams/my-sittings` TRƯỚC khi phiên sẵn sàng → 401 →
 * `api.js:130` đẩy sang `/login` và CẢ TRANG biến mất. Cổng parity authed
 * bắt đúng vậy: `title-mismatch: Trang chủ → Đăng nhập`, 68 phát hiện.
 *
 * Ở đây nó chạy SAU khi `useAuth()` xác nhận đã đăng nhập và `window.api` sẵn
 * sàng, nên không còn cửa sổ nào để bắn request thiếu token.
 *
 * Vẫn best-effort và không chặn: thẻ "bắt đầu thi thử" luôn tự đứng được.
 */
async function renderMockTiles(api: any, cancelled: () => boolean) {
  // Đặt tên `hub` chứ không phải "grid": một biến grid bị phủ định sẽ khiến bộ
  // quét nội dung của Tailwind phát ra một utility important-grid thừa.
  const hub = document.getElementById('mock-hub-grid');
  if (!hub) return;

  // Escaper dùng chung (`window.WC.escapeHtml`, định nghĩa ở api.js) — không
  // thêm escaper riêng cho từng tệp (audit C4).
  const esc = (v: unknown) => {
    const wc = (window as any).WC;
    if (wc && typeof wc.escapeHtml === 'function') return wc.escapeHtml(v);
    return String(v == null ? '' : v).replace(/[&<>"\']/g, (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "\'": '&#39;' } as any)[c]);
  };
  const fmtBand = (v: any) => (v == null || v === '' ? '—' : Number(v).toFixed(1));

  let res: any;
  try {
    res = await api.get('/api/mock-exams/my-sittings');
  } catch {
    return;                       // im lặng — thẻ bắt đầu vẫn hiện
  }
  if (cancelled()) return;

  const sittings = (res && res.sittings) || [];
  const latestOverall = latestReleasedOverall(sittings);
  const released = sittings.filter((s: any) => s && s.released);
  if (latestOverall) {
    const latestIdx = released.findIndex((s: any) => s.sitting_id === latestOverall.sitting_id);
    if (latestIdx > 0) released.unshift(released.splice(latestIdx, 1)[0]);
  }
  hub.querySelectorAll('.mock-result-tile').forEach((el) => el.remove());
  // Mới công bố trước (ưu tiên bài có Overall công bố gần nhất theo released_at).
  released.forEach((s: any) => {
    hub.insertAdjacentHTML('beforeend',
      '<a class="mock-result-tile" href="/tests/mock/result?sitting='
        + encodeURIComponent(s.sitting_id) + '">'
      + '<span class="mock-result-tile__band">' + (mockOverallReady(s) ? fmtBand(s.overall) : '—') + '</span>'
      + '<span class="mock-result-tile__body">'
      + '<span class="mock-result-tile__title">Kết quả: ' + esc(s.title || 'Bài thi thử') + '</span>'
      + '<span class="mock-result-tile__hint">'
      + (mockOverallReady(s) ? 'Xem điểm 4 kỹ năng + chữa bài →' : 'Chưa có Overall · xem điểm từng kỹ năng →')
      + '</span>'
      + '</span></a>');
  });
}

async function loadHome(
  api: any,
  cancelled: () => boolean,
  cleanups: Array<() => void>,
  onRetry: () => void,
) {
  let data: any;
  let permissions: any = null;
  try {
    // Chạy song song — home-summary nặng, permissions rẻ. Lỗi permissions KHÔNG
    // chí mạng: thẻ kỹ năng mặc định render mở khoá và backend vẫn gác thật.
    const results = await Promise.allSettled([
      api.get('/api/student/home-summary'),
      api.get('/api/student/permissions'),
    ]);
    if (cancelled()) return;
    if (results[0].status === 'fulfilled') data = results[0].value;
    else throw results[0].reason;
    // Lời gọi home-summary ở trên chứng minh ta ĐÃ đăng nhập — điều kiện cần để
    // thanh toán một khoản nợ báo-cáo Speaking: POST khi chưa đăng nhập sẽ 401,
    // api.js chuyển hướng về login rồi resolve null, và học viên bị văng ra
    // (Codex review, PR #847). Bắn rồi quên — một lượt thi kẹt không bao giờ
    // được làm chậm trang.
    const debt = (window as any).SpeakingDebt;
    if (debt && typeof debt.retryAll === 'function') debt.retryAll();
    if (results[1].status === 'fulfilled') permissions = results[1].value;
    else console.warn('permissions fetch failed:', results[1].reason);
  } catch (err) {
    console.error('home-summary fetch failed:', err);
    renderError('Không tải được trang chủ. Vui lòng thử lại sau.', onRetry);
    clearStatLoading('—');   // dừng nhấp nháy; '—' = không có dữ liệu (không phải số 0 gây hiểu lầm)
    setSkillsOpenMeta('—');
    return;
  }
  if (!data) return;   // 401 → api.js đã chuyển hướng về login

  hideError();
  renderHero(data);
  SKILLS_ORDER.forEach((id) => renderSkillCard(id, data.skills?.[id], permissions, cleanups));
  // Unread permissions count like a failed permissions call: no "đang mở" claim.
  const readPermissions = permissions && typeof permissions === 'object'
    && permissions.permissions_unavailable !== true ? permissions : null;
  setSkillsOpenMeta(openSkillsLabel(countOpenSkills(data.skills, readPermissions), readPermissions !== null));
  // Ô nào đường render không chạm tới (ví dụ kỹ năng không có formatter) thì
  // cũng không còn đang tải — hiện số 0 thật thay vì nhấp nháy mãi mãi.
  clearStatLoading('0');

  // Báo cho <aver-chrome> biết người dùng đã đăng nhập để link vocab trên thanh
  // điều hướng đổi sang /vocabulary/hub ngay lập tức — khử cuộc đua khi
  // việc dò phiên bất đồng bộ chưa xong mà người dùng đã bấm.
  const chrome = document.querySelector('aver-chrome') as any;
  if (chrome && typeof chrome.setUser === 'function') {
    chrome.setUser({ name: data.student?.name || 'bạn' });
  }
}

export function HomeBehavior() {
  const { status, user } = useAuth();
  const [retryCount, setRetryCount] = useState(0);
  const dismissedTopicRef = useRef<string | null>(null);
  const accountId = status === 'signed-in' ? user?.id || null : null;
  const isLearnerV2 = useSyncExternalStore(
    subscribeAuthMeProfile,
    () => Boolean(accountId) && learnerV2Enabled(getAuthMeProfile(accountId)),
    () => false,
  );

  // Synchronously wipe any previous learner's DOM state before paint on account/auth switch.
  useLayoutEffect(() => () => {
    resetHomeDom();
  }, [status, user?.id]);

  // Keep practice shortcut aligned with the caller's actual learner_v2 flag:
  // v1 users (flag off or unknown) go straight to /speaking rather than
  // bouncing through /practice's stand-in redirect.
  useLayoutEffect(() => {
    const link = $('home-practice-shortcut') as HTMLAnchorElement | null;
    if (!link) return;
    if (isLearnerV2) {
      link.href = '/practice';
      link.textContent = 'Trung tâm luyện tập →';
    } else {
      link.href = '/speaking';
      link.textContent = 'Luyện Speaking →';
    }
  }, [isLearnerV2]);

  // Đọc an toàn ?first_topic= từ /onboarding để hiện banner gợi ý /speaking.
  useEffect(() => {
    if (status !== 'signed-in') {
      hideOnboardingTopicBanner();
      return;
    }
    const topic = readOnboardingTopic(window.location.search);
    const scopeKey = topic ? `${user?.id || ''}:${topic.key}` : null;
    if (!topic || (scopeKey && dismissedTopicRef.current === scopeKey)) {
      hideOnboardingTopicBanner();
      return;
    }
    renderOnboardingTopicBanner(topic, () => {
      dismissedTopicRef.current = scopeKey;
      hideOnboardingTopicBanner();
      if (typeof window.history?.replaceState === 'function') {
        const nextUrl = withoutFirstTopicUrl(window.location.pathname, window.location.search, window.location.hash);
        window.history.replaceState(window.history.state, '', nextUrl);
      }
    });
    return () => {
      hideOnboardingTopicBanner();
    };
  }, [status, user?.id]);

  // Cổng fail-closed (ADR-011): đăng xuất — kể cả refresh hỏng hay bfcache khôi
  // phục sau khi đã thoát — rời trang bằng replace() để nút Back không dựng lại
  // trang riêng tư từ lịch sử. Bản legacy tương ứng: home.html chuyển hướng về
  // login khi không có phiên.
  useEffect(() => {
    if (status === 'signed-out') window.location.replace('/login');
  }, [status]);

  useEffect(() => {
    if (status !== 'signed-in') return;

    let dead = false;
    const cancelled = () => dead;
    const cleanups: Array<() => void> = [];
    const onRetry = () => {
      if (dead) return;
      hideError();
      restoreStatLoading();
      setRetryCount((n) => n + 1);
    };

    (async () => {
      // `api.js` nạp bằng defer nên effect có thể chạy trước nó. Legacy lặp
      // `setTimeout(bootstrap, 30)` vô hạn; ở đây chờ có hạn giờ và báo lỗi ra
      // ngoài nếu quá hạn, để một script hỏng không biến thành trang đứng im.
      const ok = await whenGlobalReady(
        () => typeof (window as any).api?.get === 'function',
        'window.api (home)',
      );
      if (dead) return;
      if (!ok) {
        renderError('Không tải được trang chủ. Vui lòng thử lại sau.', onRetry);
        clearStatLoading('—');
        setSkillsOpenMeta('—');
        return;
      }
      const api = (window as any).api;
      // Bắn ở đây, KHÔNG nằm trong loadHome(): /api/student/home-summary là một
      // endpoint không liên quan, và treo dải lớp vào thành công của nó từng làm
      // một lỗi ở đó cướp mất đường duy nhất tới trang lớp của học viên.
      let classStripInFlight = false;
      let lastClassStripAttemptAt = 0;
      const triggerClassStrip = () => {
        if (dead || classStripInFlight) return;
        classStripInFlight = true;
        lastClassStripAttemptAt = Date.now();
        void loadClassStrip(api, cancelled).finally(() => {
          classStripInFlight = false;
        });
      };
      const onVisibilityChange = () => {
        if (dead || document.visibilityState !== 'visible') return;
        if (classStripInFlight) return;
        if (Date.now() - lastClassStripAttemptAt < CLASS_STRIP_REFRESH_MIN_MS) return;
        triggerClassStrip();
      };
      document.addEventListener('visibilitychange', onVisibilityChange);
      cleanups.push(() => document.removeEventListener('visibilitychange', onVisibilityChange));

      triggerClassStrip();
      renderMockTiles(api, cancelled);
      await loadHome(api, cancelled, cleanups, onRetry);
    })();

    return () => {
      dead = true;
      cleanups.forEach((fn) => fn());
    };
  }, [status, user?.id, retryCount]);

  return null;
}
