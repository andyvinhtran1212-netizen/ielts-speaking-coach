// LEARNERCORE-0063 FR-062: /help search, empty state, toggles and live links.
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { HelpPage } from '@/app/(authed-v2-help)/help/help-page';
import { HELP_GROUPS } from '@/lib/help-faq.mjs';

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
});

describe('/help', () => {
  it('six group headings, every question a closed toggle', () => {
    render(<HelpPage />);
    expect(screen.getAllByRole('heading', { level: 2 })).toHaveLength(6);
    const toggle = screen.getByRole('button', { name: /Một lượt chấm AI là gì\?/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText(/1 lượt = 1 bài Writing/)).toBeTruthy();
  });

  it('accent-free search: "hoc phi" finds the answer with "học phí" and opens it', () => {
    render(<HelpPage />);
    fireEvent.change(screen.getByLabelText('Tìm trong Trợ giúp'), { target: { value: 'hoc phi' } });
    expect(screen.getByRole('status').textContent).toMatch(/^Tìm thấy \d+ câu trả lời\.$/);
    const toggle = screen.getByRole('button', { name: /Khoá online và khoá của lớp khác nhau/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
  });

  it('no match: the empty state, then "Xoá ô tìm" brings every group back', () => {
    render(<HelpPage />);
    fireEvent.change(screen.getByLabelText('Tìm trong Trợ giúp'), { target: { value: 'hoá đơn công ty' } });
    expect(screen.getByRole('heading', { name: 'Chưa có câu trả lời cho “hoá đơn công ty”' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('Không có câu trả lời nào khớp.');
    fireEvent.click(screen.getByRole('button', { name: 'Xoá ô tìm, xem mọi nhóm' }));
    expect(screen.getAllByRole('heading', { level: 2 })).toHaveLength(6);
  });

  it('links only to live routes: the login email answer links to /contact, planned /courses does not show', () => {
    render(<HelpPage />);
    fireEvent.change(screen.getByLabelText('Tìm trong Trợ giúp'), { target: { value: 'email' } });
    const email = screen.getByRole('button', { name: /email đăng nhập/ }).closest('li')!;
    expect(within(email).getByRole('link', { name: 'Liên hệ' }).getAttribute('href')).toBe('/contact');
    expect(screen.queryByRole('link', { name: 'Mở Hồ sơ' })).toBeNull();
    fireEvent.change(screen.getByLabelText('Tìm trong Trợ giúp'), { target: { value: 'sao chép' } });
    const item = screen.getByRole('button', { name: /Đăng ký khoá online thế nào\?/ }).closest('li')!;
    expect(within(item).queryByRole('link')).toBeNull();
  });

  it('refund answer links to the live /terms#hoan-tien section (item 289 answer 1)', () => {
    render(<HelpPage />);
    fireEvent.change(screen.getByLabelText('Tìm trong Trợ giúp'), { target: { value: 'hoan tien' } });
    const item = screen.getByRole('button', { name: /Hoàn tiền thế nào\?/ }).closest('li')!;
    expect(within(item).getByRole('link', { name: 'Đọc mục Hoàn tiền' }).getAttribute('href')).toBe('/terms#hoan-tien');
  });

  it('empty search offers "Gửi câu hỏi này" which pre-fills ContactForm, plus direct /contact link without placeholders', () => {
    render(<HelpPage />);
    expect(screen.getByRole('link', { name: 'Liên hệ' }).getAttribute('href')).toBe('/contact');
    expect(document.body.textContent).not.toContain('XXX');
    fireEvent.change(screen.getByLabelText('Tìm trong Trợ giúp'), { target: { value: 'mất bài nói' } });
    fireEvent.click(screen.getByRole('button', { name: 'Gửi câu hỏi này' }));
    expect((screen.getByLabelText('Nội dung') as HTMLTextAreaElement).value).toBe('mất bài nói');
  });

  it('prefills ContactForm from ?ref=...&from=... on mount without breaking "Gửi câu hỏi này"', () => {
    window.history.replaceState(null, '', '/help?ref=err-99&from=/reading');
    render(<HelpPage />);
    const body = screen.getByLabelText('Nội dung') as HTMLTextAreaElement;
    const topic = screen.getByLabelText('Chủ đề') as HTMLSelectElement;
    expect(body.value).toBe('Mã tham chiếu: err-99\nTrang: /reading\nMô tả lỗi: ');
    expect(topic.value).toBe('other');
    expect(document.activeElement).toBe(body);

    fireEvent.change(screen.getByLabelText('Tìm trong Trợ giúp'), { target: { value: 'câu hỏi khác' } });
    fireEvent.click(screen.getByRole('button', { name: 'Gửi câu hỏi này' }));
    expect(body.value).toBe('câu hỏi khác');
  });

  it('shows the three buyer rules; extension links to /contact, course change to the Terms refund article (HELP-BUYER-RULES-COPY-1)', () => {
    render(<HelpPage />);
    const pause = screen.getByRole('button', { name: /Bận việc, có tạm dừng khoá được không\?/ });
    expect(screen.getByRole('button', { name: /Muốn đổi sang khoá khác thì làm thế nào\?/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Cho người khác dùng khoá của tôi được không\?/ })).toBeTruthy();
    fireEvent.click(pause);
    expect(pause.getAttribute('aria-expanded')).toBe('true');
    const item = pause.closest('li')!;
    expect(within(item).getByText(/mỗi khoá được gia hạn một lần, tối đa 14 ngày\./)).toBeTruthy();
    expect(within(item).getByRole('link', { name: 'Liên hệ' }).getAttribute('href')).toBe('/contact');
    const change = screen.getByRole('button', { name: /Muốn đổi sang khoá khác thì làm thế nào\?/ });
    fireEvent.click(change);
    expect(within(change.closest('li')!).getByRole('link', { name: 'Điều khoản hoàn tiền' }).getAttribute('href'))
      .toBe('/terms#hoan-tien');
  });

  it('typed words open the answer, and hidden search words never show (HELP-SEARCH-PLAIN-WORDS-1)', () => {
    render(<HelpPage />);
    const search = screen.getByLabelText('Tìm trong Trợ giúp');
    const everyKey = HELP_GROUPS.flatMap((g) => g.items.flatMap((it) => (it.keys ? [it.keys] : [])));
    expect(everyKey.length).toBeGreaterThan(0);
    const expectNoKeys = () => {
      for (const keys of everyKey) expect(document.body.innerHTML).not.toContain(keys);
    };
    for (const toggle of screen.getAllByRole('button', { expanded: false })) fireEvent.click(toggle);
    expectNoKeys();

    for (const [query, question] of [
      ['micro không nghe', 'Trình duyệt không nhận micro'],
      ['chấm lại bài', 'Gửi yêu cầu chấm lại thế nào?'],
      ['quên mật khẩu', 'Quên mật khẩu thì làm thế nào?'],
    ]) {
      fireEvent.change(search, { target: { value: query } });
      expect(screen.getByRole('button', { name: question }).getAttribute('aria-expanded')).toBe('true');
      expectNoKeys();
    }
    fireEvent.change(search, { target: { value: 'zzqx' } });
    expect(screen.getByRole('heading', { name: 'Chưa có câu trả lời cho “zzqx”' })).toBeTruthy();
  });
});
