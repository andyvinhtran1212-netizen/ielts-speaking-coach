// Kỳ thi admin model (MOCKORG-0086 T032, FR-140…FR-144; sheet AdminKyThi).
// Pure functions over `GET /admin/mock-exams` (with `display_state`,
// `audience_count`), `GET|PATCH /admin/mock-exams/{id}/audience` and
// `POST /admin/mock-exams/{id}/schedule`. The list and the three-step setup
// only draw what these return; after every write the page reads the API again.

import { EXAM_MINUTES_ERROR, parseExamMinutes } from './admin-mock-exams-model.mjs';

export const SKILLS = Object.freeze(['listening', 'reading', 'writing', 'speaking']);
export const SKILL_NAMES = Object.freeze({ listening: 'Listening', reading: 'Reading', writing: 'Writing', speaking: 'Speaking' });
const SKILL_LETTER = { listening: 'L', reading: 'R', writing: 'W', speaking: 'S' };
const STATES = new Set(['draft', 'scheduled', 'open', 'running', 'grading', 'released', 'ended', 'archived']);

export const STATE_LABELS = Object.freeze({
  draft: 'Nháp',
  scheduled: 'Đã lên lịch',
  open: 'Đang mở',
  running: 'Đang diễn ra',
  grading: 'Chờ chấm',
  released: 'Đã trả kết quả',
  ended: 'Đã kết thúc',
  archived: 'Lưu trữ',
});

/** FR-140 filter chips; "Đang diễn ra" also holds a self-paced exam that is open. */
export const LIST_FILTERS = Object.freeze([
  { id: 'all', label: 'Tất cả', states: null },
  { id: 'draft', label: 'Nháp', states: ['draft'] },
  { id: 'scheduled', label: 'Đã lên lịch', states: ['scheduled'] },
  { id: 'running', label: 'Đang diễn ra', states: ['running', 'open'] },
  { id: 'grading', label: 'Chờ chấm', states: ['grading'] },
  { id: 'released', label: 'Đã trả kết quả', states: ['released'] },
  { id: 'other', label: 'Đã kết thúc, lưu trữ', states: ['ended', 'archived'] },
]);

export const MODE_LABELS = Object.freeze({ live: 'Phòng thi cùng giờ', self_paced: 'Làm trong khoảng thời gian' });

function text(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function int(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function skillList(value) {
  if (!Array.isArray(value)) return null;
  const out = SKILLS.filter((s) => value.includes(s));
  return out.length ? out : null;
}

function modeOf(raw) {
  const v2 = text(raw?.exam_mode_v2);
  if (v2 === 'live' || v2 === 'self_paced') return v2;
  const legacy = text(raw?.exam_mode);
  if (legacy === 'retake' || legacy === 'self_paced') return 'self_paced';
  return 'live';
}

/** One admin list row, or null when it is outside the contract. */
function parseSpeakingPaper(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { part1Ids: ['', '', ''], part2Id: '', part3Id: '', part1Titles: ['', '', ''], part2Title: '', part3Title: '' };
  }
  const idOf = (entry) => (entry && typeof entry === 'object' ? text(entry.topic_id || entry.id) : '');
  const titleOf = (entry) => (typeof entry === 'string' ? text(entry) : (entry && typeof entry === 'object' ? text(entry.title || entry.topic) : ''));
  const p1 = Array.isArray(raw.part1) ? raw.part1 : [];
  return {
    part1Ids: [idOf(p1[0]), idOf(p1[1]), idOf(p1[2])],
    part2Id: idOf(raw.part2),
    part3Id: idOf(raw.part3),
    part1Titles: [titleOf(p1[0]), titleOf(p1[1]), titleOf(p1[2])],
    part2Title: titleOf(raw.part2),
    part3Title: titleOf(raw.part3),
  };
}

export function normalizeOrgExam(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = text(raw.id);
  const status = text(raw.status);
  if (!id || !['draft', 'published', 'archived'].includes(status)) return null;
  return {
    id,
    title: text(raw.title) || 'Kỳ thi chưa có tên',
    status,
    mode: modeOf(raw),
    // null = the sittings could not be read: the page says so instead of guessing.
    state: STATES.has(raw.display_state) ? raw.display_state : null,
    // null on an exam created before migration 445 = all four (plan 5.5).
    skills: skillList(raw.skills) || [...SKILLS],
    audienceCount: int(raw.audience_count),
    startsAt: text(raw.starts_at),
    openFrom: text(raw.open_from),
    openUntil: text(raw.open_until),
    createdAt: text(raw.created_at),
    listeningTestId: text(raw.listening_test_id),
    readingTestId: text(raw.reading_test_id),
    writingTask1PromptId: text(raw.writing_task1_prompt_id),
    writingTask2PromptId: text(raw.writing_task2_prompt_id),
    hasSpeakingPaper: Boolean(raw.speaking_topic_set && typeof raw.speaking_topic_set === 'object'
      && !Array.isArray(raw.speaking_topic_set) && Object.keys(raw.speaking_topic_set).length),
    speakingPaper: parseSpeakingPaper(raw.speaking_topic_set),
    hasSittings: Boolean(raw.has_sittings || (Number.isFinite(raw.sitting_count) && raw.sitting_count > 0)),
    // Listening seat clock from the server (audio + buffer); null = no paper or unread.
    listeningSeconds: int(raw.listening_seconds),
    totalMinutes: int(raw.total_minutes),
    readingMinutes: Number.isInteger(raw.reading_minutes) && raw.reading_minutes > 0 ? raw.reading_minutes : 60,
    writingMinutes: Number.isInteger(raw.writing_minutes) && raw.writing_minutes > 0 ? raw.writing_minutes : 60,
    allowEarlyAdvance: raw.allow_early_advance === true,
    draftStep: SETUP_STEP_IDS.includes(raw?.draft_state?.step) ? raw.draft_state.step : null,
  };
}

/** `GET /admin/mock-exams`, newest first; `malformed` counts rows left out. */
export function normalizeOrgExamList(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.exams)) return null;
  const rows = value.exams.map(normalizeOrgExam);
  return { rows: rows.filter(Boolean), malformed: rows.filter((r) => !r).length };
}

export function filterOrgExams(rows, filterId) {
  const filter = LIST_FILTERS.find((f) => f.id === filterId);
  if (!filter || !filter.states) return rows;
  return rows.filter((row) => row.state && filter.states.includes(row.state));
}

export function filterCounts(rows) {
  return Object.fromEntries(LIST_FILTERS.map((f) => [f.id, filterOrgExams(rows, f.id).length]));
}

export function stateLabel(state) {
  return state ? STATE_LABELS[state] : 'Chưa xác định';
}

export function skillLetters(skills) {
  return skills.map((s) => SKILL_LETTER[s]).join(' ');
}

const VN_DATE_TIME = new Intl.DateTimeFormat('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh', day: '2-digit', month: '2-digit', year: 'numeric',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

/** "20:00 25/11/2026" in Vietnam time; null when unreadable. */
export function vnDateTime(value) {
  const ms = Date.parse(value || '');
  if (!Number.isFinite(ms)) return null;
  const p = Object.fromEntries(VN_DATE_TIME.formatToParts(ms).map((x) => [x.type, x.value]));
  return `${p.hour}:${p.minute} ${p.day}/${p.month}/${p.year}`;
}

/** The "Ngày giờ" column. */
export function whenCopy(exam) {
  if (exam.mode === 'live') return vnDateTime(exam.startsAt) || 'Chưa có ngày giờ';
  const from = vnDateTime(exam.openFrom);
  const until = vnDateTime(exam.openUntil);
  if (from && until) return `${from} – ${until}`;
  if (until) return `Đến ${until}`;
  return 'Chưa có khoảng mở';
}

/** The "Người thi" column; null count (flag off or count failed) → "chưa có". */
export function audienceCopy(exam) {
  return exam.audienceCount === null ? 'Chưa có số người' : `${exam.audienceCount} người`;
}

/** The "Việc tiếp theo" column. */
export function nextStepCopy(exam) {
  switch (exam.state) {
    case 'draft': return 'Hoàn tất và lên lịch';
    case 'scheduled': return exam.mode === 'live' ? 'Chờ giờ mở phòng' : 'Chờ khoảng mở bắt đầu';
    case 'open': return 'Theo dõi người thi';
    case 'running': return 'Theo dõi phòng thi';
    case 'grading': return 'Chấm bài';
    case null: return 'Tải lại để xem trạng thái';
    default: return 'Không có';
  }
}

/**
 * Where the exam name goes: a draft opens its setup, any other exam its own
 * page (G09-T34), which picks the tab from the exam state.
 */
export function examHref(exam) {
  if (exam.status === 'draft') return `/admin/mock-tests/${encodeURIComponent(exam.id)}/setup`;
  return `/admin/mock-tests/${encodeURIComponent(exam.id)}`;
}

// ── Setup: Đề · Người thi · Cách thi · Xem lại (FR-141) ─────────────────────

export const SETUP_STEPS = Object.freeze([
  { id: 'papers', label: 'Đề' },
  { id: 'audience', label: 'Người thi' },
  { id: 'mode', label: 'Cách thi' },
  { id: 'review', label: 'Xem lại' },
]);
const SETUP_STEP_IDS = SETUP_STEPS.map((s) => s.id);

export function setupStep(value) {
  return SETUP_STEP_IDS.includes(value) ? value : 'papers';
}

/** The editable fields of an exam, as the form holds them (local VN time strings). */
export function formFromExam(exam) {
  return {
    title: exam?.title && exam.title !== 'Kỳ thi chưa có tên' ? exam.title : '',
    skills: exam ? [...exam.skills] : [...SKILLS],
    listeningTestId: exam?.listeningTestId || '',
    readingTestId: exam?.readingTestId || '',
    writingTask1PromptId: exam?.writingTask1PromptId || '',
    writingTask2PromptId: exam?.writingTask2PromptId || '',
    readingMinutes: String(exam?.readingMinutes ?? 60),
    writingMinutes: String(exam?.writingMinutes ?? 60),
    speakingPart1Ids: exam?.speakingPaper ? [...exam.speakingPaper.part1Ids] : ['', '', ''],
    speakingPart2Id: exam?.speakingPaper?.part2Id || '',
    speakingPart3Id: exam?.speakingPaper?.part3Id || '',
    mode: exam?.mode || 'live',
    startsAt: isoToVnLocal(exam?.startsAt),
    openFrom: isoToVnLocal(exam?.openFrom),
    openUntil: isoToVnLocal(exam?.openUntil),
    allowEarlyAdvance: exam?.allowEarlyAdvance === true,
  };
}

const VN_PARTS = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

/** ISO instant → "2026-11-25T20:00" in Vietnam time (for datetime-local); '' when unreadable. */
export function isoToVnLocal(value) {
  const ms = Date.parse(value || '');
  if (!Number.isFinite(ms)) return '';
  const p = Object.fromEntries(VN_PARTS.formatToParts(ms).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

/** "2026-11-25T20:00" in Vietnam time → ISO with +07:00; null when unreadable. */
export function vnLocalToIso(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return null;
  const iso = `${value}:00+07:00`;
  return Number.isFinite(Date.parse(iso)) ? iso : null;
}

/** Toggle one skill in the fixed order; may return none (saving refuses an empty list). */
export function toggleSkill(skills, skill) {
  const next = skills.includes(skill) ? skills.filter((s) => s !== skill) : [...skills, skill];
  return SKILLS.filter((s) => next.includes(s));
}

export function validateSpeakingTopicSelection(form) {
  if (!form?.skills?.includes('speaking')) return { ok: true, value: null };
  const p1 = (Array.isArray(form.speakingPart1Ids) ? form.speakingPart1Ids : ['', '', '']).map(text);
  const p2 = text(form.speakingPart2Id);
  const p3 = text(form.speakingPart3Id);
  const chosen = [...p1, p2, p3].filter(Boolean);
  if (!chosen.length) return { ok: true, value: null };
  if (p1.filter(Boolean).length !== 3) {
    return { ok: false, error: 'Chọn đủ 3 chủ đề khác nhau cho Speaking Part 1 (mỗi chủ đề cần 3 câu).' };
  }
  if (new Set(p1).size !== 3) {
    return { ok: false, error: 'Ba chủ đề Speaking Part 1 phải khác nhau.' };
  }
  if (!p2) {
    return { ok: false, error: 'Chọn 1 chủ đề cho Speaking Part 2 (cần 1 câu).' };
  }
  if (!p3) {
    return { ok: false, error: 'Chọn 1 chủ đề cho Speaking Part 3 (cần 5 câu).' };
  }
  return {
    ok: true,
    value: {
      part1: p1.map((topic_id) => ({ topic_id })),
      part2: { topic_id: p2 },
      part3: { topic_id: p3 },
    },
  };
}

function examFields(form, exam = null, listeningSeconds = null) {
  const has = (skill) => form.skills.includes(skill);
  const readingMinutes = has('reading') ? parseExamMinutes(form.readingMinutes) : null;
  const writingMinutes = has('writing') ? parseExamMinutes(form.writingMinutes) : null;
  const total = sittingMinutes(exam, form.skills, listeningSeconds, form);
  return {
    title: form.title.trim(),
    skills: form.skills,
    exam_mode: form.mode,
    // A skill that is not sat carries no paper (FR-141: not all four required).
    listening_test_id: has('listening') ? form.listeningTestId || null : null,
    reading_test_id: has('reading') ? form.readingTestId || null : null,
    writing_task1_prompt_id: has('writing') ? form.writingTask1PromptId || null : null,
    writing_task2_prompt_id: has('writing') ? form.writingTask2PromptId || null : null,
    reading_minutes: readingMinutes,
    writing_minutes: writingMinutes,
    total_minutes: total > 0 ? total : null,
    starts_at: form.mode === 'live' ? vnLocalToIso(form.startsAt) : null,
    open_from: form.mode === 'self_paced' ? vnLocalToIso(form.openFrom) : null,
    open_until: form.mode === 'self_paced' ? vnLocalToIso(form.openUntil) : null,
    allow_early_advance: form.mode === 'live' ? form.allowEarlyAdvance : false,
  };
}

function invalidMinutesError(form) {
  if (form.skills.includes('reading') && parseExamMinutes(form.readingMinutes) === null) return EXAM_MINUTES_ERROR;
  if (form.skills.includes('writing') && parseExamMinutes(form.writingMinutes) === null) return EXAM_MINUTES_ERROR;
  return null;
}

/** A machine code the page never shows (plan: "mã kỳ thi dạng máy" stays off screen). */
export function newExamCode(now = Date.now(), random = Math.random) {
  const p = Object.fromEntries(VN_PARTS.formatToParts(now).map((x) => [x.type, x.value]));
  const tail = Math.floor(random() * 36 ** 4).toString(36).toUpperCase().padStart(4, '0');
  return `KT${p.year}${p.month}${p.day}-${tail}`;
}

/**
 * `POST /admin/mock-exams` for a new draft. Papers ride on the create so the
 * server makes its private copies (mig 315); null fields are left out.
 */
export function buildCreateBody(form, code, step = 'papers', listeningSeconds = null) {
  if (!form.title.trim()) return { ok: false, error: 'Nhập tên kỳ thi trước khi lưu nháp.' };
  if (!form.skills.length) return { ok: false, error: 'Chọn ít nhất một kỹ năng.' };
  const minutesError = invalidMinutesError(form);
  if (minutesError) return { ok: false, error: minutesError };
  const speakingCheck = validateSpeakingTopicSelection(form);
  if (!speakingCheck.ok) return speakingCheck;
  const fields = examFields(form, null, listeningSeconds);
  const body = { code, private_content_copy: true, draft_state: { step } };
  for (const [key, value] of Object.entries(fields)) {
    if (value !== null) body[key] = value;
  }
  if (speakingCheck.value) body.speaking_topic_set = speakingCheck.value;
  if (body.listening_test_id) body.listening_is_public = false;
  if (body.reading_test_id) body.reading_is_public = false;
  return { ok: true, value: body };
}

/**
 * `PATCH /admin/mock-exams/{id}`: only fields that differ from the stored exam.
 * A cleared time is not sent (the PATCH model ignores null), so the page warns
 * instead of claiming it removed it.
 */
export function buildPatchBody(form, exam, step, listeningSeconds = null) {
  if (!form.title.trim()) return { ok: false, error: 'Tên kỳ thi không được để trống.' };
  if (!form.skills.length) return { ok: false, error: 'Chọn ít nhất một kỹ năng.' };
  const minutesError = invalidMinutesError(form);
  if (minutesError) return { ok: false, error: minutesError };
  const speakingCheck = validateSpeakingTopicSelection(form);
  if (!speakingCheck.ok) return speakingCheck;
  const stored = examFields(formFromExam(exam), exam, listeningSeconds);
  const next = examFields(form, exam, listeningSeconds);
  const active = [
    ['listening_test_id', exam.listeningTestId, form.skills.includes('listening'), 'đề Listening'],
    ['reading_test_id', exam.readingTestId, form.skills.includes('reading'), 'đề Reading'],
    ['writing_task1_prompt_id', exam.writingTask1PromptId, form.skills.includes('writing'), 'đề Writing 1'],
    ['writing_task2_prompt_id', exam.writingTask2PromptId, form.skills.includes('writing'), 'đề Writing 2'],
    ['starts_at', exam.startsAt, form.mode === 'live', 'giờ bắt đầu'],
    ['open_from', exam.openFrom, form.mode === 'self_paced', 'giờ mở'],
    ['open_until', exam.openUntil, form.mode === 'self_paced', 'giờ đóng'],
  ];
  const cleared = active.find(([field, saved, remainsActive]) => remainsActive && saved && next[field] === null);
  if (cleared) return { ok: false, error: `Không thể bỏ ${cleared[3]} đã lưu. Chọn giá trị mới để lưu.` };

  const body = {};
  for (const [key, value] of Object.entries(next)) {
    const same = Array.isArray(value) ? JSON.stringify(value) === JSON.stringify(stored[key]) : value === stored[key];
    if (!same && value !== null) body[key] = value;
  }
  const storedSpk = validateSpeakingTopicSelection(formFromExam(exam)).value;
  if (form.skills.includes('speaking') && storedSpk && !speakingCheck.value) {
    return { ok: false, error: 'Không thể bỏ đề Speaking đã lưu. Chọn giá trị mới để lưu.' };
  }
  if (speakingCheck.value) {
    if (JSON.stringify(speakingCheck.value) !== JSON.stringify(storedSpk)) {
      body.speaking_topic_set = speakingCheck.value;
    }
  }
  if (step && step !== exam.draftStep) body.draft_state = { step };
  // Fix mismatched stored total_minutes when saving an actual change, without
  // marking an untouched legacy exam dirty on open (1250).
  if (Object.keys(body).length > 0 && next.total_minutes !== null && exam.totalMinutes !== next.total_minutes) {
    body.total_minutes = next.total_minutes;
  }
  return { ok: true, value: body };
}

/** Listening buffer and default length, as `_section_duration_seconds` in the service (10s inside DB's 120s cap). */
export const LISTENING_BUFFER_SECONDS = 110;
const LISTENING_DEFAULT_SECONDS = 30 * 60 + LISTENING_BUFFER_SECONDS;

/**
 * Minutes a self-paced learner needs in one go (FR-143 "khoảng N phút").
 * Listening counts its seat clock: `listeningSeconds` (audio + buffer) when
 * known, else the exam's stored value, else the server default of 30 + 2.
 */
export function sittingMinutes(exam, skills, listeningSeconds = null, form = null) {
  let total = 0;
  if (skills.includes('listening')) {
    total += Math.round((listeningSeconds || exam?.listeningSeconds || LISTENING_DEFAULT_SECONDS) / 60);
  }
  if (skills.includes('reading')) {
    const fromForm = form ? parseExamMinutes(form.readingMinutes) : null;
    total += fromForm ?? (exam?.readingMinutes || 60);
  }
  if (skills.includes('writing')) {
    const fromForm = form ? parseExamMinutes(form.writingMinutes) : null;
    total += fromForm ?? (exam?.writingMinutes || 60);
  }
  return total;
}

export function modeLine(form, exam, listeningSeconds = null) {
  if (form.mode !== 'self_paced') return null;
  const n = sittingMinutes(exam, form.skills, listeningSeconds, form);
  const extra = form.skills.includes('speaking') ? ', chưa tính Speaking' : '';
  return n ? `Người thi cần một quãng liền khoảng ${n} phút${extra}.` : null;
}

// ── Audience (FR-142) ───────────────────────────────────────────────────────

/** `GET|PATCH .../audience`, or null outside the contract. */
export function normalizeAudience(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.items)) return null;
  const items = [];
  for (const raw of value.items) {
    const studentId = text(raw?.student_id);
    if (!studentId) continue;
    const kind = ['cohort', 'learner', 'group'].includes(raw?.source?.kind) ? raw.source.kind : 'learner';
    items.push({
      studentId,
      userId: text(raw.user_id),
      name: text(raw.name) || 'Chưa có tên',
      source: text(raw?.source?.label) || (kind === 'cohort' ? 'Lớp' : kind === 'group' ? 'Nhóm' : 'Học viên lẻ'),
      sourceKind: kind,
      skills: skillList(raw.skills) || [],
      selected: raw.selected === true,
      note: text(raw.excluded_reason),
    });
  }
  return { items, mirrorFailed: value.mirror_failed === true };
}

export function audienceSummary(items) {
  const selected = items.filter((i) => i.selected);
  const sources = new Map();
  for (const item of items) {
    const key = item.sourceKind === 'cohort' ? item.source : item.sourceKind === 'group' ? 'Nhóm' : 'Học viên lẻ';
    sources.set(key, (sources.get(key) || 0) + 1);
  }
  const parts = [...sources].map(([label, n]) => `${label} (${n})`);
  return {
    selected: selected.length,
    total: items.length,
    line: items.length ? `${selected.length} người được chọn trong ${items.length} người của danh sách · ${parts.join(' · ')}` : null,
    unselected: items.length - selected.length,
  };
}

/** Why a row has no account → why it is not selected (FR-142). */
export function audienceNote(item) {
  if (!item.userId) return item.note || 'Chưa có tài khoản nên chưa chọn được';
  return item.note;
}

// ── Lên lịch (FR-144) ───────────────────────────────────────────────────────

const MISSING_COPY = {
  listening_paper: 'Listening chưa có đề',
  reading_paper: 'Reading chưa có đề',
  writing_paper: 'Writing chưa có đề',
  speaking_paper: 'Speaking chưa có đề',
  paper_not_ready: 'Một đề đã chọn chưa sẵn sàng (đề bị gỡ hoặc Listening thiếu audio)',
  audience: 'Chưa có người thi nào được chọn',
  starts_at: 'Chưa có ngày giờ thi',
  window: 'Chưa có khoảng mở (cần ngày giờ đóng)',
};

export function missingCopy(code) {
  return MISSING_COPY[code] || 'Còn thiếu một điều kiện';
}

/**
 * What still blocks "Lên lịch", read from the saved exam and audience (same
 * rules as `schedule_missing` in the service; the server re-checks on click).
 */
export function scheduleMissing(exam, audience) {
  if (!exam) return ['audience'];
  const missing = [];
  const has = (s) => exam.skills.includes(s);
  if (has('listening') && !exam.listeningTestId) missing.push('listening_paper');
  if (has('reading') && !exam.readingTestId) missing.push('reading_paper');
  if (has('writing') && !exam.writingTask1PromptId && !exam.writingTask2PromptId) missing.push('writing_paper');
  if (has('speaking') && !exam.hasSpeakingPaper) missing.push('speaking_paper');
  if (!audience || !audience.items.some((i) => i.selected)) missing.push('audience');
  if (exam.mode === 'live') {
    if (!exam.startsAt) missing.push('starts_at');
  } else if (!exam.openUntil) {
    missing.push('window');
  }
  return missing;
}

/** The 422 `not_ready` of `POST .../schedule` → its `missing` codes, else null. */
export function notReadyMissing(error) {
  const detail = error?.detail ?? error?.body?.detail ?? error?.data?.detail;
  if (detail && detail.code === 'not_ready' && Array.isArray(detail.missing)) {
    return detail.missing.filter((m) => typeof m === 'string');
  }
  return null;
}
