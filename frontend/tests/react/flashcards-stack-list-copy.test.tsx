// FLASHCARD-STACK-COUNT-COPY-1 (D-437): the stack list counts the auto
// groups the API returns and speaks of "nhóm", never "stack". Mounts the
// real vocab module in jsdom against a fake API (TESTPOLICY-0057).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { waitFor } from '@testing-library/react';

// @ts-expect-error -- plain browser module without type declarations
import { mount } from '../../public/js/vocab-modules/flashcards.js';

const BASE = 'https://api.test';
const auto = (id: string, name: string, card_count = 3) => ({ id, name, type: 'auto', card_count });
const manual = (id: string, name: string) => ({ id, name, type: 'manual', card_count: 2 });
const AUTOS = [
  auto('auto:due', 'Đến hạn hôm nay'),
  auto('auto:all_vocab', 'Tất cả từ vựng'),
  auto('auto:recent', 'Mới thêm gần đây'),
  auto('auto:weak', 'Cần ôn tập'),
];

let container: HTMLElement;
let handle: { unmount?: () => void } | undefined;

function serve(stacks: unknown, listOk = true) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === `${BASE}/auth/me`) return new Response(JSON.stringify({ flashcard_enabled: true }), { status: 200 });
    if (url === `${BASE}/api/flashcards/stacks`) {
      return listOk ? new Response(JSON.stringify({ stacks }), { status: 200 }) : new Response('{}', { status: 500 });
    }
    return new Response('{}', { status: 404 });
  }));
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  Object.assign(window, {
    api: { base: BASE },
    getSupabase: () => ({ auth: { getSession: async () => ({ data: { session: { access_token: 't' } } }) } }),
  });
});

afterEach(() => {
  handle?.unmount?.();
  handle = undefined;
  container.remove();
  vi.unstubAllGlobals();
  delete (window as { api?: unknown }).api;
  delete (window as { getSupabase?: unknown }).getSupabase;
});

const summary = () => container.querySelector('.fc-stacks-title')?.nextElementSibling?.textContent;

describe('flashcards stack list copy (D-437)', () => {
  it('4 auto + 2 personal groups: counts both, and the create button says "nhóm"', async () => {
    serve([...AUTOS, manual('m1', 'IELTS 1'), manual('m2', 'IELTS 2')]);
    handle = await mount(container, { embedded: true });
    await waitFor(() => expect(summary()).toBe('4 nhóm tự động + 2 nhóm cá nhân'));
    expect(container.querySelector('[data-action="open-stack-modal"]')?.textContent).toBe('+ Tạo nhóm mới');
    expect(container.querySelector('.fc-stacks-title')?.closest('[data-fc-container]')?.textContent).not.toMatch(/stack/i);
  });

  it('no personal group: only the auto count, without the "+ … nhóm cá nhân" part', async () => {
    serve(AUTOS);
    handle = await mount(container, { embedded: true });
    await waitFor(() => expect(summary()).toBe('4 nhóm tự động'));
  });

  it('create dialog and list error speak of "nhóm"', async () => {
    serve([], false);
    handle = await mount(container, { embedded: true });
    await waitFor(() => expect(container.querySelector('.state-msg.error')?.textContent).toBe('Không tải được danh sách nhóm. Thử lại sau.'));
    const label = container.querySelector('label[for="m-name"]');
    expect(label?.textContent).toBe('Tên nhóm');
    expect(Array.from(container.querySelectorAll('h2'), (h) => h.textContent)).toContain('Tạo nhóm mới');
  });
});
