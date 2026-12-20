// ENROLL-0060 FR-043 (G05-T07) — /contact form: pure rules shared with the
// component, so `node --test` checks behaviour rather than source strings.
// The limits mirror backend/routers/contact.py (the server stays the judge;
// this only lets the form say what is wrong before anything is sent).

const EMAIL_RE = /^[^@\s]{1,64}@[^@\s]+\.[^@\s]+$/;

export const CONTACT_LIMITS = Object.freeze({ name: 120, email: 254, bodyMin: 10, bodyMax: 4000 });

export const CONTACT_TOPICS = Object.freeze([
  { value: 'enrollment', label: 'Đăng ký khoá học' },
  { value: 'account', label: 'Tài khoản' },
  { value: 'content', label: 'Nội dung bài học' },
  { value: 'other', label: 'Khác' },
]);

export const CONTACT_COPY = Object.freeze({
  title: 'Gửi câu hỏi cho chúng tôi',
  name: 'Họ tên',
  email: 'Email',
  emailHint: 'Chúng tôi trả lời qua email này.',
  topic: 'Chủ đề',
  topicPlaceholder: 'Chọn chủ đề',
  body: 'Nội dung',
  bodyHint: 'Từ 10 đến 4000 ký tự. Đừng gửi mật khẩu, mã đăng nhập hay số thẻ.',
  submit: 'Gửi',
  sending: 'Đang gửi…',
  summary: 'Bạn kiểm tra lại các ô sau:',
  nameRequired: 'Bạn nhập họ tên.',
  nameTooLong: 'Họ tên tối đa 120 ký tự.',
  emailInvalid: 'Email chưa đúng.',
  topicRequired: 'Bạn chọn một chủ đề.',
  bodyTooShort: 'Nội dung cần ít nhất 10 ký tự.',
  bodyTooLong: 'Nội dung tối đa 4000 ký tự.',
  sentTitle: 'Đã gửi.',
  sent: 'Chúng tôi sẽ trả lời qua email của bạn.',
  sendAnother: 'Gửi câu hỏi khác',
  unavailable: 'Chưa gửi được lúc này. Nội dung bạn nhập vẫn còn, bạn thử lại sau ít phút nhé.',
  network: 'Chưa gửi được. Bạn kiểm tra mạng rồi thử lại nhé, nội dung bạn nhập vẫn còn.',
});

/** @param {unknown} value */
const text = (value) => (typeof value === 'string' ? value.trim() : '');

/**
 * @param {{ name?: unknown, email?: unknown, topic?: unknown, body?: unknown }} values
 * @returns {{ name?: string, email?: string, topic?: string, body?: string }} empty when valid
 */
export function validateContact(values) {
  /** @type {{ name?: string, email?: string, topic?: string, body?: string }} */
  const errors = {};
  const name = text(values.name);
  if (!name) errors.name = CONTACT_COPY.nameRequired;
  else if (name.length > CONTACT_LIMITS.name) errors.name = CONTACT_COPY.nameTooLong;
  const email = text(values.email);
  if (email.length > CONTACT_LIMITS.email || !EMAIL_RE.test(email)) errors.email = CONTACT_COPY.emailInvalid;
  if (!CONTACT_TOPICS.some((topic) => topic.value === values.topic)) errors.topic = CONTACT_COPY.topicRequired;
  const body = text(values.body);
  if (body.length < CONTACT_LIMITS.bodyMin) errors.body = CONTACT_COPY.bodyTooShort;
  else if (body.length > CONTACT_LIMITS.bodyMax) errors.body = CONTACT_COPY.bodyTooLong;
  return errors;
}

/** Request body for POST /api/contact (the honeypot carries whatever the hidden field holds). */
export function contactPayload(values) {
  return {
    name: text(values.name), email: text(values.email), topic: String(values.topic),
    body: text(values.body), website: String(values.website ?? ''),
  };
}

/**
 * What to say when the server refuses. A server answer carries its own
 * Vietnamese message (detail.message); a thrown fetch has no status. A 422
 * names the field at fault so the form can put it under that field.
 * @param {unknown} error
 * @returns {{ message: string, field: 'name' | 'email' | 'body' | null }}
 */
export function contactErrorMessage(error) {
  const e = /** @type {{ status?: unknown, detail?: unknown } | null} */ (error && typeof error === 'object' ? error : null);
  const status = typeof e?.status === 'number' ? e.status : null;
  if (status === null) return { message: CONTACT_COPY.network, field: null };
  const detail = e?.detail && typeof e.detail === 'object' ? /** @type {Record<string, unknown>} */ (e.detail) : null;
  const serverText = typeof detail?.message === 'string' && detail.message ? detail.message : null;
  if (status === 422 && serverText) {
    const field = detail?.field;
    return { message: serverText, field: field === 'name' || field === 'email' || field === 'body' ? field : null };
  }
  if (status >= 500 || !serverText) return { message: CONTACT_COPY.unavailable, field: null };
  return { message: serverText, field: null };
}

/**
 * True when POST /api/contact failed with HTTP 503 (service/table unavailable),
 * which enables the direct fallback email + copy actions in ContactForm.
 * @param {unknown} error
 * @returns {boolean}
 */
export function isContactServiceUnavailable(error) {
  const e = /** @type {{ status?: unknown } | null} */ (error && typeof error === 'object' ? error : null);
  return e?.status === 503;
}

// ERROR-REPORT-REF-PREFILL-1: match backend X-Request-ID ([A-Za-z0-9._:-]{1,128})
// and keep `from` strictly a single-origin safe pathname (no query/hash tokens).
const ERROR_REF_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const ERROR_FROM_RE = /^\/[A-Za-z0-9/_.-]{0,199}$/;

/** @param {unknown} value */
export function sanitizeErrorRef(value) {
  const ref = text(value);
  return ERROR_REF_RE.test(ref) ? ref : null;
}

/** @param {unknown} value */
export function sanitizeErrorFrom(value) {
  if (typeof value !== 'string') return null;
  const pathname = value.split(/[?#]/, 1)[0].trim();
  return !pathname.includes('//') && ERROR_FROM_RE.test(pathname) ? pathname : null;
}

/**
 * @param {string} basePath
 * @param {unknown} code
 * @param {unknown} pathname
 */
export function buildErrorReportHref(basePath, code, pathname) {
  const ref = sanitizeErrorRef(code);
  if (!ref) return basePath;
  const query = new URLSearchParams({ ref });
  const from = sanitizeErrorFrom(pathname);
  if (from) query.set('from', from);
  return `${basePath}?${query.toString()}`;
}

/**
 * Parse `?ref=...&from=...` for error-report prefill into ContactForm.
 * @param {unknown} search
 * @returns {{ body: string, topic: 'other' } | null}
 */
export function errorReportPrefill(search) {
  const query = new URLSearchParams(typeof search === 'string' ? search : '');
  const ref = sanitizeErrorRef(query.get('ref'));
  if (!ref) return null;
  const from = sanitizeErrorFrom(query.get('from'));
  const lines = [`Mã tham chiếu: ${ref}`];
  if (from) lines.push(`Trang: ${from}`);
  return {
    body: `${lines.join('\n')}\nMô tả lỗi: `,
    topic: 'other',
  };
}

/**
 * Apply error-report URL prefill to ContactForm state without clobbering drafts.
 * @template {{ body: string, topic: string }} T
 * @param {T} currentValues
 * @param {{ body?: unknown, topic?: unknown } | null | undefined} prefill
 * @returns {T}
 */
export function applyErrorReportPrefill(currentValues, prefill) {
  const prefillBody = typeof prefill?.body === 'string' ? prefill.body : '';
  if (!prefillBody) return currentValues;
  const body = typeof currentValues?.body === 'string' ? currentValues.body : '';
  const currentTopic = typeof currentValues?.topic === 'string' ? currentValues.topic : '';
  const validTopic = CONTACT_TOPICS.some((t) => t.value === prefill?.topic) ? String(prefill?.topic) : '';
  const refLine = prefillBody.split('\n')[0];
  if (!body.trim()) {
    return {
      ...currentValues,
      body: prefillBody,
      topic: currentTopic || validTopic,
    };
  }
  if (refLine && body.includes(refLine)) {
    return currentValues;
  }
  const header = prefillBody.replace(/\nMô tả lỗi:\s*$/, '');
  return {
    ...currentValues,
    body: `${header}\n${body}`,
    topic: currentTopic,
  };
}
