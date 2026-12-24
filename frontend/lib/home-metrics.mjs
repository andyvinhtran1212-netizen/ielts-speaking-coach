// Phần THUẦN của trang chủ học viên — tách khỏi `home-behavior.tsx` có chủ ý.
//
// VÌ SAO LÀ `.mjs` RIÊNG: `node --test` không nạp được `.tsx`, nên logic nằm
// trong component sẽ chỉ được "chặn bằng regex trên mã nguồn" — cách chốt yếu mà
// một vòng review trước đã bác. Đây đúng là khuôn `lib/when-global-ready.mjs`.
//
// Những hàm này port SÁT NGHĨA `public/js/home.js`. Bản legacy phơi chúng ra
// `window.__home` cho `tests/home.test.js`; bản Next phơi qua export. Hai bộ
// test chạy CÙNG bộ ca (`tests/home-metrics.test.mjs`) — lệch nhau là parity
// gãy, nên sửa một bên thì phải sửa cả hai.

export const SKILLS_ORDER = [
  'writing', 'speaking', 'grammar', 'vocabulary', 'reading', 'listening',
];

/** Metadata tĩnh mỗi kỹ năng — chép nguyên từ `home.js`. */
export const SKILL_META = {
  writing: { icon: '✍︎', name: 'Writing', desc: 'Bài luận Task 1 & Task 2 với feedback chi tiết.' },
  speaking: { icon: '🎙', name: 'Speaking', desc: 'Luyện nói 3 phần và nhận điểm band tự động.' },
  grammar: { icon: '✦', name: 'Grammar', desc: 'Bài học ngữ pháp dành cho IELTS.' },
  vocabulary: { icon: '⌗', name: 'Vocabulary', desc: 'Wallet từ vựng cá nhân + flashcard SRS.' },
  reading: { icon: '✸', name: 'Reading', desc: 'Bài đọc IELTS với phân tích cấu trúc đoạn và chiến lược tìm ý chính.' },
  listening: { icon: '◐', name: 'Listening', desc: 'Bài nghe với note-taking pattern và phân tích bẫy đáp án.' },
};

/**
 * Chép nguyên `formatRelativeTime` của legacy, kể cả nhánh `diffDays < 0`
 * (mốc ở tương lai) trả 'Hôm nay' — trông như thừa nhưng lệch giờ máy khách là
 * có thật, và đổi ở đây là làm lệch parity.
 */
export function formatRelativeTime(isoString) {
  if (!isoString) return 'Chưa có hoạt động';
  const date = new Date(isoString);
  if (isNaN(date.getTime())) return 'Chưa có hoạt động';
  const diffMs = Date.now() - date.getTime();
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

  if (diffDays < 0) return 'Hôm nay';
  if (diffDays === 0) return 'Hôm nay';
  if (diffDays === 1) return 'Hôm qua';
  if (diffDays < 7) return diffDays + ' ngày trước';
  if (diffDays < 30) return Math.floor(diffDays / 7) + ' tuần trước';
  if (diffDays < 365) return Math.floor(diffDays / 30) + ' tháng trước';
  return Math.floor(diffDays / 365) + ' năm trước';
}

const BAND_NOT_READY = 'Chưa đủ bài để ước lượng band';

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
    sub: banded > 0 ? banded + ' đề đủ 40 câu đã làm' : BAND_NOT_READY,
  };
}

/**
 * Một formatter mỗi kỹ năng. Giữ dạng BẢNG như legacy: bật Reading/Listening
 * sang active về sau là thêm một khoá, không phải sửa một câu switch.
 */
export const METRIC_FORMATTERS = {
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
          + inProgress + ' đang chờ</a>',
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
          + label + '</a>',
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
      sub,
    };
  },
  vocabulary(s) {
    const unavailable = Array.isArray(s.unavailable) ? s.unavailable : [];
    const dueUnavailable = s.flashcards_due === null || unavailable.includes('flashcards_due');
    const due = dueUnavailable ? null : (s.flashcards_due || 0);
    // `words_learned` là HỢP của ví cá nhân và phần thuộc qua Quick-Check, nên
    // dòng phụ phải gọi đúng nguồn con số — gọi chung là "Wallet từ vựng cá
    // nhân" từng báo với người chỉ làm quiz rằng ví rỗng của họ có 136 từ
    // (Codex review, PR #876).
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
    return { primary: { value: quizUnavailable && !wallet ? '—' : String(s.words_learned || 0), unit: 'từ' }, sub };
  },
  // G02-T04 (FR-02-003): a Reading/Listening band is shown only once the
  // backend says enough full (40-question) tests carry one (`band_ready`). The
  // number is the latest full test's band, so the sub-line says exactly that
  // instead of pairing it with a count of every exercise done.
  reading(s) {
    return bandOrCount(s, 'Luyện đọc với bài kiểm tra IELTS thực tế');
  },
  listening(s) {
    return bandOrCount(s, 'Luyện nghe với dictation và comprehension');
  },
};

/**
 * G02-T05 (FR-02-004): whether the Home mock-result tile may show an Overall.
 * Only once the backend says enough of the four skills carry a band; a
 * sitting payload without `banded_skill_count` (older backend) never shows one.
 */
export function mockOverallReady(s) {
  if (!s || typeof s.banded_skill_count !== 'number') return false;
  const need = typeof s.overall_min_skills === 'number' ? s.overall_min_skills : 4;
  return s.banded_skill_count >= need && s.overall != null && s.overall !== '';
}

function releaseTimestamp(s) {
  if (!s || typeof s.released_at !== 'string' || !s.released_at) return Number.NEGATIVE_INFINITY;
  const ms = Date.parse(s.released_at);
  return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
}

/**
 * Pick the most recently released mock sitting whose backend readiness confirms
 * an Overall (`banded_skill_count >= overall_min_skills`), ordered by
 * `released_at` (not API `created_at` order). Shared by Home, `/progress`,
 * and `/tests/mock/result` prior-sitting comparison.
 *
 * @param {unknown} sittings
 * @param {{ excludeSittingId?: string | null, beforeReleasedAt?: string | number | null }} [options]
 */
export function latestReleasedOverall(sittings, options = {}) {
  const excludeSittingId = typeof options?.excludeSittingId === 'string' && options.excludeSittingId.trim()
    ? options.excludeSittingId.trim()
    : null;
  const beforeRaw = options?.beforeReleasedAt;
  const beforeMs = beforeRaw == null || beforeRaw === ''
    ? Number.NaN
    : (typeof beforeRaw === 'number' ? beforeRaw : Date.parse(String(beforeRaw)));
  const list = Array.isArray(sittings)
    ? sittings
    : Array.isArray(sittings?.sittings)
      ? sittings.sittings
      : [];
  let best = null;
  let bestTime = Number.NEGATIVE_INFINITY;
  for (const s of list) {
    if (!s || s.released !== true || !mockOverallReady(s)) continue;
    if (excludeSittingId && String(s.sitting_id ?? '') === excludeSittingId) continue;
    const overall = Number(s.overall);
    if (!Number.isFinite(overall) || overall < 0 || overall > 9) continue;
    const ts = releaseTimestamp(s);
    if (Number.isFinite(beforeMs) && (!Number.isFinite(ts) || ts > beforeMs)) continue;
    if (!best || ts > bestTime) {
      best = { ...s, overall };
      bestTime = ts;
    }
  }
  return best;
}

export function isSkillComingSoon(skillData) {
  return Boolean(skillData && skillData.status === 'coming_soon');
}

export function isWritingLocked(permissions) {
  if (!permissions || typeof permissions !== 'object') return false;
  if (permissions.permissions_unavailable === true) return false;
  if (permissions.is_admin_override === true) return false;
  return permissions.writing === false;
}

export function hasSpeakingPermission(permissions) {
  if (!permissions || typeof permissions !== 'object') return true;
  if (permissions.is_admin_override === true) return true;
  return !(
    permissions.speaking_practice_single === false
    && permissions.speaking_practice_part === false
    && permissions.speaking_practice_full === false
  );
}

export function isSkillOpenOnHome(skillId, skillData, permissions) {
  if (isSkillComingSoon(skillData)) return false;
  if (skillId === 'writing' && isWritingLocked(permissions)) return false;
  if (skillId === 'speaking' && !hasSpeakingPermission(permissions)) return false;
  return true;
}

export function countOpenSkills(skillsById, permissions, order = SKILLS_ORDER) {
  return order.filter((id) => isSkillOpenOnHome(id, skillsById?.[id], permissions)).length;
}

export function openSkillsLabel(count, permissionsAvailable = true) {
  return permissionsAvailable ? `${count} kỹ năng đang mở` : `${count} kỹ năng`;
}

export const ONBOARDING_TOPICS = {
  work: 'Công việc & Nghề nghiệp',
  technology: 'Công nghệ & Xã hội số',
  education: 'Giáo dục & Học tập',
};

/**
 * Đọc tham số `?first_topic=` từ `/onboarding` theo danh sách cho phép cố định.
 * Tham số lạ hoặc mã hoá lỗi bị bỏ qua (fail-closed) thay vì dựng chuỗi bất kỳ.
 */
export function readOnboardingTopic(search) {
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
    } catch {
      return null;
    }
  }
  const key = String(raw || '').trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(ONBOARDING_TOPICS, key)) return null;
  const label = ONBOARDING_TOPICS[key];
  return {
    key,
    label,
    title: 'Chủ đề mở đầu bạn đã chọn',
    body: `Vào Speaking và chọn một đề thuộc chủ đề ${label} để bắt đầu buổi đầu tiên.`,
    ctaLabel: 'Vào luyện Speaking →',
    href: '/speaking',
  };
}

export function withoutFirstTopicUrl(pathname, search, hash) {
  const base = typeof pathname === 'string' && pathname.startsWith('/') && !pathname.startsWith('//')
    ? pathname
    : '/home';
  const safeHash = typeof hash === 'string' && hash.startsWith('#') ? hash : '';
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
    } catch {
      // Giữ nguyên tham số không liên quan dù encoding lạ.
    }
    if (decodedKey !== 'first_topic') kept.push(pair);
  }
  return base + (kept.length ? '?' + kept.join('&') : '') + safeHash;
}
