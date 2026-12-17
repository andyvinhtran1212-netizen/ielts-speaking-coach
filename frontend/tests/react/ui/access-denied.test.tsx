// PUBLICSITE-0059 FR-014 (G05-T15): the three "no access" cases.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { AccessDenied, loginHref } from '@/components/ui/access-denied';

afterEach(cleanup);

describe('AccessDenied', () => {
  it('4a signed out: main button is "Đăng nhập" and comes back to next', () => {
    render(<AccessDenied reason="signed_out" next="/course/learn/c1/l2" />);
    expect(screen.getByText('Bạn cần đăng nhập để xem trang này')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Đăng nhập' }).getAttribute('href')).toBe('/login?next=%2Fcourse%2Flearn%2Fc1%2Fl2');
  });

  it('4b no entitlement: online way out and the class activation link', () => {
    render(<AccessDenied reason="no_entitlement" activationHref="/activate" />);
    expect(screen.getByText('Khoá của bạn chưa có nội dung này')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Nhập mã kích hoạt của lớp' }).getAttribute('href')).toBe('/activate');
    // With the commerce build flag off there is no catalogue link, so no link to a 404.
    expect(screen.queryByRole('link', { name: 'Xem các khoá online' })).toBeNull();
  });

  it('4b no entitlement with activationHref={null}: hides activation button, asks teacher, and keeps Về Hôm nay fallback', () => {
    render(<AccessDenied reason="no_entitlement" activationHref={null} />);
    expect(screen.queryByRole('link', { name: 'Nhập mã kích hoạt của lớp' })).toBeNull();
    expect(screen.getByText(/nhắn giáo viên để được mở bài/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Về Hôm nay' }).getAttribute('href')).toBe('/home');
  });

  it('4c expired online course: "Đăng ký lại" is not drawn without a catalogue, "Về Hôm nay" is', () => {
    render(<AccessDenied reason="expired" courseKind="online" courseTitle="Khoá Writing" expiredOn="15/01/2027" />);
    expect(screen.getByText('Khoá Writing đã hết hạn')).toBeTruthy();
    expect(screen.getByText(/đã kết thúc vào 15\/01\/2027\. Khoá online: đăng ký lại/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Về Hôm nay' }).getAttribute('href')).toBe('/home');
  });

  it('4c expired class course: asks the teacher, no re-registration button', () => {
    render(<AccessDenied reason="expired" courseKind="class" />);
    expect(screen.getByText('Khoá này đã hết hạn')).toBeTruthy();
    expect(screen.getByText(/hỏi giáo viên để được cấp lại quyền/)).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Đăng ký lại' })).toBeNull();
  });

  it('never prints an HTTP code or a placeholder', () => {
    for (const reason of ['signed_out', 'no_entitlement', 'expired'] as const) {
      const { container, unmount } = render(<AccessDenied reason={reason} />);
      expect(container.textContent).not.toMatch(/\b40[13]\b|XXX|undefined|null/);
      unmount();
    }
  });
});

describe('loginHref', () => {
  it('keeps same-site paths only', () => {
    expect(loginHref('/a?b=1')).toBe('/login?next=%2Fa%3Fb%3D1');
    for (const bad of [null, undefined, '', 'https://evil.test', '//evil.test', '/\\evil']) expect(loginHref(bad)).toBe('/login');
  });
});
