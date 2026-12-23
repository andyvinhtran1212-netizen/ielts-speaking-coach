export type CreditSource = 'online' | 'class';

export type FullTestCreditsState =
  | { metered: false }
  | {
      metered: true;
      required: number;
      balance: number;
      creditSource: CreditSource;
    };

export type FullTestCreditNotice = {
  enough: boolean;
  text: string;
  sourceNote: string | null;
  linkHref: string | null;
  linkLabel: string | null;
  partHint: string | null;
};

export const FULL_TEST_CREDITS_REFRESH_EVENT = 'aver:fulltest-credits-refresh';

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

export function parseFullTestCredits(raw: unknown): FullTestCreditsState | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.metered === false) return { metered: false };
  if (obj.metered !== true) return null;
  if (!isNonNegativeInt(obj.required) || !isNonNegativeInt(obj.balance)) return null;
  const source: CreditSource = obj.credit_source === 'class' ? 'class' : 'online';
  return {
    metered: true,
    required: obj.required,
    balance: obj.balance,
    creditSource: source,
  };
}

export function parseInsufficientCredits402(
  error: unknown,
): { required: number; balance: number; creditSource: CreditSource } | null {
  if (!error || typeof error !== 'object') return null;
  const rec = error as Record<string, unknown>;
  const status = typeof rec.status === 'number'
    ? rec.status
    : typeof rec.statusCode === 'number'
      ? rec.statusCode
      : null;
  if (status !== 402) return null;
  const body = rec.body && typeof rec.body === 'object' ? (rec.body as Record<string, unknown>) : null;
  const data = rec.data && typeof rec.data === 'object' ? (rec.data as Record<string, unknown>) : null;
  const detail = (rec.detail ?? body?.detail ?? data?.detail ?? null) as Record<string, unknown> | null;
  if (!detail || typeof detail !== 'object') return null;
  if (detail.error_code !== 'insufficient_credits') return null;
  if (!isNonNegativeInt(detail.required) || !isNonNegativeInt(detail.balance)) return null;
  const creditSource: CreditSource = detail.credit_source === 'class' ? 'class' : 'online';
  return { required: detail.required, balance: detail.balance, creditSource };
}

export function formatFullTestCreditNotice(state: FullTestCreditsState): FullTestCreditNotice | null {
  if (!state.metered) return null;
  if (state.balance >= state.required) {
    return {
      enough: true,
      text: `Full Test dùng ${state.required} lượt chấm AI. Bạn còn ${state.balance} lượt Speaking.`,
      sourceNote: null,
      linkHref: null,
      linkLabel: null,
      partHint: null,
    };
  }
  return {
    enough: false,
    text: `Full Test cần ${state.required} lượt chấm AI, bạn còn ${state.balance} lượt Speaking.`,
    sourceNote: state.creditSource === 'class' ? 'Liên hệ giáo viên để được cấp thêm.' : null,
    linkHref: state.creditSource === 'online' ? '/account' : null,
    linkLabel: state.creditSource === 'online' ? 'Xem khoá học và lượt AI' : null,
    partHint: state.balance >= 1 ? 'Bạn vẫn luyện từng Part được.' : null,
  };
}
