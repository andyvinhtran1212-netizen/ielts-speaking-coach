// Item 445 (PROGRAM-80-AUTOGRADE-COPY-1): every question of the 80-day package
// is self-review, so neither version of the programme page may promise
// automatic marking.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const COLLECTION = vi.hoisted(() => ({
  collection_id: '80-days', title: '80 days', package_id: 'release', manifest_sha256: 'hash', partial_data: false,
  groups: [{
    id: 'short_practice', title: 'Luyện ngắn', days: [{
      day: 1, lesson_id: 'day1', title: 'Nghe từ', group: 'short_practice',
      availability: { questions: 'available', audio: 'available', transcript: 'available', printed_key: 'missing', explanations: 'reviewed' },
      source_position_count: 25, practice_item_count: 25, source_only_count: 0, form_count: 1, completed_form_count: 0, in_progress_form_count: 0,
    }],
  }],
}));

vi.mock('client-only', () => ({}));
vi.mock('next/navigation', () => ({
  usePathname: () => '/listening/ielts/80-days',
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@/lib/use-listening-source', () => ({
  useListeningSource: () => ({ state: { status: 'ready', data: COLLECTION }, retry: vi.fn() }),
}));

import { ListeningSourceCollection } from '@/app/(authed-listening)/listening/ielts/80-days/source-collection';
import { SkillProgram80Days } from '@/components/learner/skill-program/skill-program-80-days';

afterEach(cleanup);

describe('80-day programme says answers are self-checked', () => {
  it('current page: hero note and "when is a day done"', () => {
    const { container } = render(<SkillProgram80Days />);
    expect(screen.getByText('Nộp xong bạn xem ngay đáp án tham khảo và lời giải để tự đối chiếu. Trang không tự chấm đúng/sai, không tính lượt chấm AI, không quy ra band.')).toBeTruthy();
    expect(screen.getByText('Khi bạn nộp đủ các phần có câu hỏi của ngày đó. Bạn tự đối chiếu với đáp án, nên không cần đúng hết để được tính là xong.')).toBeTruthy();
    expect(container.textContent).not.toMatch(/chấm tự động/i);
  });

  it('older page: source notice', () => {
    const { container } = render(<ListeningSourceCollection />);
    expect(screen.getByText('Bài luyện tự đối chiếu, trang không tự chấm đúng/sai, không quy đổi band IELTS.')).toBeTruthy();
    expect(container.textContent).not.toMatch(/chấm đúng\/sai tự động/i);
  });
});
