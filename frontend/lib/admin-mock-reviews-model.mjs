const TEXT = (value) => typeof value === 'string' ? value.trim() : '';
const SKILLS = Object.freeze(['listening', 'reading', 'writing', 'speaking']);
const SKILL_LABELS = Object.freeze({ listening: 'Listening', reading: 'Reading', writing: 'Writing', speaking: 'Speaking' });
const REVIEW_STATUSES = new Set(['queued', 'claimed', 'edited', 'reviewed', 'released']);
const ESSAY_STATUSES = new Set(['pending', 'grading', 'graded', 'reviewed', 'delivered', 'failed']);

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function count(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function band(value) {
  const parsed = finite(value);
  return parsed != null && parsed >= 0 && parsed <= 9 ? parsed : null;
}

function nullableId(value) {
  if (value == null) return null;
  return TEXT(value) || null;
}

function displayText(value) {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value) && value.every((item) => ['string', 'number', 'boolean'].includes(typeof item))) return value.map(String).join(', ');
  return '';
}

function skillFlags(raw) {
  if (raw == null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;
  const result = {};
  for (const skill of SKILLS) if (raw[skill] === true) result[skill] = true;
  return result;
}

// PC-J146: the skills a roster row's retest picker may tick. Absent (an older
// backend) → null, meaning every box stays enabled as before; present but not a
// list → malformed row.
function retestSkillList(raw) {
  if (raw == null) return null;
  if (!Array.isArray(raw)) return undefined;
  return SKILLS.filter((skill) => raw.includes(skill));
}

function lrSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const score = raw.score == null ? null : count(raw.score);
  const max = raw.max == null ? null : count(raw.max);
  const estimate = raw.band == null ? null : band(raw.band);
  if ((raw.score != null && score == null) || (raw.max != null && max == null) || (raw.band != null && estimate == null)) return null;
  return { score, max, band: estimate };
}

function writingSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const task1Wc = raw.task1_wc == null ? null : count(raw.task1_wc);
  const task2Wc = raw.task2_wc == null ? null : count(raw.task2_wc);
  const estimate = raw.band == null ? null : band(raw.band);
  if ((raw.task1_wc != null && task1Wc == null) || (raw.task2_wc != null && task2Wc == null) || (raw.band != null && estimate == null)) return null;
  return {
    task1Wc,
    task2Wc,
    task1EssayId: nullableId(raw.task1_essay_id),
    task2EssayId: nullableId(raw.task2_essay_id),
    band: estimate,
    bandIsFinal: raw.band_is_final === true,
  };
}

function speakingSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const sessions = count(raw.count);
  const estimate = raw.band == null ? null : band(raw.band);
  if (sessions == null || (raw.band != null && estimate == null)) return null;
  return { count: sessions, band: estimate, bandIsFinal: raw.band_is_final === true };
}

function normalizeBandMismatches(raw) {
  if (raw === undefined) return null;
  if (!Array.isArray(raw)) return null;
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const skill = TEXT(item.skill);
    const finalBand = band(item.final);
    const gradedBand = band(item.graded);
    if (!SKILLS.includes(skill) || finalBand == null || gradedBand == null) continue;
    out.push({ skill, final: finalBand, graded: gradedBand });
  }
  return out;
}

function normalizeWritingLabels(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const slot of ['task1', 'task2']) {
    const label = TEXT(raw[slot]);
    if (label) out[slot] = label;
  }
  return Object.keys(out).length ? out : null;
}

function normalizeBlankableReasons(raw, blankableSkills) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const allowed = new Set(blankableSkills);
  const out = {};
  for (const skill of SKILLS) {
    if (!allowed.has(skill)) continue;
    const reason = TEXT(raw[skill]);
    if (reason) out[skill] = reason;
  }
  return out;
}

export function bandMismatchFieldText(detail, skill) {
  const list = detail?.review?.bandMismatches;
  if (!Array.isArray(list)) return '';
  const hit = list.find((item) => item.skill === skill);
  if (!hit) return '';
  return `Bài chấm đang là ${hit.graded.toFixed(1)}, khác band đã chốt ${hit.final.toFixed(1)}.`;
}

export function speakingSavedMismatchText(detail) {
  const list = detail?.review?.bandMismatches;
  if (!Array.isArray(list)) return null;
  const hit = list.find((item) => item.skill === 'speaking');
  if (!hit) return null;
  return `Đã lưu bài chấm Speaking ${hit.graded.toFixed(1)}. Band đã chốt vẫn là ${hit.final.toFixed(1)}. Muốn đổi, bạn sửa ô Speaking rồi bấm Lưu & chốt band.`;
}

export function releaseMismatchSummary(rows) {
  if (!Array.isArray(rows) || !rows.length) return { unknown: false, lines: [], remaining: 0 };
  if (rows.some((row) => row?.bandMismatches === null || row?.bandMismatches === undefined)) {
    return { unknown: true, lines: [], remaining: 0 };
  }
  const allLines = [];
  for (const row of rows) {
    const list = Array.isArray(row.bandMismatches) ? row.bandMismatches : [];
    if (!list.length) continue;
    const parts = list.map((m) => `${SKILL_LABELS[m.skill] || m.skill} chốt ${m.final.toFixed(1)}, bài chấm ${m.graded.toFixed(1)}`);
    allLines.push(`${row.studentName || '—'}: ${parts.join('; ')}`);
  }
  return {
    unknown: false,
    lines: allLines.slice(0, 5),
    remaining: Math.max(0, allLines.length - 5),
  };
}

function shortWritingTag(label, fallback) {
  const text = TEXT(label);
  if (!text) return fallback;
  return text.replace(/^Task\s+/i, 'T');
}

/**
 * @param {{ task1Wc?: number | null; task2Wc?: number | null; band?: number | null; bandIsFinal?: boolean }} row
 * @param {Record<string, string> | null | undefined} [labels]
 * @returns {string}
 */
export function formatWritingText(row, labels = null) {
  const validLabels = normalizeWritingLabels(labels);
  const slotDefs = [
    ['task1', 'T1', row?.task1Wc],
    ['task2', 'T2', row?.task2Wc],
  ];
  const hasAnyWc = slotDefs.some(([, , wc]) => wc != null);
  const countParts = [];
  if (hasAnyWc) {
    for (const [slot, fallback, wc] of slotDefs) {
      // A one-task exam still saves word_count 0 for the slot it never used.
      if (validLabels && !validLabels[slot] && !wc) continue;
      const tag = validLabels?.[slot] ? shortWritingTag(validLabels[slot], fallback) : fallback;
      countParts.push(`${tag} ${wc ?? '—'}`);
    }
  }
  const counts = countParts.length ? `${countParts.join(' · ')} từ` : '';
  const score = row?.band == null ? '' : `${row.bandIsFinal ? '' : '~'}B${row.band.toFixed(1)}`;
  return [counts, score].filter(Boolean).join(' · ') || '—';
}

// 1248/1252 (D-1640 / D-1648): unfinished Writing task items for release warning
// and inline skip-grading. Accepts both `{label, essay_id, can_skip}` objects
// and legacy string labels (defaulting `essayId: null, canSkip: false`).
// Absent (older backend), null (read failed), or malformed → null (unknown).
function writingPendingList(raw) {
  if (!Array.isArray(raw)) return null;
  const out = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      const label = item.trim();
      if (!label) return null;
      out.push({ label, essayId: null, canSkip: false });
      continue;
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const label = TEXT(item.label);
    if (!label) return null;
    const hasEssayId = item.essay_id !== undefined && item.essay_id !== null;
    const essayId = hasEssayId ? nullableId(item.essay_id) : null;
    if (hasEssayId && !essayId) return null;
    out.push({ label, essayId, canSkip: Boolean(essayId) && item.can_skip === true });
  }
  return out;
}

export function normalizeReviewRoster(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.roster)) return null;
  const rows = [];
  const seen = new Set();
  let malformedCount = 0;
  for (const item of raw.roster) {
    if (!item || typeof item !== 'object') { malformedCount += 1; continue; }
    const sittingId = TEXT(item.sitting_id);
    const reviewId = nullableId(item.review_id);
    const reviewStatus = item.review_status == null ? null : TEXT(item.review_status);
    const listening = lrSnapshot(item.listening);
    const reading = lrSnapshot(item.reading);
    const writing = writingSnapshot(item.writing);
    const speaking = speakingSnapshot(item.speaking);
    const flags = skillFlags(item.retest_flags);
    const retestSkills = retestSkillList(item.retest_skills);
    if (!sittingId || seen.has(sittingId) || (reviewStatus && !REVIEW_STATUSES.has(reviewStatus)) || !listening || !reading || !writing || !speaking || !flags || retestSkills === undefined) {
      malformedCount += 1; continue;
    }
    seen.add(sittingId);
    rows.push({
      sittingId,
      reviewId,
      studentName: TEXT(item.student_name) || '—',
      sittingStatus: TEXT(item.sitting_status),
      listening,
      reading,
      writing,
      speaking,
      reviewStatus,
      releaseIncomplete: item.release_incomplete === true,
      claimed: item.claimed === true,
      needsRetest: item.needs_retest === true,
      // MOCKLRONLY-0104: both absent on an older backend → false, so the roster
      // keeps its previous behaviour until the new contract is deployed.
      writingNotApplicable: item.writing_not_applicable === true,
      writingNaEligible: item.writing_na_eligible === true,
      writingPending: Object.prototype.hasOwnProperty.call(item, 'writing_pending')
        ? writingPendingList(item.writing_pending)
        : null,
      retestFlags: flags,
      retestSkills,
      bandMismatches: normalizeBandMismatches(item.band_mismatches),
    });
  }
  return { rows, malformedCount, writingLabels: normalizeWritingLabels(raw.writing_labels) };
}

// PC-J28: roster rows and the retest-flags ACK carry only `true` flags, so an
// unticked skill is absent rather than `false`. A missing/non-object source is
// never a confirmation.
export function retestFlagConfirmed(raw, skill, value) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  return (raw[skill] === true) === value;
}

export function retestSkillTickable(row, skill) {
  return !Array.isArray(row?.retestSkills) || row.retestSkills.includes(skill);
}

// The backend's 422 for ticking a skill the sitting does not carry. Its message
// names the skill and is shown verbatim; any other failure returns null so the
// caller keeps its generic readback notice.
export function retestSkillRefusal(caught) {
  const detail = caught && typeof caught === 'object' ? caught.detail : null;
  if (caught?.status !== 422 || !detail || typeof detail !== 'object' || detail.error !== 'skill_not_in_sitting') return null;
  return TEXT(detail.message) || null;
}

export function normalizeRetestSummary(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.students) || typeof raw.per_skill !== 'object') return null;
  const totalSittings = count(raw.total_sittings);
  const reviewedSittings = count(raw.reviewed_sittings);
  const needsRetestCount = count(raw.needs_retest_count);
  const perSkill = {};
  if (totalSittings == null || reviewedSittings == null || needsRetestCount == null) return null;
  for (const skill of SKILLS) {
    const value = count(raw.per_skill[skill]);
    if (value == null) return null;
    perSkill[skill] = value;
  }
  const students = [];
  const seen = new Set();
  for (const item of raw.students) {
    if (!item || typeof item !== 'object') return null;
    const sittingId = TEXT(item.sitting_id);
    if (!sittingId || seen.has(sittingId) || !Array.isArray(item.skills)) return null;
    const skills = item.skills.map(TEXT);
    if (skills.some((skill) => !SKILLS.includes(skill)) || new Set(skills).size !== skills.length) return null;
    seen.add(sittingId);
    students.push({ sittingId, userId: nullableId(item.user_id), studentName: TEXT(item.student_name) || '—', skills });
  }
  return { totalSittings, reviewedSittings, needsRetestCount, perSkill, students };
}

function normalizeBandMap(raw) {
  if (raw == null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;
  const result = {};
  for (const key of [...SKILLS, 'overall']) {
    if (raw[key] == null) continue;
    const value = band(raw[key]);
    if (value == null) return null;
    result[key] = value;
  }
  return result;
}

function normalizeReview(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = TEXT(raw.id);
  const sittingId = TEXT(raw.sitting_id);
  const status = TEXT(raw.status);
  const finalBands = normalizeBandMap(raw.final_bands);
  const flags = skillFlags(raw.retest_flags);
  if (!id || !sittingId || !REVIEW_STATUSES.has(status) || !finalBands || !flags) return null;
  return {
    id,
    sittingId,
    status,
    claimedBy: nullableId(raw.claimed_by),
    aiDraft: raw.ai_draft && typeof raw.ai_draft === 'object' && !Array.isArray(raw.ai_draft) ? raw.ai_draft : {},
    finalBands,
    perSkillNotes: raw.per_skill_notes && typeof raw.per_skill_notes === 'object' && !Array.isArray(raw.per_skill_notes) ? raw.per_skill_notes : {},
    retestFlags: flags,
    examinerComment: TEXT(raw.examiner_comment_vi),
    bandMismatches: normalizeBandMismatches(raw.band_mismatches),
  };
}

function normalizeSitting(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = TEXT(raw.id);
  if (!id) return null;
  const writing = {};
  if (raw.writing_submission != null) {
    if (typeof raw.writing_submission !== 'object' || Array.isArray(raw.writing_submission)) return null;
    for (const task of ['task1', 'task2']) {
      const source = raw.writing_submission[task];
      if (source == null) continue;
      if (typeof source !== 'object' || Array.isArray(source)) return null;
      const wordCount = source.word_count == null ? null : count(source.word_count);
      if (source.word_count != null && wordCount == null) return null;
      writing[task] = { text: TEXT(source.text), word_count: wordCount };
    }
  }
  if (raw.speaking_session_ids != null && !Array.isArray(raw.speaking_session_ids)) return null;
  const speakingSessionIds = (raw.speaking_session_ids || []).map(TEXT);
  if (speakingSessionIds.some((id) => !id) || new Set(speakingSessionIds).size !== speakingSessionIds.length) return null;
  return {
    id,
    studentName: TEXT(raw.student_name) || '—',
    status: TEXT(raw.status),
    listeningAttemptId: nullableId(raw.listening_attempt_id),
    readingAttemptId: nullableId(raw.reading_attempt_id),
    essayTask1Id: nullableId(raw.essay_task1_id),
    essayTask2Id: nullableId(raw.essay_task2_id),
    speakingSessionIds,
    writingSubmission: writing,
  };
}

function normalizeSpeakingMachineBands(raw) {
  if (raw == null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const sessionCount = count(raw.session_count);
  if (sessionCount == null) return undefined;
  const result = { sessionCount };
  for (const key of ['fc', 'lr', 'gra', 'p', 'overall']) {
    if (raw[key] == null) {
      result[key] = null;
      continue;
    }
    const value = band(raw[key]);
    if (value == null) return undefined;
    result[key] = value;
  }
  return result;
}

export function speakingMachineBandsText(bands) {
  if (!bands || typeof bands !== 'object') return null;
  if (
    bands.fc == null ||
    bands.lr == null ||
    bands.gra == null ||
    bands.p == null ||
    !(bands.sessionCount > 0)
  ) {
    return null;
  }
  return `Điểm máy (tham khảo, AI chấm): FC ${bands.fc.toFixed(1)} · LR ${bands.lr.toFixed(1)} · GRA ${bands.gra.toFixed(1)} · P ${bands.p.toFixed(1)} · từ ${bands.sessionCount} session`;
}

export function normalizeReviewDetail(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.required_skills) || !Array.isArray(raw.blankable_skills)) return null;
  const review = normalizeReview(raw.review);
  const sitting = normalizeSitting(raw.sitting);
  const speakingMachineBands = normalizeSpeakingMachineBands(raw.speaking_machine_bands);
  const requiredSkills = raw.required_skills.map(TEXT);
  const blankableSkills = raw.blankable_skills.map(TEXT);
  if (!review || !sitting || speakingMachineBands === undefined || review.sittingId !== sitting.id || !requiredSkills.length || requiredSkills.some((skill) => !SKILLS.includes(skill)) || new Set(requiredSkills).size !== requiredSkills.length || blankableSkills.some((skill) => !requiredSkills.includes(skill)) || new Set(blankableSkills).size !== blankableSkills.length) return null;
  const blankableReasons = normalizeBlankableReasons(raw.blankable_reasons, blankableSkills);
  const writingLabels = normalizeWritingLabels(raw.writing_labels);
  return { review, sitting, requiredSkills, blankableSkills, blankableReasons, speakingMachineBands, writingLabels, releaseIncomplete: raw.release_incomplete === true };
}

export function draftBandOf(draft, skill) {
  const value = draft?.[skill];
  if (typeof value === 'number') return band(value);
  if (!value || typeof value !== 'object') return null;
  return band(value.band);
}

export function reviewBandSkills(detail) {
  if (!detail) return [];
  const skills = [...detail.requiredSkills];
  const liveSpeaking = detail.review.aiDraft?.speaking != null || detail.review.perSkillNotes?.speaking != null;
  if (liveSpeaking && !skills.includes('speaking')) skills.push('speaking');
  return skills;
}

export function initialBandDraft(detail) {
  const result = {};
  for (const skill of reviewBandSkills(detail)) {
    const value = detail.review.finalBands[skill] ?? draftBandOf(detail.review.aiDraft, skill);
    result[skill] = value == null ? '' : String(value);
  }
  return result;
}

// The caption under each band box (restored from the retired console). A box
// says where a pre-filled band came from; a blankable box says WHY it may stay
// empty (L/R fell off the published table, Writing has no two graded essays),
// and that Overall goes blank with it; a box with no draft that must be typed
// says so (Speaking is the real case, Codex review #782). A confirmed band gets
// no caption.
export const BAND_SOURCE = Object.freeze({
  listening: 'Tự tính từ số câu đúng',
  reading: 'Tự tính từ số câu đúng',
  writing: 'Gợi ý từ hai bài đã chấm',
  speaking: 'Bài chấm trực tiếp',
});

export function bandCaption(detail, skill) {
  if (!detail) return '';
  const saved = detail.review.finalBands[skill] != null;
  if (!saved && draftBandOf(detail.review.aiDraft, skill) != null) return BAND_SOURCE[skill] || 'Tự tính';
  if (detail.blankableSkills.includes(skill)) {
    const reason = detail.blankableReasons?.[skill] || null;
    if (skill === 'writing') {
      return reason === 'custom_writing'
        ? 'Kỳ này không tự tính band Writing. Bạn nhập, hoặc để trống (overall sẽ để trống theo).'
        : 'Chưa chấm đủ 2 bài nên không tính được band — có thể để trống (overall sẽ để trống theo).';
    }
    return reason === 'short_paper'
      ? 'Kỳ này báo điểm thô, không có band. Bạn có thể để trống (overall sẽ để trống theo).'
      : 'Điểm thô không có band trong bảng IELTS — có thể để trống (overall sẽ để trống theo).';
  }
  return saved ? '' : 'Chưa có band tự tính — cần bạn nhập.';
}

export function buildFinalBandsPayload(detail, draft, flags, comment) {
  if (!detail) return { ok: false, error: 'Chưa có hồ sơ canonical.' };
  const finalBands = {};
  for (const skill of reviewBandSkills(detail)) {
    const text = TEXT(draft?.[skill]);
    if (!text) {
      if (!detail.blankableSkills.includes(skill)) return { ok: false, error: `Còn thiếu band ${skill}.` };
      continue;
    }
    const value = Number(text);
    if (!Number.isFinite(value) || value < 0 || value > 9 || Math.abs(value * 2 - Math.round(value * 2)) > 1e-9) return { ok: false, error: `Band ${skill} phải từ 0–9 theo bước 0.5.` };
    finalBands[skill] = value;
  }
  const retestFlags = {};
  for (const skill of reviewBandSkills(detail)) retestFlags[skill] = flags?.[skill] === true;
  const trimmedComment = TEXT(comment);
  const hadComment = Boolean(TEXT(detail.review?.examinerComment));
  return { ok: true, value: { final_bands: finalBands, examiner_comment_vi: trimmedComment || (hadComment ? '' : null), retest_flags: retestFlags } };
}

export function overallPreview(detail, draft) {
  const values = [];
  for (const skill of reviewBandSkills(detail)) {
    const text = TEXT(draft?.[skill]);
    if (!text) {
      if (detail.requiredSkills.includes(skill)) return null;
      continue;
    }
    const value = Number(text);
    if (!Number.isFinite(value)) return null;
    values.push(value);
  }
  if (!values.length) return null;
  return Math.max(0, Math.min(9, Math.floor((values.reduce((a, b) => a + b, 0) / values.length) * 2 + 0.5 + 1e-9) / 2));
}

export function normalizeBulkAck(raw, successKey) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw[successKey]) || !Array.isArray(raw.skipped)) return null;
  const successes = raw[successKey].map(TEXT);
  const skipped = raw.skipped.map((row) => row && typeof row === 'object' ? { sittingId: TEXT(row.sitting_id), reason: TEXT(row.reason) } : null);
  if (successes.some((id) => !id) || new Set(successes).size !== successes.length || skipped.some((row) => !row?.sittingId || !row.reason)) return null;
  return { successes, skipped };
}

export function normalizeEssayStatus(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const status = TEXT(raw.status);
  return ESSAY_STATUSES.has(status) ? { status } : null;
}

export function normalizeSkillReview(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.review)) return null;
  const score = count(raw.score);
  const maxScore = count(raw.max_score);
  const bandEstimate = raw.band_estimate == null ? null : band(raw.band_estimate);
  if (score == null || maxScore == null || score > maxScore || (raw.band_estimate != null && bandEstimate == null)) return null;
  const review = [];
  for (const item of raw.review) {
    if (!item || typeof item !== 'object') return null;
    const qNum = count(item.q_num);
    if (qNum == null || typeof item.correct !== 'boolean') return null;
    review.push({ q_num: qNum, user_answer: displayText(item.user_answer), expected: displayText(item.expected), correct: item.correct });
  }
  const normalizeBreakdown = (source, keys) => {
    if (source == null) return {};
    if (typeof source !== 'object' || Array.isArray(source)) return null;
    const result = {};
    for (const [name, value] of Object.entries(source)) {
      if (!TEXT(name) || !value || typeof value !== 'object' || Array.isArray(value)) return null;
      const row = {};
      for (const key of keys) {
        const parsed = count(value[key]);
        if (parsed == null) return null;
        row[key] = parsed;
      }
      result[name] = row;
    }
    return result;
  };
  const skillBreakdown = normalizeBreakdown(raw.skill_breakdown, ['correct', 'total']);
  const trapAnalytics = normalizeBreakdown(raw.trap_analytics, ['caught', 'missed']);
  if (!skillBreakdown || !trapAnalytics) return null;
  return { score, max_score: maxScore, band_estimate: bandEstimate, review, skill_breakdown: skillBreakdown, trap_analytics: trapAnalytics };
}

export function reportSkills(detail) {
  if (!detail) return [];
  return SKILLS.filter((skill) => detail.requiredSkills.includes(skill) || detail.review.finalBands[skill] != null);
}

/**
 * @param {string} sittingId
 * @param {readonly { sittingId: string; studentName?: string | null }[]} rows
 * @returns {{ name: string | null; code: string; showCode: boolean }}
 */
export function resolveRosterDisplayName(sittingId, rows) {
  const code = String(sittingId || '').slice(0, 8);
  const row = Array.isArray(rows) ? rows.find((item) => item.sittingId === sittingId) : null;
  const rawName = TEXT(row?.studentName);
  const name = rawName && rawName !== '—' ? rawName : null;
  if (!name) return { name: null, code, showCode: true };
  const lower = name.toLowerCase();
  const countSame = rows.filter((item) => TEXT(item.studentName).toLowerCase() === lower).length;
  return { name, code, showCode: countSame > 1 };
}

/**
 * @param {readonly string[]} labels
 * @returns {string}
 */
export function formatLimitedNames(labels) {
  if (labels.length <= 5) return labels.join(', ');
  return `${labels.slice(0, 5).join(', ')} và ${labels.length - 5} em nữa`;
}

/**
 * @param {{ sittingId: string; studentName?: string | null }} row
 * @param {readonly { sittingId: string; studentName?: string | null }[]} allRows
 * @returns {string}
 */
export function formatRosterName(row, allRows) {
  const info = resolveRosterDisplayName(row.sittingId, allRows);
  if (!info.name) return info.code;
  return info.showCode ? `${info.name} (${info.code})` : info.name;
}

/**
 * @param {{ writingNotApplicable?: boolean; writing?: { task1Wc?: number | null; task2Wc?: number | null; task1EssayId?: string | null; task2EssayId?: string | null; band?: number | null; bandIsFinal?: boolean } }} row
 * @returns {boolean}
 */
export function hasSubmittedWritingWithBlankFinalBand(row) {
  if (!row || row.writingNotApplicable) return false;
  const w = row.writing;
  if (!w) return false;
  const submitted = (
    (w.task1Wc != null && w.task1Wc > 0)
    || (w.task2Wc != null && w.task2Wc > 0)
    || Boolean(w.task1EssayId)
    || Boolean(w.task2EssayId)
  );
  return submitted && (!w.bandIsFinal || w.band == null);
}

/**
 * @typedef {{ label: string; essayId: string | null; canSkip: boolean }} WritingPendingItem
 * @typedef {{ sittingId: string; studentName: string; label: string; essayId: string }} SkippableEssayTarget
 * @typedef {{ sittingId: string; name: string; items: WritingPendingItem[] }} ReleasePendingEntry
 */

/**
 * @param {readonly { sittingId: string; studentName?: string | null; writingNotApplicable?: boolean; writing?: { band?: number | null; bandIsFinal?: boolean }; writingPending?: (string | WritingPendingItem)[] | null }[]} rows
 * @param {readonly string[]} targetIds
 * @returns {{ unreviewed: string[]; pendingEntries: ReleasePendingEntry[]; blankWithDraft: string[]; unknown: boolean }}
 */
export function buildReleaseWritingWarning(rows, targetIds) {
  const byId = new Map((Array.isArray(rows) ? rows : []).map((row) => [row.sittingId, row]));
  /** @type {string[]} */
  const unreviewed = [];
  /** @type {ReleasePendingEntry[]} */
  const pendingEntries = [];
  /** @type {string[]} */
  const blankWithDraft = [];
  let unknown = false;
  for (const id of targetIds) {
    const row = byId.get(id);
    if (!row) {
      unknown = true;
      continue;
    }
    const label = formatRosterName(row, rows);
    if (row.writingPending === null || row.writingPending === undefined) {
      unknown = true;
    } else if (row.writingPending.length > 0) {
      const items = row.writingPending.map((item) => (
        typeof item === 'string'
          ? { label: item, essayId: null, canSkip: false }
          : { label: item.label, essayId: item.essayId ?? null, canSkip: Boolean(item.essayId) && item.canSkip === true }
      ));
      unreviewed.push(`${label} (${items.map((item) => item.label).join(', ')})`);
      pendingEntries.push({ sittingId: id, name: label, items });
    }
    if (!row.writingNotApplicable && row.writing && row.writing.band != null && !row.writing.bandIsFinal) {
      blankWithDraft.push(label);
    }
  }
  return { unreviewed, pendingEntries, blankWithDraft, unknown };
}

/**
 * Collect unique skippable essays from release/skip pending entries.
 * @param {readonly ReleasePendingEntry[]} entries
 * @returns {SkippableEssayTarget[]}
 */
export function collectSkippableEssays(entries) {
  /** @type {SkippableEssayTarget[]} */
  const out = [];
  const seen = new Set();
  for (const entry of entries || []) {
    for (const item of entry.items || []) {
      if (!item.canSkip || !item.essayId || seen.has(item.essayId)) continue;
      seen.add(item.essayId);
      out.push({
        sittingId: entry.sittingId,
        studentName: entry.name,
        label: item.label,
        essayId: item.essayId,
      });
    }
  }
  return out;
}

export const MOCK_REVIEW_SKILLS = SKILLS;
