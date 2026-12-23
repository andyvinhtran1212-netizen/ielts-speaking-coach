'use client';

import { useState } from 'react';

import { AdminV2Dialog, Button, TextArea } from '@/components/admin/v2';
import styles from './admin-mock-live.module.css';

export function VoidSittingDialog({ studentName, busy, onCancel, onConfirm }: {
  studentName: string;
  busy: boolean;
  onCancel: () => void;
  onConfirm: (reason: string) => Promise<void>;
}) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');

  const submit = async () => {
    const value = reason.trim();
    if (!value) {
      setError('Cần nêu lý do để lưu nhật ký kiểm tra cho lượt thi bị hủy.');
      // The field carries the error text: focusing it reads the error out.
      document.getElementById('mlv-void-reason')?.focus();
      return;
    }
    setError('');
    await onConfirm(value);
  };

  return (
    <AdminV2Dialog
      open
      size="md"
      title={`Hủy lượt thi của ${studentName}?`}
      busy={busy}
      onClose={onCancel}
      className="mlv-void-dialog"
      actions={<>
        <Button variant="danger" onClick={() => void submit()} disabled={busy}>{busy ? 'Đang đối chiếu…' : 'Hủy lượt thi'}</Button>
        <Button variant="secondary" onClick={onCancel} disabled={busy}>Quay lại</Button>
      </>}
    >
      <div className={styles.voidBody}>
        <p>Lượt thi vẫn được giữ trong dữ liệu với trạng thái đã hủy và không thể công bố kết quả.</p>
        <TextArea
          id="mlv-void-reason"
          label="Lý do hủy *"
          value={reason}
          onChange={(value) => setReason(value)}
          error={error || undefined}
          disabled={busy}
          placeholder="Ví dụ: học viên mở nhầm đề và chưa bắt đầu làm bài"
        />
      </div>
    </AdminV2Dialog>
  );
}
