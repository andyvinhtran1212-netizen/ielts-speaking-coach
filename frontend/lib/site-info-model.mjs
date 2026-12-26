// PUBLICSITE-0059 FR-026 (G05-T23): shape of GET /api/public/site-info as the
// pages use it. Pure, so the server reader and the tests share one rule.
//
// A field the backend did not send, sent blank, or sent as a placeholder
// ("0900 XXX XXX") is null: the contact block hides that line rather than
// printing a value nobody can use. Flags are true only for a literal `true`.

/**
 * @typedef {{ email: string | null, phone: string | null, zalo: string | null, reply_hours: string | null }} SiteContact
 * @typedef {{ office_hours: string | null, confirm_sla: string | null, escalate_after: string | null }} SiteEnroll
 * @typedef {{ name: string | null, address: string | null, reg_label: string | null, reg_no: string | null, phone: string | null, email: string | null }} SiteOperator
 * @typedef {{ key: 'name' | 'address' | 'reg' | 'phone' | 'email', label: string, value: string }} OperatorRow
 * @typedef {{ contact: SiteContact, enroll: SiteEnroll, operator: SiteOperator, login_code_enabled: boolean, enroll_prelearn_chapter1: boolean, orders_open: boolean | null }} SiteInfo
 */

export const ALLOWED_OPERATOR_REG_LABELS = Object.freeze([
  'MST',
  'Số ĐKKD',
  'Số GCN ĐKKD hộ kinh doanh',
]);
const ALLOWED_OPERATOR_REG_LABEL_SET = new Set(ALLOWED_OPERATOR_REG_LABELS);

const PLACEHOLDER = /XXX/;
// Single mailbox only: enforce strict local-part and DNS domain-label syntax
// so malformed addresses or URL delimiters never reach `mailto:`.
const SAFE_MAILBOX_RE = /^[A-Za-z0-9_%+-]+(?:\.[A-Za-z0-9_%+-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;

export const AVER_FALLBACK_CONTACT_EMAIL = 'hello@averlearning.com';

/** @param {unknown} value @returns {string | null} */
export function siteText(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text && !PLACEHOLDER.test(text) ? text : null;
}

/** @param {unknown} value @returns {Record<string, unknown>} */
function record(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? /** @type {Record<string, unknown>} */ (value) : {};
}

/** Every field null/false: what a page shows when the read fails. @returns {SiteInfo} */
export function emptySiteInfo() {
  return normalizeSiteInfo(null);
}

/** @param {unknown} value @returns {string | null} */
function operatorRegLabel(value) {
  const label = siteText(value);
  return label && ALLOWED_OPERATOR_REG_LABEL_SET.has(label) ? label : null;
}

/** @param {unknown} raw @returns {SiteOperator} */
export function normalizeOperator(raw) {
  const op = record(raw);
  return {
    name: siteText(op.name),
    address: siteText(op.address),
    reg_label: operatorRegLabel(op.reg_label),
    reg_no: siteText(op.reg_no),
    phone: siteText(op.phone),
    email: siteText(op.email),
  };
}

/** @param {unknown} raw @returns {SiteInfo} */
export function normalizeSiteInfo(raw) {
  const body = record(raw);
  const contact = record(body.contact);
  const enroll = record(body.enroll);
  return {
    contact: {
      email: siteText(contact.email),
      phone: siteText(contact.phone),
      zalo: siteText(contact.zalo),
      reply_hours: siteText(contact.reply_hours),
    },
    enroll: {
      office_hours: siteText(enroll.office_hours),
      confirm_sla: siteText(enroll.confirm_sla),
      escalate_after: siteText(enroll.escalate_after),
    },
    operator: normalizeOperator(body.operator),
    login_code_enabled: body.login_code_enabled === true,
    enroll_prelearn_chapter1: body.enroll_prelearn_chapter1 === true,
    orders_open: typeof body.orders_open === 'boolean' ? body.orders_open : null,
  };
}

/**
 * Structured rows for the operator info block on `/contact`.
 * Returns `[]` when `name` is missing/blank; hides both `reg_label` and
 * `reg_no` unless `reg_label` is in the allowlist and `reg_no` is non-empty.
 * @param {Partial<SiteOperator> | null | undefined} operator
 * @returns {OperatorRow[]}
 */
export function operatorRows(operator) {
  const op = normalizeOperator(operator);
  if (!op.name) return [];
  /** @type {OperatorRow[]} */
  const rows = [{ key: 'name', label: 'Đơn vị cung cấp', value: op.name }];
  if (op.address) rows.push({ key: 'address', label: 'Địa chỉ', value: op.address });
  if (op.reg_label && op.reg_no) rows.push({ key: 'reg', label: op.reg_label, value: op.reg_no });
  if (op.phone) rows.push({ key: 'phone', label: 'Điện thoại', value: op.phone });
  if (op.email) rows.push({ key: 'email', label: 'Email', value: op.email });
  return rows;
}

/**
 * Single-line footer summary `{name} · {address} · {reg_label}: {reg_no} · {phone} · {email}`.
 * Returns `null` when `name` is missing/blank; omits missing fields without dangling `·`.
 * @param {Partial<SiteOperator> | null | undefined} operator
 * @returns {string | null}
 */
export function formatOperatorLine(operator) {
  const rows = operatorRows(operator);
  if (!rows.length) return null;
  return rows
    .map((row) => (row.key === 'reg' ? `${row.label}: ${row.value}` : row.value))
    .join(' · ');
}

/**
 * @typedef {{ key: 'email' | 'phone' | 'zalo' | 'reply_hours', label: string, value: string, href: string | null }} ContactRow
 */

/**
 * The visible rows of the contact block, always in the order
 * Email · Điện thoại · Zalo · Giờ trả lời, without the empty ones.
 * @param {Partial<SiteContact> | null | undefined} contact
 * @returns {ContactRow[]}
 */
export function contactRows(contact) {
  const c = contact ?? {};
  const email = siteText(c.email);
  const phone = siteText(c.phone);
  const dial = phone ? phone.replace(/[^\d+]/g, '') : '';
  const zalo = siteText(c.zalo);
  const hours = siteText(c.reply_hours);
  /** @type {ContactRow[]} */
  const rows = [];
  if (email) rows.push({ key: 'email', label: 'Email', value: email, href: SAFE_MAILBOX_RE.test(email) ? `mailto:${email}` : null });
  if (phone) rows.push({ key: 'phone', label: 'Điện thoại', value: phone, href: dial ? `tel:${dial}` : null });
  // Only an https link opens Zalo; a bare number or name is shown as text.
  if (zalo) rows.push({ key: 'zalo', label: 'Zalo', value: zalo, href: /^https:\/\//.test(zalo) ? zalo : null });
  if (hours) rows.push({ key: 'reply_hours', label: 'Giờ trả lời', value: hours, href: null });
  return rows;
}

/**
 * First direct contact channel for pre-enrollment questions, in priority
 * order: email -> phone -> zalo (`reply_hours` is not a channel).
 * @param {Partial<SiteContact> | null | undefined} contact
 * @returns {ContactRow | null}
 */
export function firstContactChannel(contact) {
  return contactRows(contact).find((row) => row.key !== 'reply_hours') ?? null;
}

/**
 * Pick the usable contact email from `getSiteInfo()` (or a raw email/contact
 * value), falling back to `AVER_FALLBACK_CONTACT_EMAIL` when empty or placeholder.
 * @param {unknown} siteInfoOrEmail
 * @returns {string}
 */
export function resolveContactEmail(siteInfoOrEmail) {
  let raw = null;
  if (typeof siteInfoOrEmail === 'string') {
    raw = siteInfoOrEmail;
  } else {
    const obj = record(siteInfoOrEmail);
    const contact = Object.prototype.hasOwnProperty.call(obj, 'contact') ? record(obj.contact) : obj;
    raw = contact.email;
  }
  const candidate = siteText(raw);
  return candidate && SAFE_MAILBOX_RE.test(candidate) ? candidate : AVER_FALLBACK_CONTACT_EMAIL;
}
