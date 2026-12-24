export function listeningSubmissionLabel(row, fallback) {
  if (!['submitted', 'late'].includes(row.status)) return fallback;
  if (row.score_mode === 'self_check_only') return `${fallback} · tự đối chiếu`;
  if (row.score_mode === 'mixed') return `${fallback} · Không quy đổi band · tự đối chiếu`;
  return fallback;
}

export function listeningRawScoreLabel(row) {
  if (!row || !['submitted', 'late'].includes(row.status)) return null;
  if (row.score != null) return null;
  if (row.raw_score == null || row.max_score == null || !(row.max_score > 0)) return null;
  return `${row.raw_score}/${row.max_score} câu đúng`;
}

const object = (value) => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const text = (value) => typeof value === 'string' ? value : '';
const nullableText = (value) => text(value).trim() || null;
const finite = (value) => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value)) ? Number(value) : null;

export function grammarLessonResult(row) {
  if (row.grammar_answered == null || row.grammar_question_count == null) return 'Chưa đọc được tiến độ';
  if (['submitted', 'late'].includes(row.status)) {
    if (row.grammar_correct == null) return 'Chưa đọc được kết quả';
    const objective = row.grammar_objective_count ?? row.grammar_question_count;
    return `${row.grammar_correct}/${objective}${row.grammar_writing_count ? ` trắc nghiệm · ${row.grammar_writing_answered_count ?? '?'}/${row.grammar_writing_count} viết (chưa chấm)` : ''}`;
  }
  return row.grammar_answered ? `${row.grammar_answered}/${row.grammar_question_count} câu` : 'Chưa làm';
}

export function formatLeftChip(leftAt) {
  const raw = nullableText(leftAt);
  if (!raw) return 'Đã rời lớp';
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return 'Đã rời lớp';
  const parts = new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    day: '2-digit',
    month: '2-digit',
  }).formatToParts(date);
  const day = parts.find((p) => p.type === 'day')?.value;
  const month = parts.find((p) => p.type === 'month')?.value;
  return day && month ? `Đã rời lớp ${day}/${month}` : 'Đã rời lớp';
}

export function normalizeTally(value) {
  const payload = object(value);
  const assignment = object(payload.assignment);
  const counts = object(payload.counts);
  if (!text(assignment.id) || !text(assignment.title) || !text(assignment.skill) || !Array.isArray(payload.students)) return null;
  const students = payload.students.map((item) => {
    const row = object(item);
    const id = text(row.student_id);
    if (!id) return null;
    return {
      student_id: id, name: text(row.name), student_code: nullableText(row.student_code),
      status: text(row.status) || 'pending', left_at: nullableText(row.left_at), submitted_at: nullableText(row.submitted_at),
      score_mode: nullableText(row.score_mode), max_score: finite(row.max_score), self_check_count: finite(row.self_check_count),
      raw_score: finite(row.raw_score),
      score: finite(row.score), ...(row.skill_drill ? { skill_drill: row.skill_drill } : {}), flags: Array.isArray(row.flags) ? row.flags.map((flag) => {
        const f = object(flag);
        return { code: text(f.code), severity: text(f.severity), label: text(f.label), why: text(f.why), action: text(f.action) };
      }) : [], flag_level: nullableText(row.flag_level), passed_at: nullableText(row.passed_at),
      course_state: nullableText(row.course_state), next_action: nullableText(row.next_action),
      completion_mode: nullableText(row.completion_mode),
      pass_pct: finite(row.pass_pct), near_pass_pct: finite(row.near_pass_pct),
      sections_done: Math.max(0, finite(row.sections_done) || 0), sections_total: Math.max(0, finite(row.sections_total) || 0),
      missing_sections: Array.isArray(row.missing_sections) ? row.missing_sections.map((value) => { const section = object(value); return { key: text(section.key), label: text(section.label) || text(section.key) }; }).filter((section) => section.key) : [],
      retakes: Math.max(0, finite(row.retakes) || 0), verdicts: Math.max(0, finite(row.verdicts) || 0),
      artifact_kind: nullableText(row.artifact_kind), artifact_id: nullableText(row.artifact_id),
      grammar_attempt_id: nullableText(row.grammar_attempt_id),
      grammar_answered: finite(row.grammar_answered),
      grammar_correct: finite(row.grammar_correct),
      grammar_question_count: finite(row.grammar_question_count),
      grammar_objective_count: finite(row.grammar_objective_count),
      grammar_writing_count: finite(row.grammar_writing_count),
      grammar_writing_answered_count: finite(row.grammar_writing_answered_count),
      has_writing: row.has_writing === true, writing_expected: row.writing_expected === true,
    };
  }).filter(Boolean);
  return {
    assignment: { id: assignment.id, title: assignment.title, skill: assignment.skill, due_at: nullableText(assignment.due_at) },
    sealed: payload.sealed === true, homework_stale: payload.homework_stale === true,
    sections_shape_unknown: payload.sections_shape_unknown === true,
    degraded: Array.isArray(payload.degraded) ? payload.degraded.map(text).filter(Boolean) : [],
    writing_total: Math.max(0, finite(payload.writing_total) || 0), students,
    counts: {
      total: Math.max(0, finite(counts.total) || 0), submitted: Math.max(0, finite(counts.submitted) || 0),
      late: Math.max(0, finite(counts.late) || 0), missing: Math.max(0, finite(counts.missing) || 0),
      no_account: Math.max(0, finite(counts.no_account) || 0), left: Math.max(0, finite(counts.left) || 0), flagged: Math.max(0, finite(counts.flagged) || 0),
      // Advanced Vocabulary has a neutral completion contract.  Keep the
      // shared view-model slot for the existing outcome card, but adapt only
      // from the canonical `completed` count instead of inventing a pass.
      passed: Math.max(0, finite(payload.advanced_vocab === true ? counts.completed : counts.passed) || 0), timed_out: Math.max(0, finite(counts.timed_out) || 0),
      completed: Math.max(0, finite(counts.completed) || 0),
      near_pass: Math.max(0, finite(counts.near_pass) || 0),
      retry_full: Math.max(0, finite(counts.retry_full) || 0), in_progress: Math.max(0, finite(counts.in_progress) || 0),
      untouched: Math.max(0, finite(counts.untouched) || 0),
    },
  };
}

export function normalizeEffort(value) {
  const payload = object(value);
  if (!Array.isArray(payload.students) || !Array.isArray(payload.axes)) return null;
  return {
    stale: payload.stale === true, advanced_vocab: payload.advanced_vocab === true,
    score_policy: nullableText(payload.score_policy),
    stages_total: Math.max(0, finite(payload.stages_total) || 0),
    writing_total: Math.max(0, finite(payload.writing_total) || 0),
    students: payload.students.map((item) => {
      const row = object(item);
      const studentId = nullableText(row.student_id);
      const userId = nullableText(row.user_id);
      if (!studentId && !userId) return null;
      return {
        student_id: studentId, user_id: userId, state: text(row.state) || 'untouched',
        wrote: row.wrote === true, stages_done: Math.max(0, finite(row.stages_done) || 0),
        minutes: finite(row.minutes), questions: Math.max(0, finite(row.questions) || 0),
        correct: Math.max(0, finite(row.correct) || 0), accuracy: finite(row.accuracy),
        median_sec: finite(row.median_sec), idle_sec: Math.max(0, finite(row.idle_sec) || 0), last_at: nullableText(row.last_at),
        attempts: Math.max(0, finite(row.attempts) || 0), combined_pct: finite(row.combined_pct),
        next_action: nullableText(row.next_action), pass_pct: finite(row.pass_pct), near_pass_pct: finite(row.near_pass_pct),
        sections_done: Math.max(0, finite(row.sections_done) || 0), sections_total: Math.max(0, finite(row.sections_total) || 0),
        attempt_minutes: Math.max(0, finite(row.attempt_minutes) || 0), current_attempt_minutes: Math.max(0, finite(row.current_attempt_minutes) || 0),
        section_results: Array.isArray(row.section_results) ? row.section_results.map((value) => {
          const section = object(value);
          return { key: text(section.key), label: text(section.label) || text(section.key), pct: finite(section.pct), duration_sec: Math.max(0, finite(section.duration_sec) || 0), carried: section.carried === true };
        }).filter((section) => section.key) : [],
        missing_sections: Array.isArray(row.missing_sections) ? row.missing_sections.map((value) => { const section = object(value); return { key: text(section.key), label: text(section.label) || text(section.key) }; }).filter((section) => section.key) : [],
        flags: Array.isArray(row.flags) ? row.flags.map((value) => { const flag = object(value); return { code: text(flag.code), severity: text(flag.severity), label: text(flag.label), why: text(flag.why), action: text(flag.action) }; }) : [],
      };
    }).filter(Boolean),
    axes: payload.axes.map((item) => {
      const row = object(item);
      const studentSample = Math.max(0, finite(row.student_sample) || 0);
      return { axis: text(row.axis), wrong: Math.max(0, finite(row.wrong) || 0), attempted: Math.max(0, finite(row.attempted) || 0), wrong_rate: finite(row.wrong_rate), affected_students: Math.max(0, finite(row.affected_students) || 0), student_sample: studentSample, affected_rate: finite(row.affected_rate), median_sec: finite(row.median_sec), scope: text(row.scope), sample_low: row.sample_low === true || (studentSample > 0 && studentSample < 3) };
    }).filter((row) => row.axis),
  };
}

export function normalizeAdvancedVocabularyResult(value) {
  const payload = object(value);
  if (payload.kind !== 'advanced_vocab' || payload.score_policy !== 'none' || !Array.isArray(payload.students)) return null;
  const requiredStages = Array.isArray(payload.required_stages) ? payload.required_stages.map(text).filter(Boolean) : [];
  const students = payload.students.map((value) => {
    const row = object(value);
    const item = object(row.item);
    const student = object(row.student);
    if (!text(item.id) || !Array.isArray(row.stages) || !Array.isArray(row.practice_attempts) || !Array.isArray(row.sections)) return null;
    return {
      required_stages: requiredStages,
      item: {
        id: text(item.id), student_id: nullableText(item.student_id), state: text(item.state),
        opened_at: nullableText(item.opened_at), submitted_at: nullableText(item.submitted_at), passed_at: nullableText(item.passed_at),
      },
      student: {
        id: nullableText(student.id), user_id: nullableText(student.user_id),
        full_name: nullableText(student.full_name), student_code: nullableText(student.student_code),
      },
      stages: row.stages.map((value) => {
        const stage = object(value);
        return { stage: text(stage.stage), status: text(stage.status), completed_at: nullableText(stage.completed_at) };
      }).filter((stage) => stage.stage),
      practice_attempts: row.practice_attempts.map((value) => {
        const attempt = object(value);
        return {
          stage: text(attempt.stage), qid: text(attempt.qid), answer_given: attempt.answer_given,
          is_correct: attempt.is_correct === true, response_time_ms: finite(attempt.response_time_ms),
          created_at: nullableText(attempt.created_at),
        };
      }).filter((attempt) => attempt.qid),
      sections: row.sections.map((value) => {
        const section = object(value);
        return {
          section: text(section.section), total: Math.max(0, finite(section.total) || 0),
          correct: Math.max(0, finite(section.correct) || 0), score: finite(section.score),
          duration_sec: Math.max(0, finite(section.duration_sec) || 0), submitted_at: nullableText(section.submitted_at),
          answer_results: normalizeAdvancedAnswerResults(section.answer_results),
          initial_answer_results: normalizeAdvancedAnswerResults(section.initial_answer_results),
        };
      }).filter((section) => section.section),
      listening_attempts: Array.isArray(row.listening_attempts) ? row.listening_attempts.map((value) => {
        const attempt = object(value);
        return {
          total: Math.max(0, finite(attempt.total) || 0),
          correct: Math.max(0, finite(attempt.correct) || 0), score: finite(attempt.score),
          duration_sec: Math.max(0, finite(attempt.duration_sec) || 0),
          submitted_at: nullableText(attempt.submitted_at), answers: object(attempt.answers),
          answer_results: normalizeAdvancedAnswerResults(attempt.answer_results),
        };
      }) : [],
      controlled_rewrite_submissions: Array.isArray(row.controlled_rewrite_submissions) ? row.controlled_rewrite_submissions.map(normalizeAdvancedRewriteSubmission).filter(Boolean) : [],
    };
  }).filter(Boolean);
  return {
    kind: 'advanced_vocab', score_policy: 'none', lesson_id: nullableText(payload.lesson_id),
    required_stages: requiredStages,
    reference_only: Array.isArray(payload.reference_only) ? payload.reference_only.map(text).filter(Boolean) : [],
    students,
  };
}

function normalizeAdvancedRewriteSubmission(value) {
  const row = object(value);
  if (!text(row.status)) return null;
  const feedbackValue = row.feedback && typeof row.feedback === 'object' && !Array.isArray(row.feedback) ? row.feedback : null;
  const overall = object(feedbackValue?.overall);
  const feedback = feedbackValue ? {
    results: Array.isArray(feedbackValue.results) ? feedbackValue.results.map((value) => {
      const result = object(value);
      return {
        item_id: text(result.item_id), corrected: nullableText(result.corrected),
        grammar_notes: Array.isArray(result.grammar_notes) ? result.grammar_notes.map(text).filter(Boolean) : [],
        style_note: nullableText(result.style_note), target_usage_note: nullableText(result.target_usage_note),
        ok: typeof result.ok === 'boolean' ? result.ok : null,
      };
    }).filter((result) => result.item_id) : [],
    overall: {
      strengths: Array.isArray(overall.strengths) ? overall.strengths.map(text).filter(Boolean) : [],
      focus: Array.isArray(overall.focus) ? overall.focus.map(text).filter(Boolean) : [],
    },
  } : null;
  return {
    answers: object(row.answers), feedback, status: text(row.status),
    model: nullableText(row.model), prompt_version: nullableText(row.prompt_version),
    error_code: nullableText(row.error_code), created_at: nullableText(row.created_at),
    completed_at: nullableText(row.completed_at),
  };
}

function normalizeAdvancedAnswerResults(value) {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => {
    const row = object(entry);
    return {
      id: text(row.id), submitted_answer: row.submitted_answer,
      is_correct: row.is_correct === true,
    };
  }).filter((row) => row.id);
}

export function advancedVocabularyStudentState(data) {
  if (data?.item?.submitted_at) return 'done';
  const hasEvidence = Boolean(
    data?.item?.opened_at || data?.stages?.length || data?.practice_attempts?.length ||
    data?.sections?.length || data?.listening_attempts?.length || data?.controlled_rewrite_submissions?.length
  );
  return hasEvidence ? 'doing' : 'untouched';
}

export function findAdvancedVocabularyEvidence(result, studentId, userId) {
  const students = Array.isArray(result?.students) ? result.students : [];
  const normalizedStudentId = nullableText(studentId);
  const normalizedUserId = nullableText(userId);
  return students.find((entry) => (
    (normalizedStudentId && entry?.item?.student_id === normalizedStudentId) ||
    (normalizedUserId && entry?.student?.user_id === normalizedUserId)
  )) || null;
}

export function normalizeStudentReport(value) {
  const payload = object(value);
  if (!Array.isArray(payload.questions) || !Array.isArray(payload.history)) return null;
  const totals = object(payload.totals);
  const summary = object(payload.summary);
  return {
    stale: payload.stale === true, locked: payload.locked === true, threshold: finite(payload.threshold),
    totals: { answered: finite(totals.answered) || 0, correct: finite(totals.correct) || 0, median_sec: finite(totals.median_sec), active_sec: finite(totals.active_sec), idle_sec: finite(totals.idle_sec), bank_title: nullableText(totals.bank_title), scope: text(totals.scope) },
    summary: { completion_mode: nullableText(summary.completion_mode), pass_pct: finite(summary.pass_pct), near_pass_pct: finite(summary.near_pass_pct), latest_pct: finite(summary.latest_pct), latest_action: nullableText(summary.latest_action), latest_attempt_number: finite(summary.latest_attempt_number), baseline_quiz_pct: finite(summary.baseline_quiz_pct), baseline_correct: Math.max(0, finite(summary.baseline_correct) || 0), baseline_answered: Math.max(0, finite(summary.baseline_answered) || 0), baseline_total: finite(summary.baseline_total) > 0 ? finite(summary.baseline_total) : null, latest_sections: Array.isArray(summary.latest_sections) ? summary.latest_sections.map((value) => { const section = object(value); return { key: text(section.key), label: text(section.label) || text(section.key), pct: finite(section.pct), duration_sec: Math.max(0, finite(section.duration_sec) || 0), carried: section.carried === true }; }).filter((section) => section.key) : [] },
    history: payload.history.map((item, index) => {
      const row = object(item);
      return { number: finite(row.number) || index + 1, phase: text(row.phase), session_count: finite(row.session_count) || 0, pct: finite(row.pct), next_action: text(row.next_action), at: nullableText(row.at), completed: row.completed !== false, duration_sec: Math.max(0, finite(row.duration_sec) || 0), sections: Array.isArray(row.sections) ? row.sections.map((value) => { const section = object(value); return { key: text(section.key), label: text(section.label) || text(section.key), pct: finite(section.pct), duration_sec: Math.max(0, finite(section.duration_sec) || 0), carried: section.carried === true }; }).filter((section) => section.key) : [] };
    }),
    questions: payload.questions.map((item) => {
      const row = object(item);
      return { qid: nullableText(row.qid), item_key: text(row.item_key) || text(row.subtype) || 'Khác', prompt: text(row.prompt), picked: finite(row.picked), picked_text: nullableText(row.picked_text), answer: finite(row.answer), answer_text: nullableText(row.answer_text), is_correct: row.is_correct === true, why_wrong: nullableText(row.why_wrong), explain: nullableText(row.explain), seconds: finite(row.seconds) };
    }),
  };
}

export function normalizeWriting(value) {
  const payload = object(value);
  const student = object(payload.student);
  const assignment = object(payload.assignment);
  if (!text(student.id) || !text(assignment.id) || !Object.prototype.hasOwnProperty.call(payload, 'submission')) return null;
  if (payload.submission == null) return { student: { id: student.id, name: text(student.name), code: nullableText(student.code) }, assignment: { id: assignment.id, title: text(assignment.title) }, submission: null };
  const submission = object(payload.submission);
  if (!Array.isArray(submission.items)) return null;
  return {
    student: { id: student.id, name: text(student.name), code: nullableText(student.code) },
    assignment: { id: assignment.id, title: text(assignment.title) },
    submission: { clean: finite(submission.clean) || 0, total: finite(submission.total) || 0, model: nullableText(submission.model), graded_at: nullableText(submission.graded_at), items: submission.items.map((item) => object(item)) },
  };
}

export function groupReportQuestions(questions) {
  const groups = new Map();
  for (const question of questions || []) {
    const key = question.item_key || 'Khác';
    if (!groups.has(key)) groups.set(key, { axis: key, items: [], wrong: 0 });
    const group = groups.get(key);
    group.items.push(question);
    if (!question.is_correct) group.wrong += 1;
  }
  return [...groups.values()].map((group) => ({ ...group, total: group.items.length, rate: group.items.length ? group.wrong / group.items.length : 0 })).sort((a, b) => b.wrong - a.wrong || b.total - a.total);
}

export function canReturnSubmission(assignmentStatus, sealed) {
  return assignmentStatus === 'published' && sealed === false;
}
