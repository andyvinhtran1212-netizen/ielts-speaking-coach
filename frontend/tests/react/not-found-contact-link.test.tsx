// NOT-FOUND-CONTACT-LINK-1 (D-353, backlog 334): the 404 card, shared by the
// root and the Grammar not-found, offers "Liên hệ": /contact for guests and
// /help once a signed-in session is recognised.
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { metadata as notFoundMetadata } from '@/app/not-found';
import NotFoundCard from '@/app/not-found-card';

const STORE_KEY = 'sb-test-project-auth-token';
const jwt = (claims: object) => `h.${btoa(JSON.stringify(claims)).replace(/=+$/, '')}.s`;
const href = (name: string) => screen.getByRole('link', { name }).getAttribute('href');

function signIn() {
  localStorage.setItem(STORE_KEY, JSON.stringify({
    access_token: jwt({ session_id: 'sid-334' }),
    expires_at: Math.floor(Date.now() / 1000) + 3600,
  }));
}

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); delete (window as any).getSupabase; });
afterEach(() => { cleanup(); localStorage.clear(); sessionStorage.clear(); });

describe('NOT-FOUND-CONTACT-LINK-1', () => {
  it('root not-found exports Vietnamese title metadata without overriding robots (#149)', () => {
    expect(notFoundMetadata.title).toBe('Không tìm thấy trang · Aver Learning');
    expect('robots' in notFoundMetadata).toBe(false);
  });

  it('guests get "Liên hệ" → /contact and the two existing links are unchanged', async () => {
    render(<NotFoundCard />);
    await act(async () => {});
    expect(href('Liên hệ')).toBe('/contact');
    expect(href('Về trang chủ')).toBe('/');
    expect(href('Mở Grammar Wiki')).toBe('/grammar');
    expect(screen.getAllByRole('link').map((link) => link.textContent)).toEqual(['Về trang chủ', 'Mở Grammar Wiki', 'Liên hệ']);
  });

  it('a signed-in learner starts on /contact, then gets /help once the session is recognised', async () => {
    signIn();
    render(<NotFoundCard />);
    expect(href('Liên hệ')).toBe('/contact');
    await waitFor(() => expect(href('Liên hệ')).toBe('/help'));
    expect(href('Về trang chủ')).toBe('/home');
    expect(href('Mở Grammar Wiki')).toBe('/grammar');
  });

  it('the embedded Grammar card has the link too, inside no extra <main>', async () => {
    signIn();
    const { container } = render(<NotFoundCard embedded />);
    expect(container.querySelector('main')).toBeNull();
    await waitFor(() => expect(href('Liên hệ')).toBe('/help'));
  });
});
