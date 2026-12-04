import { internalHref } from './internal-href.mjs';

function intOr(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.trunc(num) : fallback;
}

export function normalizeSelfPracticeEligibility(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const limit = Math.max(1, intOr(raw.limit, 1));
  const used = Math.max(0, intOr(raw.used, 0));
  const remaining = Math.max(0, raw.remaining != null ? intOr(raw.remaining, 0) : limit - used);
  const activeSessions = Array.isArray(raw.active_sessions)
    ? raw.active_sessions
        .filter((item) => item && typeof item === 'object' && typeof item.session_id === 'string' && typeof item.prompt_id === 'string')
        .map((item) => ({
          sessionId: String(item.session_id),
          promptId: String(item.prompt_id),
          status: String(item.status || 'in_progress'),
          wordCount: intOr(item.word_count, 0),
          updatedAt: typeof item.updated_at === 'string' ? item.updated_at : null,
        }))
    : [];
  return {
    enabled: raw.enabled === true,
    eligible: raw.eligible === true,
    reason: typeof raw.reason === 'string' ? raw.reason : null,
    limit,
    used,
    remaining,
    quotaDate: typeof raw.quota_date === 'string' ? raw.quota_date : null,
    resetAt: typeof raw.reset_at === 'string' ? raw.reset_at : null,
    activeSessions,
  };
}

export function selfPracticeQuotaBannerText(elig) {
  if (!elig || !elig.enabled) return null;
  if (!elig.eligible) {
    if (elig.reason === 'writing_permission_required' || elig.reason === 'no_student_profile' || elig.reason === 'student_archived') {
      return {
        tone: 'muted',
        text: 'Tài khoản cần có quyền Writing để viết bài tự luyện từ Kho đề.',
      };
    }
    return null;
  }
  if (elig.remaining > 0) {
    return {
      tone: 'available',
      text: `Hôm nay còn ${elig.remaining}/${elig.limit} bài tự luyện · Chấm AI ngay`,
    };
  }
  return {
    tone: 'locked',
    text: `Hôm nay bạn đã viết đủ ${elig.limit} bài tự luyện · Mai bạn viết tiếp được (làm mới lúc 00:00). Bài giao của lớp vẫn nộp bình thường.`,
  };
}

export function formatElapsedCountUp(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

export function selfPracticeRetryHref(essay) {
  if (!essay || typeof essay !== 'object') return null;
  if (essay.retry_eligible !== true) return null;
  const promptId = typeof essay.retry_prompt_id === 'string' ? essay.retry_prompt_id.trim() : '';
  if (!promptId) return null;
  return internalHref(`/writing/dashboard?self_practice_prompt_id=${encodeURIComponent(promptId)}`);
}
