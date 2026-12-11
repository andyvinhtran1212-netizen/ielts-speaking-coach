import type { ApiGetJson } from '../../lib/openapi-contract';
import type { components } from '../../types/api.d.ts';

type Schemas = components['schemas'];
type WeakPhonemeItem = Schemas['WeakPhonemeItem'];
type WeakPhonemesResponse = Schemas['WeakPhonemesResponse'];
type RoutePayload = ApiGetJson<'/api/speaking/weak-phonemes'>;

const item: WeakPhonemeItem = {
  symbol: 'th',
  ipa: 'θ',
  examples: ['think', 'bath', 'three'],
  tip_vn: 'Lưỡi chạm răng trên, thổi hơi.',
  count: 5,
};

const emptyResponse: RoutePayload = {
  window_days: 30,
  sample_count: 0,
  items: [],
};

const populatedResponse: WeakPhonemesResponse = {
  window_days: 30,
  sample_count: 12,
  items: [item],
};

// @ts-expect-error sample_count is required
const missingSampleCount: WeakPhonemesResponse = { window_days: 30 };
// @ts-expect-error symbol is required on WeakPhonemeItem
const missingSymbol: WeakPhonemeItem = { ipa: 'θ', examples: [], tip_vn: 'tip', count: 3 };

void [emptyResponse, populatedResponse, missingSampleCount, missingSymbol];
