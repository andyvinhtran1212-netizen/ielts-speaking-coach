// LIBRARY-0061 FR-019 on the home page (Repo Guard HOLD on 95a58bc7): a sample
// withdrawn from the Library is gone from the next load of `/`.
import { expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import { getHomeSample } from '@/app/(marketing)/home-sample';

const sample = {
  slug: 'tech-jobs', prompt_text: 'P?',
  essays: { '7.5': { text: 'Seven five paragraph.' }, '7.0': { text: 'x' }, '6.0': { text: 'y' } },
  delta_75_70: [], delta_70_60: [],
};

function fakeLibrary(state: { published: boolean }, calls: RequestInit[]) {
  return async (url: string, init: RequestInit) => {
    calls.push(init);
    const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status });
    if (url.includes('/api/library/writing-samples?')) return json({ items: state.published ? [{ slug: 'tech-jobs' }] : [] });
    if (url.includes('/api/library/writing-samples/tech-jobs')) return state.published ? json(sample) : json({}, 404);
    return json({}, 404);
  };
}

it('reads uncached and drops a sample as soon as the Library withdraws it', async () => {
  const state = { published: true };
  const calls: RequestInit[] = [];
  const f = fakeLibrary(state, calls);
  expect((await getHomeSample(f))?.slug).toBe('tech-jobs');
  state.published = false;
  expect(await getHomeSample(f)).toBeNull();
  expect(calls.length).toBeGreaterThanOrEqual(3);
  for (const init of calls) expect(init.cache).toBe('no-store');
});

it('a withdrawn sample whose list still names it (detail 404) is not shown', async () => {
  const f = async (url: string) => (url.includes('writing-samples?')
    ? new Response(JSON.stringify({ items: [{ slug: 'tech-jobs' }] }))
    : new Response('{}', { status: 404 }));
  expect(await getHomeSample(f)).toBeNull();
});

it('a failing fetch reads as "no sample"', async () => {
  expect(await getHomeSample(async () => { throw new Error('down'); })).toBeNull();
});
