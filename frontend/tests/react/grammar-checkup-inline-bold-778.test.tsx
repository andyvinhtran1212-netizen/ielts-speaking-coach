import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'u-778', email: null } }),
}));

const nav = vi.hoisted(() => ({ search: 'session=session-778' }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/course/grammar-checkup',
  useSearchParams: () => new URLSearchParams(nav.search),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

import { GrammarCheckup } from '@/app/(authed)/course/grammar-checkup/grammar-checkup';
import { GrammarCheckupV2 } from '@/app/(authed)/course/grammar-checkup/grammar-checkup-v2';

const PROMPT = 'Choose the **best** and **clear** option with ** unpaired and <b>raw</b>.';

function mockQuestionApi() {
  Object.defineProperty(window, 'api', {
    configurable: true,
    writable: true,
    value: {
      get: vi.fn(async (url: string) => {
        if (url.endsWith('/availability')) return { assigned_only: false };
        return {
          id: 'session-778',
          status: 'in_progress',
          test_length: 'QUICK',
          mode: 'ENTRY',
          module: 'GENERAL',
        };
      }),
      post: vi.fn(async (url: string) => {
        if (url.endsWith('/next')) {
          return {
            complete: false,
            item: {
              item_id: 'item-778-1',
              ordinal: 1,
              total: 28,
              phase: 'BASELINE',
              prompt: PROMPT,
              options: ['Option A', 'Option B'],
            },
          };
        }
        return { complete: true };
      }),
    },
  });
}

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'api');
});

beforeEach(() => {
  nav.search = 'session=session-778';
  mockQuestionApi();
});

it('renders paired **bold** marks in GrammarCheckup without paired asterisks or raw HTML', async () => {
  const { container } = render(<GrammarCheckup />);
  const heading = await screen.findByRole('heading', { level: 2 });

  const strongs = Array.from(heading.querySelectorAll('strong')).map((el) => el.textContent);
  expect(strongs).toEqual(['best', 'clear']);
  expect(heading.textContent).toBe('Choose the best and clear option with ** unpaired and <b>raw</b>.');
  expect(heading.textContent).not.toContain('**best**');
  expect(heading.textContent).not.toContain('**clear**');
  expect(heading.querySelector('b')).toBeNull();
  expect(container.querySelector('b')).not.toBeNull(); // option badge <b>A</b>, not from prompt
});

it('renders paired **bold** marks in GrammarCheckupV2 ChoiceGroup legend without raw HTML', async () => {
  const { container } = render(<GrammarCheckupV2 />);
  await screen.findByText('Option A', { exact: false });
  const legend = container.querySelector('fieldset legend');
  expect(legend).not.toBeNull();

  const strongs = Array.from(legend!.querySelectorAll('strong')).map((el) => el.textContent);
  expect(strongs).toEqual(['best', 'clear']);
  expect(legend!.textContent).toBe('Choose the best and clear option with ** unpaired and <b>raw</b>.');
  expect(legend!.textContent).not.toContain('**best**');
  expect(legend!.textContent).not.toContain('**clear**');
  expect(legend!.querySelector('b')).toBeNull();
});
