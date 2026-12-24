const LEGACY_CHAIN_KEY = 'ielts_ft_session_ids';
const STATE_KEY = 'ielts_ft_state_v2';
const ACCEPTED_SESSION_STATUSES = new Set(['submitted', 'completed', 'analysis_failed']);
// Include a retry's 15s preflight, the 180s upload, its 15s reconciliation,
// and a small scheduling margin before declaring the recording retryable.
const DEFAULT_SUBMISSION_SETTLE_MS = 211_000;
const DEFAULT_FINALIZE_SETTLE_MS = 30_000;
let controllerSequence = 0;

export class SpeakingFullTestError extends Error {
  constructor(code, message, context = {}) {
    super(message, context.cause ? { cause: context.cause } : undefined);
    this.name = 'SpeakingFullTestError';
    this.code = code;
    this.cause_detail = context.cause || null;
    this.failures = context.failures || [];
    this.rejected = context.rejected || [];
  }
}

function cleanId(value) {
  return String(value == null ? '' : value).trim();
}

function uniqueIds(values) {
  const seen = new Set();
  const result = [];
  for (const value of Array.isArray(values) ? values : []) {
    const id = cleanId(value);
    if (id && !seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }
  return result;
}

function sameIds(left, right) {
  const a = uniqueIds(left);
  const b = uniqueIds(right);
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

function responseQuestionIds(responses) {
  return uniqueIds((Array.isArray(responses) ? responses : []).map((row) => (
    row && row.id ? row.question_id : null
  )));
}

function safeParse(raw) {
  try { return JSON.parse(raw || 'null'); } catch { return null; }
}

function defaultStorage() {
  try { return globalThis.sessionStorage || null; } catch { return null; }
}

function definitiveFinalizeStatus(error) {
  const status = error?.status != null ? Number(error.status) : null;
  return new Set([400, 401, 403, 404, 409, 413, 415, 422]).has(status)
    ? status
    : null;
}

function acceptedFinalizePayload(payload, sessionIds) {
  if (!payload || payload.accepted !== true) return false;
  const returned = uniqueIds(payload.session_ids);
  return sessionIds.every((id) => returned.includes(id));
}

const REJECTED_ANSWER_CODES = new Set(['no_answer', 'audio_too_short']);

function rejectedAnswerCode(error) {
  if (!error) return null;
  const raw = error.code || (error.detail && error.detail.code);
  const code = typeof raw === 'string' ? raw.trim() : '';
  return REJECTED_ANSWER_CODES.has(code) ? code : null;
}

function isAudioTooShortError(error) {
  return Boolean(
    error
    && (error.code === 'audio_too_short' || (error.detail && error.detail.code === 'audio_too_short')),
  );
}

/**
 * @param {{
 *   surface?: string,
 *   mode?: string | null,
 *   getReporter?: (() => ((message: string, extra: Record<string, unknown>, options?: { dedupeKey?: string }) => void) | null | undefined) | null,
 *   reportedKeys?: Set<string> | null,
 * }} [options]
 */
export function createSpeakingRetryKeptReporter({
  surface = 'full_test',
  mode = 'test_full',
  getReporter = null,
  reportedKeys = null,
} = {}) {
  const seen = reportedKeys instanceof Set ? reportedKeys : new Set();
  return function reportRetryKept({
    sessionId,
    questionId,
    part = null,
    error = null,
  } = {}) {
    try {
      if (isAudioTooShortError(error)) return;
      const key = `${cleanId(sessionId)}:${cleanId(questionId)}`;
      if (seen.has(key)) return;
      const reportError = typeof getReporter === 'function' ? getReporter() : null;
      if (typeof reportError !== 'function') return;
      seen.add(key);
      const detail = error && error.detail;
      const status = error && typeof error.status === 'number' && Number.isFinite(error.status)
        ? error.status
        : null;
      const rawCode = error && (error.code || (detail && detail.code));
      const code = typeof rawCode === 'string' && rawCode.trim()
        ? rawCode.trim().slice(0, 64)
        : null;
      reportError('speaking upload kept for retry', {
        type: 'speaking_upload_retry_kept',
        surface,
        part: part ?? null,
        mode: mode ?? null,
        status,
        code,
      }, { dedupeKey: `speaking_upload_retry_kept:${surface}:${key}` });
    } catch {
      // Telemetry must never break the retry flow.
    }
  };
}

export function resolveFullTestServerChain({
  serverParts = null,
  lookupFailed = false,
  currentPart = null,
  currentSessionId = null,
  nowMs = Date.now(),
} = {}) {
  if (lookupFailed === true) {
    return {
      kind: 'lookup_failed',
      sessionIds: [],
      expiredPart: null,
      reason: 'lookup_failed',
    };
  }
  if (serverParts == null) {
    return {
      kind: 'none',
      sessionIds: [],
      expiredPart: null,
      reason: null,
    };
  }
  if (!Array.isArray(serverParts)) {
    return {
      kind: 'invalid_chain',
      sessionIds: [],
      expiredPart: null,
      reason: 'invalid_payload',
    };
  }

  const byPart = new Map();
  let nonInProgress = false;
  for (const raw of serverParts) {
    const id = cleanId(raw?.id);
    const partNum = Number(raw?.part);
    const status = cleanId(raw?.status);
    if (!id || !Number.isInteger(partNum) || partNum < 1 || partNum > 3) {
      return {
        kind: 'invalid_chain',
        sessionIds: [],
        expiredPart: null,
        reason: 'invalid_part',
      };
    }
    if (byPart.has(partNum)) {
      return {
        kind: 'invalid_chain',
        sessionIds: [],
        expiredPart: null,
        reason: 'duplicate_part',
      };
    }
    if (status && status !== 'in_progress') {
      nonInProgress = true;
    }
    byPart.set(partNum, {
      id,
      part: partNum,
      status,
      resumeExpiresAt: raw?.resume_expires_at ?? null,
    });
  }

  if (nonInProgress) {
    const orderedIds = [];
    for (const p of [1, 2, 3]) {
      const entry = byPart.get(p);
      if (entry) orderedIds.push(entry.id);
    }
    return {
      kind: 'redirect_result',
      sessionIds: orderedIds,
      expiredPart: null,
      reason: 'not_in_progress',
    };
  }

  for (const p of [1, 2, 3]) {
    const entry = byPart.get(p);
    if (!entry) continue;
    const rawExp = entry.resumeExpiresAt;
    const expMs = (typeof rawExp === 'string' && rawExp.trim())
      ? Date.parse(rawExp.trim())
      : NaN;
    if (!Number.isFinite(expMs) || expMs <= nowMs) {
      return {
        kind: 'expired',
        sessionIds: [],
        expiredPart: p,
        reason: 'resume_expired',
      };
    }
  }

  const targetPart = Number(currentPart);
  const currentId = cleanId(currentSessionId);
  if (!Number.isInteger(targetPart) || targetPart < 1 || targetPart > 3 || !currentId) {
    return {
      kind: 'invalid_chain',
      sessionIds: [],
      expiredPart: null,
      reason: 'invalid_current',
    };
  }

  const sessionIds = [];
  for (let p = 1; p <= targetPart; p += 1) {
    const entry = byPart.get(p);
    if (!entry) {
      return {
        kind: 'invalid_chain',
        sessionIds: [],
        expiredPart: null,
        reason: 'missing_part',
      };
    }
    sessionIds.push(entry.id);
  }
  if (byPart.get(targetPart).id !== currentId) {
    return {
      kind: 'invalid_chain',
      sessionIds: [],
      expiredPart: null,
      reason: 'current_mismatch',
    };
  }

  return {
    kind: 'valid',
    sessionIds,
    expiredPart: null,
    reason: null,
  };
}

export class SpeakingFullTestController {
  constructor(environment = {}) {
    this.storage = Object.prototype.hasOwnProperty.call(environment, 'storage')
      ? environment.storage
      : defaultStorage();
    this.submit = environment.submit;
    this.finalize = environment.finalize;
    this.getSession = environment.getSession;
    this.onRetryKept = typeof environment.onRetryKept === 'function'
      ? environment.onRetryKept
      : null;
    this.submissionSettleMs = Number.isFinite(environment.submissionSettleMs)
      ? Math.max(1, environment.submissionSettleMs)
      : DEFAULT_SUBMISSION_SETTLE_MS;
    this.finalizeSettleMs = Number.isFinite(environment.finalizeSettleMs)
      ? Math.max(1, environment.finalizeSettleMs)
      : DEFAULT_FINALIZE_SETTLE_MS;
    // Browser timer functions require Window as their receiver. Keeping the
    // raw function and later calling `this.setTimer(...)` binds the controller
    // as `this`, which Chrome rejects with "Illegal invocation" exactly when
    // the first real upload/finalize reaches its settle deadline wrapper.
    this.setTimer = environment.setTimer || globalThis.setTimeout?.bind(globalThis);
    this.clearTimer = environment.clearTimer || globalThis.clearTimeout?.bind(globalThis);
    this.ownerId = null;
    this.controllerId = cleanId(environment.controllerId)
      || `speaking-full-test-${Date.now()}-${++controllerSequence}`;
    this.sessionIds = [];
    this.confirmed = new Map();
    this.pending = new Map();
    this.retryable = new Map();
    this.rejected = new Map();
    this.finalizing = null;
    this.disposed = false;
  }

  resolveServerChain(options = {}) {
    return resolveFullTestServerChain(options);
  }

  restore({
    ownerId,
    currentSessionId,
    currentPart = null,
    responses = [],
    responseLookupFailed = false,
    serverParts = null,
    serverPartsLookupFailed = false,
    nowMs = Date.now(),
  } = {}) {
    const owner = cleanId(ownerId);
    const current = cleanId(currentSessionId);
    if (!current) {
      throw new SpeakingFullTestError(
        'invalid_state',
        'Thiếu session hiện tại để khôi phục Full Test.',
      );
    }

    this.ownerId = owner || null;
    const persisted = this.#readState();
    // V2 state is account-scoped. A null owner can exist from an older boot
    // that ran before auth resolved, but it must not be adopted by whichever
    // signed-in account happens to restore next (and an anonymous restore must
    // not claim another account's chain either).
    const ownerMatches = persisted
      && !!owner
      && cleanId(persisted.owner_id) === owner;
    const persistedIds = ownerMatches ? uniqueIds(persisted.session_ids) : [];
    // A legacy-only install has no owner metadata, so keep its migration path.
    // Once v2 state exists and explicitly belongs to another account, however,
    // the unscoped legacy mirror must not be used as a fallback chain. Auth is
    // also required before adopting an ownerless legacy key from a shared tab.
    const legacyIds = owner && (!persisted || ownerMatches)
      ? uniqueIds(safeParse(this.#get(LEGACY_CHAIN_KEY)))
      : [];

    const serverResolution = resolveFullTestServerChain({
      serverParts,
      lookupFailed: serverPartsLookupFailed,
      currentPart,
      currentSessionId: current,
      nowMs,
    });
    if (serverResolution.kind === 'valid') {
      // Server chain is canonical and overwrites any stale tab chain (including
      // a chain left behind by a different Full Test attempt in the same tab).
      this.sessionIds = serverResolution.sessionIds.slice();
    } else {
      const candidate = persistedIds.includes(current)
        ? persistedIds
        : (legacyIds.includes(current) ? legacyIds : [current]);
      this.sessionIds = candidate.slice(0, candidate.indexOf(current) + 1);
    }

    this.confirmed.clear();
    if (ownerMatches && persisted.confirmed && typeof persisted.confirmed === 'object') {
      for (const sid of this.sessionIds) {
        const questionIds = uniqueIds(persisted.confirmed[sid]);
        if (questionIds.length) this.confirmed.set(sid, new Set(questionIds));
      }
    }
    // An empty response list is authoritative only when its lookup succeeded.
    // Preserve the local resume ledger on an indeterminate backend read.
    if (responseLookupFailed !== true) this.confirmCanonical(current, responses);
    this.#persist(true);
    return this.getSnapshot();
  }

  replaceChain(sessionIds) {
    const ids = uniqueIds(sessionIds);
    if (!ids.length) {
      throw new SpeakingFullTestError('invalid_state', 'Full Test chưa có session nào.');
    }
    this.sessionIds = ids;
    for (const sid of Array.from(this.confirmed.keys())) {
      if (!ids.includes(sid)) this.confirmed.delete(sid);
    }
    this.#persist();
    return ids.slice();
  }

  replaceChainIfCurrent(expectedSessionIds, sessionIds) {
    const expected = uniqueIds(expectedSessionIds);
    const ids = uniqueIds(sessionIds);
    if (!this.ownerId || !expected.length || !ids.length) return false;

    // A session-creation request can settle after its route unmounts. Only let
    // that old controller extend shared storage while the persisted chain is
    // still exactly the chain it started from. A newer Full Test wins.
    const persisted = this.#readState();
    if (
      !persisted
      || persisted.owner_id !== this.ownerId
      || persisted.controller_id !== this.controllerId
      || !sameIds(persisted.session_ids, expected)
    ) return false;

    this.sessionIds = ids;
    this.confirmed.clear();
    if (persisted.confirmed && typeof persisted.confirmed === 'object') {
      for (const sid of ids) {
        const questionIds = uniqueIds(persisted.confirmed[sid]);
        if (questionIds.length) this.confirmed.set(sid, new Set(questionIds));
      }
    }
    this.#writeState(this.controllerId);
    return true;
  }

  confirmCanonical(sessionId, responses) {
    const sid = cleanId(sessionId);
    if (!sid) return;
    const ids = responseQuestionIds(responses);
    // The session payload is canonical truth for the current part, including
    // the empty case. Keeping locally-confirmed ids that are absent from this
    // readback can skip an answer after a failed/partial persistence attempt:
    // sessionStorage is only a resume cache, never proof that a response row
    // exists. Sealed sittings remain safe because their read contract returns
    // response_receipts for every persisted answer.
    if (ids.length) this.confirmed.set(sid, new Set(ids));
    else this.confirmed.delete(sid);
    this.#persist();
  }

  confirmedQuestionIds(sessionId) {
    return Array.from(this.confirmed.get(cleanId(sessionId)) || []);
  }

  submitAnswer({ sessionId, questionId, blob, priorResponseId = null, part = null } = {}) {
    if (this.disposed) return Promise.reject(this.#disposedError());
    if (this.finalizing) {
      return Promise.reject(new SpeakingFullTestError(
        'finalizing',
        'Full Test đang được chốt. Không thể gửi thêm bản ghi.',
      ));
    }
    const sid = cleanId(sessionId);
    const qid = cleanId(questionId);
    if (!sid || !qid || !blob || typeof this.submit !== 'function') {
      return Promise.reject(new SpeakingFullTestError(
        'invalid_submission',
        'Thiếu dữ liệu bản ghi Full Test. Hãy ghi âm lại câu này.',
      ));
    }

    const key = `${sid}\u0000${qid}`;
    const existing = this.pending.get(key);
    if (existing && existing.blob === blob) return existing.promise;

    const item = { sessionId: sid, questionId: qid, blob, priorResponseId };
    const entryPart = part ?? null;
    const run = () => Promise.resolve()
      .then(() => {
        if (this.disposed) throw this.#disposedError();
        return this.#settleWithin(
          this.submit(item),
          this.submissionSettleMs,
          () => new SpeakingFullTestError(
            'submission_timeout',
            'Bản ghi vẫn đang chờ máy chủ xác nhận. Hãy thử gửi lại.',
          ),
        );
      })
      .then((result) => {
        if (this.disposed) return result;
        const set = this.confirmed.get(sid) || new Set();
        set.add(qid);
        this.confirmed.set(sid, set);
        this.retryable.delete(key);
        this.rejected.delete(key);
        this.#persist();
        return result;
      })
      .catch((error) => {
        if (!this.disposed) {
          const rejCode = rejectedAnswerCode(error);
          if (rejCode) {
            // C3: rejected answers discard the blob and move exclusively to `rejected`.
            this.retryable.delete(key);
            this.rejected.set(key, {
              sessionId: sid,
              questionId: qid,
              part: entryPart,
              code: rejCode,
              error,
            });
          } else {
            // C3: transient/other errors move exclusively to `retryable`.
            this.rejected.delete(key);
            this.retryable.set(key, { ...item, part: entryPart, error });
            try {
              this.onRetryKept?.({
                sessionId: sid,
                questionId: qid,
                part: entryPart,
                error,
              });
            } catch {
              // Telemetry must never break retry retention.
            }
          }
        }
        throw error;
      });
    // A duplicate caller for the same Blob shares one mutation. A genuinely
    // newer take must run after the current request, never inherit its result.
    const operation = existing
      ? existing.promise.then(run, run)
      : run();
    const entry = { blob, promise: operation };
    this.pending.set(key, entry);
    void operation.finally(() => {
      if (this.pending.get(key) === entry) this.pending.delete(key);
    }).catch(() => {});
    return operation;
  }

  replaceRejected(items) {
    for (const raw of Array.isArray(items) ? items : []) {
      const sid = cleanId(raw?.sessionId);
      const qid = cleanId(raw?.questionId);
      if (!sid || !qid) continue;
      const key = `${sid}\u0000${qid}`;
      if (this.confirmed.get(sid)?.has(qid)) continue;
      if (this.pending.has(key) || this.retryable.has(key)) continue;
      if (!this.rejected.has(key)) {
        this.rejected.set(key, {
          sessionId: sid,
          questionId: qid,
          part: raw?.part ?? null,
          code: typeof raw?.code === 'string' && raw.code.trim() ? raw.code.trim() : 'missing_response',
          error: raw?.error || null,
        });
      }
    }
    return this.#rejectedSnapshot();
  }

  markServerConfirmed(sessionId, questionIds) {
    const sid = cleanId(sessionId);
    if (!sid) return false;
    let changed = false;
    const set = this.confirmed.get(sid) || new Set();
    for (const rawId of Array.isArray(questionIds) ? questionIds : []) {
      const qid = cleanId(rawId);
      if (!qid) continue;
      const key = `${sid}\u0000${qid}`;
      if (!set.has(qid)) {
        set.add(qid);
        changed = true;
      }
      if (this.rejected.delete(key)) changed = true;
      if (this.retryable.delete(key)) changed = true;
    }
    if (set.size) this.confirmed.set(sid, set);
    if (changed) this.#persist();
    return changed;
  }

  clearRejectedForSession(sessionId) {
    const sid = cleanId(sessionId);
    if (!sid) return 0;
    let removed = 0;
    for (const [key, item] of Array.from(this.rejected.entries())) {
      if (item.sessionId === sid) {
        this.rejected.delete(key);
        removed++;
      }
    }
    return removed;
  }

  async retryFailed() {
    if (this.disposed) throw this.#disposedError();
    const items = Array.from(this.retryable.values());
    if (!items.length) {
      if (this.rejected.size) {
        throw new SpeakingFullTestError(
          'answers_rejected',
          'Còn câu cần ghi lại trước khi chốt bài.',
          { failures: this.#failureSnapshot(), rejected: this.#rejectedSnapshot() },
        );
      }
      return this.getSnapshot();
    }
    const settled = await Promise.allSettled(items.map((item) => this.submitAnswer(item)));
    const failures = settled.filter((result) => result.status === 'rejected');
    if (this.rejected.size) {
      throw new SpeakingFullTestError(
        'answers_rejected',
        'Còn câu cần ghi lại trước khi chốt bài.',
        { failures: this.#failureSnapshot(), rejected: this.#rejectedSnapshot() },
      );
    }
    if (failures.length) {
      throw new SpeakingFullTestError(
        'answers_pending',
        'Một số bản ghi vẫn chưa gửi được.',
        { failures: this.#failureSnapshot() },
      );
    }
    return this.getSnapshot();
  }

  finalizeFullTest() {
    if (this.disposed) return Promise.reject(this.#disposedError());
    if (this.finalizing) return this.finalizing;
    const operation = this.#finalizeOnce();
    this.finalizing = operation;
    void operation.finally(() => {
      if (this.finalizing === operation) this.finalizing = null;
    }).catch(() => {});
    return operation;
  }

  async #finalizeOnce() {
    // Drain until stable rather than awaiting one snapshot. A submission that
    // was already admitted before finalize started must settle too.
    while (this.pending.size) {
      const pending = Array.from(this.pending.values(), (entry) => entry.promise);
      await Promise.allSettled(pending);
    }
    if (this.disposed) throw this.#disposedError();
    if (this.rejected.size) {
      throw new SpeakingFullTestError(
        'answers_rejected',
        'Còn câu cần ghi lại trước khi chốt bài.',
        { failures: this.#failureSnapshot(), rejected: this.#rejectedSnapshot() },
      );
    }
    if (this.retryable.size) {
      throw new SpeakingFullTestError(
        'answers_pending',
        'Còn bản ghi chưa gửi được. Hãy gửi lại trước khi chốt bài.',
        { failures: this.#failureSnapshot() },
      );
    }
    if (this.sessionIds.length !== 3) {
      throw new SpeakingFullTestError(
        'incomplete_chain',
        'Full Test chưa đủ ba phần nên chưa thể chốt bài.',
      );
    }
    if (typeof this.finalize !== 'function') {
      throw new SpeakingFullTestError(
        'runtime_unavailable',
        'Không thể chốt Full Test. Hãy tải lại trang.',
      );
    }

    const body = { p1_id: this.sessionIds[0] };
    if (this.sessionIds[1]) body.p2_id = this.sessionIds[1];
    if (this.sessionIds[2]) body.p3_id = this.sessionIds[2];

    try {
      const payload = await this.#settleWithin(
        this.finalize(body),
        this.finalizeSettleMs,
        () => new SpeakingFullTestError(
          'ambiguous_finalize',
          'Máy chủ chưa xác nhận yêu cầu chốt bài trong thời gian dự kiến.',
        ),
      );
      if (this.disposed) throw this.#disposedError();
      if (!acceptedFinalizePayload(payload, this.sessionIds)) {
        throw new SpeakingFullTestError(
          'ambiguous_finalize',
          'Máy chủ chưa xác nhận đã nhận yêu cầu chốt bài.',
        );
      }
      this.clear();
      return payload;
    } catch (error) {
      if (this.disposed) throw this.#disposedError();
      const rejectedStatus = definitiveFinalizeStatus(error);
      if (rejectedStatus) {
        const code = rejectedStatus === 401
          ? 'auth_required'
          : (rejectedStatus === 403 ? 'finalize_forbidden' : 'finalize_rejected');
        throw new SpeakingFullTestError(
          code,
          error?.message || 'Máy chủ từ chối chốt Full Test. Hãy kiểm tra bài thi.',
          { cause: error },
        );
      }
      const reconciled = await this.#reconcileFinalize();
      if (this.disposed) throw this.#disposedError();
      if (reconciled) {
        const result = {
          accepted: true,
          session_ids: this.sessionIds.slice(),
          _reconciled: true,
        };
        this.clear();
        return result;
      }
      if (error instanceof SpeakingFullTestError) throw error;
      throw new SpeakingFullTestError(
        'ambiguous_finalize',
        'Chưa thể xác nhận Full Test đã được chốt. Hãy thử lại.',
        { cause: error },
      );
    }
  }

  async #reconcileFinalize() {
    if (typeof this.getSession !== 'function') return false;
    try {
      const sessions = await Promise.all(this.sessionIds.map((id) => this.getSession(id)));
      return sessions.every((session) => (
        session && ACCEPTED_SESSION_STATUSES.has(cleanId(session.status))
      ));
    } catch {
      return false;
    }
  }

  hasUnsavedAudio() {
    return this.pending.size > 0 || this.retryable.size > 0;
  }

  getSnapshot() {
    return {
      sessionIds: this.sessionIds.slice(),
      confirmed: Object.fromEntries(Array.from(this.confirmed, ([sid, ids]) => (
        [sid, Array.from(ids)]
      ))),
      pendingCount: this.pending.size,
      retryCount: this.retryable.size,
      rejectedCount: this.rejected.size,
      failures: this.#failureSnapshot(),
      rejected: this.#rejectedSnapshot(),
      finalizing: !!this.finalizing,
    };
  }

  clear() {
    const persisted = this.#readState();
    const persistedOwner = cleanId(persisted?.owner_id);
    const ownsPersisted = !!persisted
      && sameIds(persisted.session_ids, this.sessionIds)
      && (!persistedOwner || persistedOwner === this.ownerId);
    const legacyIds = uniqueIds(safeParse(this.#get(LEGACY_CHAIN_KEY)));
    const ownsLegacy = sameIds(legacyIds, this.sessionIds);
    if (ownsPersisted) this.#remove(STATE_KEY);
    if (ownsLegacy) this.#remove(LEGACY_CHAIN_KEY);
    return ownsPersisted || ownsLegacy;
  }

  destroy() {
    this.disposed = true;
    // Release queued audio. Requests that were already sent can still settle.
    this.pending.clear();
    this.retryable.clear();
    this.rejected.clear();
  }

  #disposedError() {
    return new SpeakingFullTestError('disposed', 'Trang Full Test đã đóng. Hãy mở lại bài thi.');
  }

  #failureSnapshot() {
    return Array.from(this.retryable.values(), (item) => ({
      sessionId: item.sessionId,
      questionId: item.questionId,
      part: item.part ?? null,
      code: item.error?.code || 'submission_failed',
      message: item.error?.message || '',
    }));
  }

  #rejectedSnapshot() {
    return Array.from(this.rejected.values(), (item) => ({
      sessionId: item.sessionId,
      questionId: item.questionId,
      part: item.part ?? null,
      code: item.code || 'no_answer',
    }));
  }

  #settleWithin(operation, milliseconds, timeoutError) {
    if (typeof this.setTimer !== 'function' || typeof this.clearTimer !== 'function') {
      return Promise.resolve(operation);
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = this.setTimer(() => {
        if (settled) return;
        settled = true;
        reject(timeoutError());
      }, milliseconds);
      Promise.resolve(operation).then(
        (value) => {
          if (settled) return;
          settled = true;
          this.clearTimer(timer);
          resolve(value);
        },
        (error) => {
          if (settled) return;
          settled = true;
          this.clearTimer(timer);
          reject(error);
        },
      );
    });
  }

  #readState() {
    const parsed = safeParse(this.#get(STATE_KEY));
    return parsed && parsed.version === 2 ? parsed : null;
  }

  #persist(force = false) {
    if (!this.sessionIds.length) return;
    const current = this.#readState();
    if (
      !force
      && current?.controller_id
      && current.controller_id !== this.controllerId
    ) return false;
    this.#writeState(this.controllerId);
    return true;
  }

  #writeState(controllerId) {
    const confirmed = Object.fromEntries(Array.from(this.confirmed, ([sid, ids]) => (
      [sid, Array.from(ids)]
    )));
    this.#set(LEGACY_CHAIN_KEY, JSON.stringify(this.sessionIds));
    this.#set(STATE_KEY, JSON.stringify({
      version: 2,
      owner_id: this.ownerId,
      controller_id: controllerId,
      session_ids: this.sessionIds,
      confirmed,
    }));
  }

  #get(key) {
    try { return this.storage?.getItem?.(key) ?? null; } catch { return null; }
  }

  #set(key, value) {
    try { this.storage?.setItem?.(key, value); } catch { /* storage is best-effort */ }
  }

  #remove(key) {
    try { this.storage?.removeItem?.(key); } catch { /* storage is best-effort */ }
  }
}
