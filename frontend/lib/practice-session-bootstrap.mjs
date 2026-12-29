import { withDeadline } from './request-with-timeout.mjs';

const BOOTSTRAP_SOURCE = 'next-native-bootstrap-v1';

export class PracticeBootstrapError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'PracticeBootstrapError';
    this.code = code;
    this.status = Number.isInteger(options.status) ? options.status : null;
    this.request_id = typeof options.request_id === 'string' ? options.request_id : null;
    this.ref = typeof options.ref === 'string' ? options.ref : null;
    this.renderer_affinity = typeof options.renderer_affinity === 'string'
      ? options.renderer_affinity
      : null;
    this.destination = typeof options.destination === 'string' ? options.destination : null;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

export function createPracticeBootstrapOnce(loader) {
  if (typeof loader !== 'function') {
    throw new TypeError('practice-bootstrap-loader-required');
  }
  let promise = null;
  return function loadOnce() {
    if (!promise) promise = Promise.resolve().then(loader);
    return promise;
  };
}

export function readPracticeSessionId(search) {
  const value = new URLSearchParams(search || '').get('session_id');
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function requireApi(api) {
  if (!api
      || typeof api.get !== 'function'
      || typeof api.post !== 'function'
      || typeof api.getWith !== 'function'
      || typeof api.postWith !== 'function') {
    throw new PracticeBootstrapError(
      'api_unavailable',
      'Không thể kết nối dịch vụ bài luyện. Hãy tải lại trang.',
    );
  }
}

function apiFailure(code, error, fallback) {
  const status = Number.isInteger(error?.status) ? error.status : null;
  if (status === 401) {
    return new PracticeBootstrapError('auth_required', '', {
      status,
      request_id: error?.request_id,
      ref: error?.ref,
      cause: error,
    });
  }
  // Preserve actionable client errors (missing/forbidden/rate-limited), as the
  // legacy player did. Keep 5xx internals behind a stable user-facing message.
  const message = status && status >= 400 && status < 500 && error?.message
    ? error.message
    : fallback;
  return new PracticeBootstrapError(code, message, {
    status,
    request_id: error?.request_id,
    ref: error?.ref,
    cause: error,
  });
}

/** A session in one of these states never takes another answer. */
const CLOSED_STATUSES = new Set(['completed', 'submitted', 'analysis_failed']);
const OPEN_FAILED = 'Không mở được bài nói này. Hãy tải lại trang.';

/** Where the answers of a closed session are shown. */
async function closedSessionDestination(read, session, sessionId) {
  if (session.sitting_id) return '/mock-exam?sitting=' + encodeURIComponent(session.sitting_id);
  const single = '/result?id=' + encodeURIComponent(sessionId);
  if (session.mode !== 'test_full') return single;
  try {
    // Only the history list names Part 1, and only once the server holds all three Parts.
    const rows = await read('/sessions?part=' + encodeURIComponent(session.part) + '&limit=50');
    const row = Array.isArray(rows) ? rows.find((item) => item?.id === sessionId) : null;
    return row?.full_test_p1_id
      ? '/speaking/full-test/result?p1=' + encodeURIComponent(row.full_test_p1_id)
      : single;
  } catch {
    return single;
  }
}

/**
 * The renderer claim takes only a session still in progress, so its 404 says
 * nothing about a finished one. Read the session once to tell the two apart.
 */
async function unclaimableSession(api, sessionId, claimError) {
  const read = (path) => withDeadline(api.getWith(path, undefined, { noRedirect: true }));
  let session;
  try {
    session = await read('/sessions/' + encodeURIComponent(sessionId));
  } catch (error) {
    if (error?.status === 401) return apiFailure('auth_required', error, '');
    return error?.status === 404
      ? new PracticeBootstrapError('session_not_found', 'Không tìm thấy bài nói này.', { status: 404, cause: claimError })
      : new PracticeBootstrapError('session_open_failed', OPEN_FAILED, { status: error?.status, cause: error });
  }
  if (!CLOSED_STATUSES.has(session?.status)) {
    return new PracticeBootstrapError('session_open_failed', OPEN_FAILED, { status: 404, cause: claimError });
  }
  return new PracticeBootstrapError('session_closed', '', {
    destination: await closedSessionDestination(read, session, sessionId),
  });
}

export async function loadPracticeBootstrap({ api, sessionId, userId, onPhase }) {
  requireApi(api);
  if (typeof sessionId !== 'string' || !sessionId.trim()) {
    throw new PracticeBootstrapError(
      'missing_session_id',
      'Thiếu session_id trong URL. Hãy bắt đầu phiên mới từ Dashboard.',
    );
  }

  const canonicalSessionId = sessionId.trim();
  const encodedSessionId = encodeURIComponent(canonicalSessionId);
  const phase = typeof onPhase === 'function' ? onPhase : () => {};

  phase('Đang xác nhận phiên bản player...');
  let affinityClaim;
  try {
    affinityClaim = await api.postWith(
      '/sessions/' + encodedSessionId + '/renderer-affinity',
      { renderer_affinity: 'next' },
      undefined,
      { noRedirect: true },
    );
  } catch (error) {
    if (error?.status === 404) throw await unclaimableSession(api, canonicalSessionId, error);
    throw apiFailure(
      'renderer_affinity_claim_failed',
      error,
      'Không thể xác nhận phiên bản player. Hãy tải lại trang.',
    );
  }
  const claimedRenderer = affinityClaim?.renderer_affinity;
  if (claimedRenderer !== 'legacy' && claimedRenderer !== 'next') {
    throw new PracticeBootstrapError(
      'invalid_renderer_affinity',
      'Không thể xác nhận phiên bản player. Hãy tải lại trang.',
    );
  }
  if (claimedRenderer !== 'next') {
    throw new PracticeBootstrapError('renderer_affinity_mismatch', '', {
      renderer_affinity: claimedRenderer,
    });
  }

  phase('Đang tải session...');
  let sessionData;
  try {
    sessionData = await api.getWith(
      '/sessions/' + encodedSessionId,
      undefined,
      { noRedirect: true },
    );
  } catch (error) {
    throw apiFailure(
      'session_load_failed',
      error,
      'Không thể tải session. Hãy kiểm tra kết nối và thử lại.',
    );
  }
  if (!sessionData || typeof sessionData !== 'object' || Array.isArray(sessionData)) {
    throw new PracticeBootstrapError(
      'invalid_session',
      'Không thể tải session. Hãy kiểm tra kết nối và thử lại.',
    );
  }
  if (sessionData.mode === 'test_full' && sessionData.response_lookup_failed === true) {
    throw new PracticeBootstrapError(
      'response_lookup_failed',
      'Không thể đọc tiến độ bài thi. Hãy tải lại trang trước khi ghi âm tiếp.',
    );
  }

  phase('Đang tải câu hỏi...');
  let questions;
  try {
    questions = await api.getWith(
      '/sessions/' + encodedSessionId + '/questions',
      undefined,
      { noRedirect: true },
    );
  } catch (error) {
    throw apiFailure(
      'questions_load_failed',
      error,
      'Không thể tải câu hỏi. Hãy kiểm tra kết nối và thử lại.',
    );
  }
  if (questions != null && !Array.isArray(questions)) {
    throw new PracticeBootstrapError(
      'invalid_questions',
      'Dữ liệu câu hỏi không hợp lệ. Hãy tải lại trang.',
    );
  }

  if (!questions || questions.length === 0) {
    phase('Đang tạo câu hỏi với AI...');
    try {
      questions = await api.postWith(
        '/sessions/' + encodedSessionId + '/questions/generate',
        {},
        undefined,
        { noRedirect: true },
      );
    } catch (error) {
      throw apiFailure(
        'question_generation_failed',
        error,
        'Không thể tạo câu hỏi. Hãy kiểm tra kết nối mạng và thử lại.',
      );
    }
  }

  if (!Array.isArray(questions) || questions.length === 0) {
    throw new PracticeBootstrapError(
      'no_questions',
      'Không thể tạo câu hỏi. Hãy kiểm tra kết nối mạng và thử lại.',
    );
  }

  return Object.freeze({
    source: BOOTSTRAP_SOURCE,
    rendererAffinity: claimedRenderer,
    sessionId: canonicalSessionId,
    userId: typeof userId === 'string' && userId ? userId : null,
    sessionData,
    questions: questions.slice(),
  });
}

export function isNextPracticeBootstrap(value) {
  return !!value
    && value.source === BOOTSTRAP_SOURCE
    && value.rendererAffinity === 'next'
    && typeof value.sessionId === 'string'
    && value.sessionId.length > 0
    && !!value.sessionData
    && typeof value.sessionData === 'object'
    && !Array.isArray(value.sessionData)
    && Array.isArray(value.questions)
    && value.questions.length > 0;
}
