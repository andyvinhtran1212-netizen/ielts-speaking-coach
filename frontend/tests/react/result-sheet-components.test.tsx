import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ResultGradingSource } from '@/components/ui/result/result-grading-source';
import { ResultNextSteps } from '@/components/ui/result/result-next-steps';
import { ResultPendingReview } from '@/components/ui/result/result-pending-review';
import { RetryCreditLine } from '@/components/ui/result/retry-credit-line';
import { CreditsEmptyNotice } from '@/components/ui/result/credits-empty-notice';

afterEach(cleanup);

describe('ResultNextSteps', () => {
  const exits = [
    { key: 'review' as const, label: 'Xem lại', href: '#annotations' },
    { key: 'retry' as const, label: 'Làm lại', href: '/writing/dashboard' },
    { key: 'next' as const, label: 'Bài tiếp', href: '/writing/dashboard', detail: 'Essay tuần 3' },
  ];

  it('draws the exits in order as links, the next one as the primary action', () => {
    render(<ResultNextSteps exits={exits} />);
    const section = screen.getByRole('region', { name: 'Làm gì tiếp' });
    const items = within(section).getAllByRole('listitem');
    expect(items.map((li) => li.getAttribute('data-exit'))).toEqual(['review', 'retry', 'next']);
    expect(screen.getByRole('link', { name: 'Xem lại' }).getAttribute('href')).toBe('#annotations');
    expect(screen.getByText('Essay tuần 3')).toBeTruthy();
  });

  it('puts retryExtra under "Làm lại" only', () => {
    render(<ResultNextSteps exits={exits} retryExtra={<p>dòng lượt</p>} />);
    const items = screen.getAllByRole('listitem');
    expect(within(items[1]).getByText('dòng lượt')).toBeTruthy();
    expect(screen.getAllByText('dòng lượt')).toHaveLength(1);
  });

  it('renders nothing when there is no exit, and leaves out an exit it was not given', () => {
    const { container, rerender } = render(<ResultNextSteps exits={[]} />);
    expect(container.firstChild).toBeNull();
    rerender(<ResultNextSteps exits={[exits[2]]} />);
    expect(screen.queryByRole('link', { name: 'Làm lại' })).toBeNull();
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
  });

  it('renders an action button exit when onClick is given without href', () => {
    const onRetry = vi.fn();
    render(
      <ResultNextSteps
        exits={[
          { key: 'retry', label: 'Luyện lại chủ đề này', onClick: onRetry },
          exits[2],
        ]}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Luyện lại chủ đề này' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('link', { name: 'Bài tiếp' }).getAttribute('href')).toBe('/writing/dashboard');
  });
});

describe('ResultGradingSource', () => {
  it('AI instant: the line and the estimate sentence', () => {
    render(<ResultGradingSource bandSource="ai" reviewMode="ai_instant" />);
    expect(screen.getByText('AI chấm, trả ngay')).toBeTruthy();
    expect(screen.getByText('Đây là điểm ước lượng để luyện tập, không phải điểm thi.')).toBeTruthy();
  });

  it('teacher band: no estimate sentence', () => {
    render(<ResultGradingSource bandSource="teacher" reviewMode="teacher_review" />);
    expect(screen.getByText('Giáo viên chấm')).toBeTruthy();
    expect(screen.queryByText(/ước lượng/)).toBeNull();
  });

  it('unknown source renders nothing', () => {
    const { container } = render(<ResultGradingSource bandSource="unknown" reviewMode="ai_instant" />);
    expect(container.firstChild).toBeNull();
  });

  it('shows the entitlement source when given', () => {
    render(<ResultGradingSource bandSource="ai" reviewMode="teacher_review" creditSource="class" />);
    expect(screen.getByText('AI chấm, giáo viên duyệt rồi trả · lớp')).toBeTruthy();
  });
});

describe('ResultPendingReview', () => {
  it('teacher waiting: ordered steps, the current one marked, and the sentence that names the block on Hôm nay', () => {
    render(<ResultPendingReview status="graded" reviewMode="teacher_review" submittedAt="30/10/2026" backHref="/writing/dashboard" />);
    const list = screen.getByRole('list', { name: 'Tiến trình bài viết' });
    const items = within(list).getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual(['Đã nộp', 'AI đã chấm', 'Giáo viên đang duyệt', 'Trả kết quả']);
    expect(items.map((li) => li.getAttribute('aria-current'))).toEqual([null, null, 'step', null]);
    expect(screen.getByText('Kết quả sẽ hiện ở mục "Vừa có kết quả" trên trang Hôm nay.')).toBeTruthy();
    expect(screen.getByText('Đã nộp: 30/10/2026')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Quay lại' }).getAttribute('href')).toBe('/writing/dashboard');
  });

  it('AI grading with ai_instant: three steps and the minutes sentence', () => {
    render(<ResultPendingReview status="grading" reviewMode="ai_instant" />);
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Đã nộp', 'AI đang chấm', 'Trả kết quả']);
    expect(screen.getByText('AI đang chấm bài, thường xong trong vài phút.')).toBeTruthy();
  });

  it('never prints a band, a criterion or feedback', () => {
    const { container } = render(<ResultPendingReview status="graded" reviewMode={null} />);
    expect(container.textContent).not.toMatch(/band|Band|Task Response|Lexical|tiêu chí|nhận xét/);
  });

  it('renders nothing for a delivered essay', () => {
    const { container } = render(<ResultPendingReview status="delivered" reviewMode={null} />);
    expect(container.firstChild).toBeNull();
  });
});

describe('RetryCreditLine', () => {
  it('prints the FR-058 sentence', () => {
    const view = render(<RetryCreditLine units={1} balance={4} skillLabel="Writing" />);
    expect(screen.getByText('Làm lại sẽ dùng 1 lượt chấm AI. Bạn còn 4 lượt chấm Writing.')).toBeTruthy();
    view.rerender(<RetryCreditLine units={1} balance={4} />);
    expect(screen.getByText('Làm lại sẽ dùng 1 lượt chấm AI. Bạn còn 4 lượt.')).toBeTruthy();
  });

  it.each([null, undefined])('renders nothing when the balance is %s', (balance) => {
    const { container } = render(<RetryCreditLine units={1} balance={balance} />);
    expect(container.firstChild).toBeNull();
  });

  it('sits with the shared empty-credits notice under "Làm lại" when the balance is 0', () => {
    render(
      <ResultNextSteps
        exits={[{ key: 'retry', label: 'Làm lại', href: '/writing/dashboard' }]}
        retryExtra={<><RetryCreditLine units={1} balance={0} /><CreditsEmptyNotice source="class" /></>}
      />,
    );
    expect(screen.getByText(/Bạn còn 0 lượt/)).toBeTruthy();
    expect(screen.getByText(/Liên hệ giáo viên để được cấp thêm/)).toBeTruthy();
  });
});
