// ENROLL-0060 FR-043 (G05-T07): the /contact form. Checked when "Gửi" is
// pressed, errors under the field with a focused summary, a disabled button
// while sending, the typed text kept on a server error.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ContactDraftProvider, ContactForm } from '@/components/contact/contact-form';
import { ContactFormFromUrl } from '@/app/(public-v2)/contact/contact-form-from-url';

const transport = vi.hoisted(() => ({ whenGlobalReady: vi.fn<() => Promise<boolean>>(async () => true) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: transport.whenGlobalReady }));

let posts: Array<[string, unknown]>;
let next: (() => Promise<unknown>) | null;

function apiError(status: number, detail: Record<string, unknown>) {
  return Object.assign(new Error(String(detail.message ?? status)), { status, detail });
}

beforeEach(() => {
  posts = [];
  next = null;
  transport.whenGlobalReady.mockReset().mockResolvedValue(true);
  Object.assign(window, { api: {
    postWith: async (path: string, body: unknown) => {
      posts.push([path, body]);
      return next ? next() : { ok: true };
    },
  } });
});
afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
});

function fill(overrides: Partial<Record<'Họ tên' | 'Email' | 'Chủ đề' | 'Nội dung', string>> = {}) {
  const v = { 'Họ tên': 'Minh Anh', Email: 'khach@example.test', 'Chủ đề': 'enrollment', 'Nội dung': 'Em muốn hỏi về khoá IELTS 6.5.', ...overrides };
  for (const [label, value] of Object.entries(v)) {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  }
}
const send = () => fireEvent.click(screen.getByRole('button', { name: 'Gửi' }));

it('nothing is checked while typing; pressing Gửi on an empty form shows errors and focuses the summary', () => {
  render(<ContactForm />);
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'sai' } });
  expect(screen.queryByText('Email chưa đúng.')).toBeNull();
  send();
  expect(posts).toEqual([]);
  expect(screen.getByText('Bạn nhập họ tên.', { selector: 'a' })).toBeTruthy();
  expect(screen.getAllByText('Bạn chọn một chủ đề.').length).toBeGreaterThan(0);
  const summary = document.querySelector('[data-contact="summary"]');
  expect(document.activeElement).toBe(summary);
  expect(screen.getByLabelText('Họ tên').getAttribute('aria-invalid')).toBe('true');
});

it('typing in a field clears only that field\'s error', () => {
  render(<ContactForm />);
  send();
  fireEvent.change(screen.getByLabelText('Họ tên'), { target: { value: 'An' } });
  expect(screen.getByLabelText('Họ tên').getAttribute('aria-invalid')).toBeNull();
  expect(screen.getByLabelText('Email').getAttribute('aria-invalid')).toBe('true');
});

it('a valid send posts the trimmed payload with an empty honeypot, then confirms', async () => {
  render(<ContactForm />);
  fill({ 'Họ tên': '  Minh Anh  ' });
  send();
  await waitFor(() => expect(screen.getByText('Đã gửi.')).toBeTruthy());
  expect(posts).toEqual([['/api/contact', {
    name: 'Minh Anh', email: 'khach@example.test', topic: 'enrollment', body: 'Em muốn hỏi về khoá IELTS 6.5.', website: '',
  }]]);
  expect(screen.queryByRole('button', { name: 'Gửi' })).toBeNull();
});

it('a bot that fills the hidden field has that value carried to the route', async () => {
  render(<ContactForm />);
  fill({});
  fireEvent.change(document.querySelector('input[name="hp_field"]') as HTMLInputElement, { target: { value: 'http://spam.test' } });
  send();
  await waitFor(() => expect(posts.length).toBe(1));
  expect((posts[0][1] as { website: string }).website).toBe('http://spam.test');
});

it('the button is disabled and says Đang gửi… until the answer arrives; a second press sends nothing', async () => {
  let release!: () => void;
  next = () => new Promise((resolve) => { release = () => resolve({ ok: true }); });
  render(<ContactForm />);
  fill();
  send();
  await waitFor(() => expect(posts.length).toBe(1));
  const busy = screen.getByRole('button', { name: /Đang gửi/ });
  expect(busy.hasAttribute('disabled') || busy.getAttribute('aria-disabled') === 'true').toBe(true);
  fireEvent.submit(document.querySelector('form')!);
  expect(posts.length).toBe(1);
  await act(async () => { release(); });
  await waitFor(() => expect(screen.getByText('Đã gửi.')).toBeTruthy());
});

it('a 500 keeps everything typed and says so; a retry can succeed', async () => {
  next = async () => { throw apiError(500, { message: 'x' }); };
  render(<ContactForm />);
  fill();
  send();
  await waitFor(() => expect(screen.getByText(/Nội dung bạn nhập vẫn còn/)).toBeTruthy());
  expect((screen.getByLabelText('Nội dung') as HTMLTextAreaElement).value).toBe('Em muốn hỏi về khoá IELTS 6.5.');
  expect((screen.getByLabelText('Họ tên') as HTMLInputElement).value).toBe('Minh Anh');
  // Focus moves in an effect after the message is drawn, so it can land a tick after the text appears (seen
  // under load: 4 of 80 runs read `body`, and the summary was focused 400 ms later). Wait for it; same assertion.
  await waitFor(() => expect(document.activeElement).toBe(document.querySelector('[data-contact="summary"]')));
  next = null;
  send();
  await waitFor(() => expect(screen.getByText('Đã gửi.')).toBeTruthy());
});

it('a 429 shows the server message and keeps the data; a 422 names the field', async () => {
  next = async () => { throw apiError(429, { error_code: 'contact_rate_limited', message: 'Bạn đã gửi nhiều lần quá. Bạn thử lại sau nhé.' }); };
  render(<ContactForm />);
  fill();
  send();
  await waitFor(() => expect(screen.getByText('Bạn đã gửi nhiều lần quá. Bạn thử lại sau nhé.')).toBeTruthy());
  next = async () => { throw apiError(422, { field: 'email', message: 'Email chưa đúng.' }); };
  send();
  await waitFor(() => expect(screen.getByLabelText('Email').getAttribute('aria-invalid')).toBe('true'));
});

it('a thrown fetch (no status) keeps the data and shows the network message', async () => {
  next = async () => { throw new TypeError('Failed to fetch'); };
  render(<ContactForm />);
  fill();
  send();
  await waitFor(() => expect(screen.getByText(/kiểm tra mạng/)).toBeTruthy());
  expect((screen.getByLabelText('Họ tên') as HTMLInputElement).value).toBe('Minh Anh');
});

it('the honeypot is hidden from people and assistive tech, and there is no file field', () => {
  render(<ContactForm />);
  const trap = document.querySelector('input[name="hp_field"]') as HTMLInputElement;
  expect(trap.tabIndex).toBe(-1);
  expect(trap.closest('[aria-hidden="true"]')).not.toBeNull();
  expect(document.querySelector('input[type="file"]')).toBeNull();
});

it('"Gửi câu hỏi khác" returns an empty form after a send', async () => {
  render(<ContactForm />);
  fill();
  send();
  await waitFor(() => expect(screen.getByText('Đã gửi.')).toBeTruthy());
  fireEvent.click(screen.getByRole('button', { name: 'Gửi câu hỏi khác' }));
  expect((screen.getByLabelText('Họ tên') as HTMLInputElement).value).toBe('');
});

it('URL error prefill sets body, topic=other, focuses Nội dung at end, and preserves existing draft without duplicating', () => {
  window.history.replaceState(null, '', '/contact?ref=abc-123&from=/reading');
  render(<ContactFormFromUrl />);

  const body = screen.getByLabelText('Nội dung') as HTMLTextAreaElement;
  const topic = screen.getByLabelText('Chủ đề') as HTMLSelectElement;
  expect(body.value).toBe('Mã tham chiếu: abc-123\nTrang: /reading\nMô tả lỗi: ');
  expect(topic.value).toBe('other');
  expect(document.activeElement).toBe(body);
  expect(body.selectionStart).toBe(body.value.length);

  cleanup();
  const view = render(
    <ContactDraftProvider accountId="acc-1">
      <ContactForm prefillTopic="invalid-topic" />
    </ContactDraftProvider>,
  );
  fireEvent.change(screen.getByLabelText('Chủ đề'), { target: { value: 'account' } });
  fireEvent.change(screen.getByLabelText('Nội dung'), { target: { value: 'Em bị kẹt ở màn nộp.' } });

  view.rerender(
    <ContactDraftProvider accountId="acc-1">
      <ContactFormFromUrl />
    </ContactDraftProvider>,
  );
  const draftBody = screen.getByLabelText('Nội dung') as HTMLTextAreaElement;
  const draftTopic = screen.getByLabelText('Chủ đề') as HTMLSelectElement;
  expect(draftBody.value).toBe('Mã tham chiếu: abc-123\nTrang: /reading\nEm bị kẹt ở màn nộp.');
  expect(draftTopic.value).toBe('account');

  // Re-mounting with the same URL does not duplicate the ref header.
  view.rerender(
    <ContactDraftProvider accountId="acc-1">
      <ContactFormFromUrl key="remount" />
    </ContactDraftProvider>,
  );
  expect((screen.getByLabelText('Nội dung') as HTMLTextAreaElement).value).toBe(
    'Mã tham chiếu: abc-123\nTrang: /reading\nEm bị kẹt ở màn nộp.',
  );
});

it('keeps sent confirmation intact when ContactForm remounts with the same ?ref= across a shell transition', async () => {
  window.history.replaceState(null, '', '/contact?ref=abc-123&from=/reading');
  const view = render(
    <ContactDraftProvider accountId={null}>
      <ContactFormFromUrl key="public-shell" />
    </ContactDraftProvider>,
  );

  fireEvent.change(screen.getByLabelText('Họ tên'), { target: { value: 'Minh Anh' } });
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'khach@example.test' } });
  send();
  await waitFor(() => expect(screen.getByText('Đã gửi.')).toBeTruthy());

  // Remount under a swapped shell (cold hydration null -> acc-1, same URL ?ref=).
  view.rerender(
    <ContactDraftProvider accountId="acc-1">
      <ContactFormFromUrl key="learner-shell" />
    </ContactDraftProvider>,
  );
  expect(screen.getByText('Đã gửi.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Gửi' })).toBeNull();
});

it('CONTACT-FALLBACK-1: on 503 shows fallbackEmail with mailto (no body) and copy-content button, never on 422', async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });

  // 1) Configured site-info fallbackEmail is displayed on 503.
  next = async () => { throw apiError(503, { message: 'service unavailable' }); };
  render(<ContactForm fallbackEmail="support@averlearning.com" />);
  fill({ 'Nội dung': 'Em cần hỗ trợ mở khoá học IELTS.' });
  send();

  await waitFor(() => expect(document.querySelector('[data-contact="fallback"]')).not.toBeNull());
  expect(document.body.textContent).toContain('support@averlearning.com');
  const mailLink = screen.getByRole('link', { name: 'Mở email' });
  expect(mailLink.getAttribute('href')).toBe('mailto:support@averlearning.com');
  expect(mailLink.getAttribute('href')).not.toContain('?');
  expect(mailLink.getAttribute('href')).not.toContain('body=');

  const copyBtn = screen.getByRole('button', { name: 'Chép nội dung' });
  fireEvent.click(copyBtn);
  await waitFor(() => expect(writeText).toHaveBeenCalledWith('Em cần hỗ trợ mở khoá học IELTS.'));
  expect(screen.getByRole('status').textContent).toBe('Đã chép nội dung.');

  // 2) Empty/omitted fallbackEmail falls back to hello@averlearning.com.
  cleanup();
  next = async () => { throw apiError(503, {}); };
  render(<ContactForm fallbackEmail="" />);
  fill({ 'Nội dung': 'Em hỏi về lịch kiểm tra đầu vào.' });
  send();

  await waitFor(() => expect(document.querySelector('[data-contact="fallback"]')).not.toBeNull());
  const defaultMailLink = screen.getByRole('link', { name: 'Mở email' });
  expect(defaultMailLink.getAttribute('href')).toBe('mailto:hello@averlearning.com');
  expect(document.body.textContent).toContain('hello@averlearning.com');

  // 3) 422 (both field and form-level) must NOT show the fallback email block.
  cleanup();
  next = async () => { throw apiError(422, { field: 'email', message: 'Email chưa đúng.' }); };
  render(<ContactForm fallbackEmail="support@averlearning.com" />);
  fill();
  send();
  await waitFor(() => expect(screen.getAllByText('Email chưa đúng.').length).toBeGreaterThan(0));
  expect(document.querySelector('[data-contact="fallback"]')).toBeNull();
  expect(screen.queryByRole('link', { name: 'Mở email' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Chép nội dung' })).toBeNull();

  next = async () => { throw apiError(422, { field: 'topic', message: 'Chủ đề không hợp lệ.' }); };
  send();
  await waitFor(() => expect(screen.getByText('Chủ đề không hợp lệ.')).toBeTruthy());
  expect(document.querySelector('[data-contact="fallback"]')).toBeNull();
  expect(screen.queryByRole('link', { name: 'Mở email' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Chép nội dung' })).toBeNull();

  // 4) Stale clipboard promise resolving after editing Nội dung must not show "Đã chép nội dung.".
  cleanup();
  let resolveCopy!: () => void;
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn(() => new Promise<void>((resolve) => { resolveCopy = resolve; })) },
  });
  next = async () => { throw apiError(503, {}); };
  render(<ContactForm fallbackEmail="support@averlearning.com" />);
  fill({ 'Nội dung': 'Bản nháp cũ cần chép.' });
  send();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Chép nội dung' })).toBeTruthy());
  fireEvent.click(screen.getByRole('button', { name: 'Chép nội dung' }));
  fireEvent.change(screen.getByLabelText('Nội dung'), { target: { value: 'Bản nháp đã sửa sau khi bấm chép.' } });
  await act(async () => { resolveCopy(); });
  expect(screen.queryByText('Đã chép nội dung.')).toBeNull();
});

it('handles React Flight-style fallbackEmailPromise thenables whose .then() returns undefined (resolve & reject)', async () => {
  next = async () => { throw apiError(503, {}); };
  let triggerResolve!: (value: string) => void;
  const resolveFlightThenable = {
    then(onFulfilled?: (v: string) => unknown) {
      triggerResolve = (v: string) => { onFulfilled?.(v); };
      return undefined;
    },
  } as unknown as Promise<string>;

  render(<ContactForm fallbackEmailPromise={resolveFlightThenable} />);
  await waitFor(() => expect(typeof triggerResolve).toBe('function'));
  await act(async () => { triggerResolve('team@averlearning.com'); });
  fill({ 'Nội dung': 'Flight thenable resolve test.' });
  send();
  await waitFor(() => expect(screen.getByRole('link', { name: 'Mở email' }).getAttribute('href')).toBe('mailto:team@averlearning.com'));

  cleanup();
  let triggerReject!: (reason: unknown) => void;
  const rejectFlightThenable = {
    then(_onFulfilled?: (v: string) => unknown, onRejected?: (err: unknown) => unknown) {
      triggerReject = (err: unknown) => { onRejected?.(err); };
      return undefined;
    },
  } as unknown as Promise<string>;

  render(<ContactForm fallbackEmailPromise={rejectFlightThenable} />);
  await waitFor(() => expect(typeof triggerReject).toBe('function'));
  await act(async () => { triggerReject(new Error('flight stream aborted')); });
  fill({ 'Nội dung': 'Flight thenable reject test.' });
  send();
  await waitFor(() => expect(screen.getByRole('link', { name: 'Mở email' }).getAttribute('href')).toBe('mailto:hello@averlearning.com'));
});

it('encodes percent characters in fallbackEmail mailto href while displaying the raw mailbox', async () => {
  next = async () => { throw apiError(503, {}); };
  render(<ContactForm fallbackEmail="team%ops@averlearning.com" />);
  fill({ 'Nội dung': 'Percent mailbox regression check.' });
  send();
  await waitFor(() => expect(document.querySelector('[data-contact="fallback"]')).not.toBeNull());
  expect(document.querySelector('[data-contact="fallback"]')!.textContent).toContain('team%ops@averlearning.com');
  expect(screen.getByRole('link', { name: 'Mở email' }).getAttribute('href')).toBe('mailto:team%25ops@averlearning.com');
});
