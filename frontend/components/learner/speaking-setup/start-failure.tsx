import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';

import type { StartFailure, StartSlot } from './use-speaking-start';

export function StartFailureNotice({ failure, onDiscard }: {
  failure: StartFailure | null;
  onDiscard: (slot: StartSlot) => void;
}) {
  if (!failure) return null;
  if (failure.kind === 'discarded') {
    return (
      <Notice kind="info" title="Đã bỏ mã gửi lại, không xoá bài đã lưu." live="status">
        Bấm bắt đầu khi bạn muốn tạo lượt mới.
      </Notice>
    );
  }
  if (failure.kind === 'limit') {
    return (
      <Notice kind="warning" title={failure.notice.message} live="alert">
        {failure.notice.links.map((link, i) => (
          <span key={link.href}>{i ? ' · ' : ''}<a href={link.href}>{link.label}</a></span>
        ))}
      </Notice>
    );
  }
  const slot = failure.discardSlot;
  return (
    <Notice
      kind="error"
      title="Chưa bắt đầu được."
      live="alert"
      action={slot
        ? <Button variant="secondary" size="sm" onClick={() => onDiscard(slot)}>Bỏ mã gửi lại để bắt đầu lượt mới</Button>
        : undefined}
    >
      {failure.message}
    </Notice>
  );
}
