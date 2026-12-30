// PHONE-BLOCK-ZOOM-HINT-1 (item 928), spec 0081: a computer whose page is zoomed in is stopped by the same width rule
// as a phone, so the block says how to fix it. A device with touch only keeps the text it has always had.
import { act, cleanup, render, screen } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), usePathname: () => '/tests' }));
vi.mock('@/components/learner/learner-frame', () => ({
  LearnerFrame: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
}));
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-1' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));

import { TestsHubV2 } from '@/app/(authed-full-test)/tests/tests-hub-v2';
import { ExamEntryGate } from '@/components/exam-room/exam-entry-gate';
import { FullTestPhoneBlock } from '@/components/exam-room/full-test-phone-block';

const EN = 'On a computer? Set the browser zoom to 100% (Ctrl or Command + 0) or make the window wider.';
const VI = 'Nếu bạn đang dùng máy tính, hãy đặt thu phóng của trình duyệt về 100% hoặc mở rộng cửa sổ.';
const VI_TODAY = 'Bài thi đầy đủ cần màn hình rộng từ 768 điểm ảnh: máy tính hoặc máy tính bảng. Máy tính bảng thì xoay ngang. Mini test và luyện từng phần vẫn làm được trên điện thoại.';
const EN_TODAY = 'This test needs a screen at least 768 pixels wide: a computer or a tablet. On a tablet, turn it sideways. Open it there to start. Nothing has started and no AI credits were used.';
const HUB_TODAY = 'Cần màn hình rộng từ 768px (máy tính hoặc máy tính bảng xoay ngang). Mini test và luyện từng phần vẫn làm được trên điện thoại.';

let mouse: boolean;
let listeners: Set<() => void>;
const plug = (on: boolean) => act(() => { mouse = on; listeners.forEach((listener) => listener()); });
const resize = (px: number) => act(() => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: px });
  window.dispatchEvent(new Event('resize'));
});
const viLine = () => document.querySelector('p[lang="vi"]')?.textContent;
const warning = () => screen.getByText(/This test needs a screen/).textContent;

beforeEach(() => {
  mouse = true;
  listeners = new Set();
  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() { return query === '(any-pointer: fine)' && mouse; },
    media: query,
    addEventListener: (_: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
  }));
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      post: vi.fn(async () => ({})),
      getWith: vi.fn(async (path: string) => (path === '/sessions/full-test-credits' ? { metered: false }
        : path.startsWith('/api/mock-exams/my-sittings') ? { sittings: [] }
          : { assigned_exams: [], results: [], results_next_cursor: null, credits: null, degraded: [] })),
    },
  });
  resize(640);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); delete (window as any).api; resize(1024); });

it('a computer with a mouse is told in both languages to set the zoom to 100%', () => {
  render(<FullTestPhoneBlock />);
  expect(warning()).toBe(`${EN_TODAY} ${EN}`);
  expect(viLine()).toBe(`${VI_TODAY} ${VI}`);
});

it.each([
  ['touch only', () => { mouse = false; }],
  ['a browser without matchMedia', () => { vi.stubGlobal('matchMedia', undefined); }],
])('%s: every word is as before', (_name, device) => {
  device();
  render(<FullTestPhoneBlock />);
  expect(warning()).toBe(EN_TODAY);
  expect(viLine()).toBe(VI_TODAY);
});

it('the server never guesses a mouse', () => {
  expect(renderToString(<FullTestPhoneBlock />)).not.toContain('browser zoom');
});

it("a page's own Vietnamese note is left word for word", () => {
  render(<FullTestPhoneBlock viNote="Ghi chú riêng của trang." />);
  expect(viLine()).toBe('Ghi chú riêng của trang.');
  expect(warning()).toContain(EN);
});

it('a mouse plugged in or taken away while the block is up changes the hint', () => {
  mouse = false;
  render(<FullTestPhoneBlock />);
  plug(true);
  expect(viLine()).toContain(VI);
  plug(false);
  expect(viLine()).toBe(VI_TODAY);
});

it('back at 100% (640 to 1280) the block leaves and the test opens', () => {
  render(<ExamEntryGate enabled surface="/reading/exam/session"><p>Bài thi</p></ExamEntryGate>);
  expect(warning()).toContain(EN);
  expect(screen.queryByText('Bài thi')).toBeNull();
  resize(1280);
  expect(screen.queryByText(/This test needs a screen/)).toBeNull();
  expect(screen.getByText('Bài thi')).toBeTruthy();
});

it.each([[true, `${HUB_TODAY} ${VI}`], [false, HUB_TODAY]])('/tests, mouse %s: the screen rule reads right, and leaves at 1280', async (on, text) => {
  mouse = on;
  render(<TestsHubV2 />);
  expect((await screen.findByText(/Cần màn hình rộng từ/)).textContent).toContain(text);
  expect(document.body.textContent?.includes(VI)).toBe(on);
  resize(1280);
  expect(screen.queryByText(/Cần màn hình rộng từ/)).toBeNull();
});
