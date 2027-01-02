// The footer year follows the reader's clock; the server HTML has a fixed one.
import { cleanup, render, screen } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';

import { CompactFooter } from '@/components/ui/shell/compact-footer';
import { PublicFooter } from '@/components/ui/shell/public-footer';

afterEach(() => { cleanup(); vi.useRealTimers(); });

it.each([['signed-in', CompactFooter], ['public', PublicFooter]])('%s footer: shows the current year', (_name, Footer) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2031-06-01T00:00:00Z'));
  render(<Footer />);
  expect(screen.getByRole('contentinfo').textContent).toContain('© 2031 Aver Learning');
});

it('the server does not read the clock, and a device set to an old date does not go back', () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2031-06-01T00:00:00Z'));
  expect(renderToString(<CompactFooter />)).toMatch(/2027/);
  vi.setSystemTime(new Date('2019-06-01T00:00:00Z'));
  render(<CompactFooter />);
  expect(screen.getByRole('contentinfo').textContent).toContain('© 2027 Aver Learning');
});
