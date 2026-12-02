// COURSELESSON-0064 FR-049: the learner link of the preview read is followed only when it stays inside the
// lesson pages (`/course/learn/…`). A foreign or protocol-relative link, or a read without one, gives null.
import { beforeEach, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/browser-api', () => ({
  getBrowserJson: vi.fn(),
  getBrowserJsonAt: api.get,
  postBrowserJsonAtWith: vi.fn(),
}));

import { fetchPreviewLearnerHref } from '@/lib/commerce-client';

beforeEach(() => {
  api.get.mockReset();
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith: vi.fn() } });
});

it.each([
  ['/course/learn/C1/B02', '/course/learn/C1/B02'],
  ['https://evil.example/course/learn/C1/B02', null],
  ['//evil.example/course/learn/C1', null],
  ['javascript:alert(1)', null],
  ['/courses/khoa-a', null],
  [undefined, null],
])('learner_href %s → %s', async (learnerHref, expected) => {
  api.get.mockResolvedValue({ title: 'x', ...(learnerHref === undefined ? {} : { learner_href: learnerHref }) });
  await expect(fetchPreviewLearnerHref('khoa-a', 'B02')).resolves.toBe(expected);
});
