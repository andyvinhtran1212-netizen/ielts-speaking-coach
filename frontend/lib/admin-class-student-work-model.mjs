const object = (value) => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const text = (value) => typeof value === 'string' ? value : '';
const nullableText = (value) => text(value).trim() || null;
const finite = (value) => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value)) ? Number(value) : null;

const SKILLS = new Set(['speaking', 'reading', 'listening', 'course', 'grammar']);
const isWriting = (row) => row.skill === 'writing' && Boolean(text(row.assignment_id));

export function normalizeStudentWork(value, expectedStudentId) {
  const payload = object(value);
  const student = object(payload.student);
  if (!text(student.id) || student.id !== expectedStudentId || !Array.isArray(payload.items)) return null;
  const items = payload.items.map((value) => {
    const row = object(value);
    const skill = text(row.skill);
    if (!text(row.assignment_id) || !SKILLS.has(skill)) return null;
    return {
      assignment_id: row.assignment_id,
      title: text(row.title) || 'Bài tập chưa đặt tên',
      skill,
      due_at: nullableText(row.due_at),
      created_at: nullableText(row.created_at),
      archived: row.archived === true,
      status: text(row.status) || 'pending',
      submitted_at: nullableText(row.submitted_at),
      score_mode: nullableText(row.score_mode), max_score: finite(row.max_score), self_check_count: finite(row.self_check_count),
      raw_score: finite(row.raw_score),
      score: finite(row.score),
      artifact_kind: nullableText(row.artifact_kind),
      artifact_id: nullableText(row.artifact_id),
      has_writing: row.has_writing === true,
      bank_id: nullableText(row.bank_id),
      content_config: object(row.content_config),
    };
  }).filter(Boolean);
  return {
    student: {
      id: student.id,
      name: text(student.name),
      student_code: nullableText(student.student_code),
      activated: student.activated === true,
    },
    items,
    // Writing has its own screens and the dialog says so; it is not malformed data.
    discarded_item_count: payload.items.filter((row) => !isWriting(object(row))).length - items.length,
    homework_stale: payload.homework_stale === true,
  };
}

/**
 * Admin page that opens one learner's work, or null when the kind has no page of its own.
 * The class work dialog and the "Ai nộp" table both use it, so a new kind reaches both.
 */
export function studentArtifactHref(artifactKind, artifactId, cohortId = '') {
  if (!artifactId) return null;
  const id = encodeURIComponent(artifactId);
  switch (artifactKind) {
    case 'session':
      return `/admin/speaking/sessions?session=${id}&view=class${cohortId ? `&cohort=${encodeURIComponent(cohortId)}` : ''}`;
    case 'reading_attempt': return `/reading/review?attempt_id=${id}&from=admin`;
    case 'listening_attempt': return `/listening/review?attempt_id=${id}&from=admin`;
    case 'grammar_diagnostic': return `/admin/grammar-diagnostic?session=${id}`;
    case 'grammar_lesson_attempt': return `/admin/grammar-lessons?attempt=${id}`;
    default: return null;
  }
}

const ARTIFACT_LABEL = {
  session: 'Nghe bài',
  reading_attempt: 'Xem bài làm',
  listening_attempt: 'Xem bài làm',
  grammar_diagnostic: 'Xem hồ sơ Grammar',
  grammar_lesson_attempt: 'Xem từng câu',
};

export function studentWorkAction(item, cohortId = '') {
  const href = studentArtifactHref(item?.artifact_kind, item?.artifact_id, cohortId);
  if (href) return { kind: 'external', label: ARTIFACT_LABEL[item.artifact_kind], href };
  if (item?.has_writing) return { kind: 'writing', label: 'Xem tự luận' };
  const runtime = object(object(item?.content_config).runtime);
  const hasAdvancedVocabularyEvidence = runtime.kind === 'advanced_vocab' && item?.bank_id;
  if (item?.bank_id && (item.artifact_id || hasAdvancedVocabularyEvidence)) {
    return { kind: 'report', label: 'Xem từng câu' };
  }
  return null;
}

/** What a row says when studentWorkAction has nothing to open. */
export function studentWorkNoActionText(status) {
  if (status === 'no-account') return 'Chưa có bài để mở';
  if (status === 'submitted' || status === 'late') return 'Đã nộp, chưa tìm thấy bài làm';
  return 'Chưa nộp bài';
}
