'use client';

import { Dialog } from '@/components/admin-directory-ui';

export type IncompleteSpeakingInfo = {
  missingParts: number[];
  inProgressParts: number[];
  message: string;
};

function formatParts(parts: number[]): string {
  return parts.map((p) => `Part ${p}`).join(', ');
}

export function RecordSpeakingDialog({
  studentName,
  busy,
  incomplete,
  onCancel,
  onConfirm,
}: {
  studentName: string;
  busy: boolean;
  incomplete: IncompleteSpeakingInfo | null;
  onCancel: () => void;
  onConfirm: (allowPartial: boolean) => Promise<void>;
}) {
  if (incomplete) {
    const presentParts = [1, 2, 3].filter((p) => !incomplete.missingParts.includes(p));
    const hasInProgress = incomplete.inProgressParts.length > 0;
    const description = hasInProgress
      ? `Học viên đang làm ${formatParts(incomplete.inProgressParts)}.${incomplete.missingParts.length ? ` Còn thiếu ${formatParts(incomplete.missingParts)}.` : ''}`
      : `Mới có ${presentParts.length ? formatParts(presentParts) : 'chưa có Part nào'}. Còn thiếu ${formatParts(incomplete.missingParts)}. Vẫn ghi nhận?`;

    return (
      <Dialog
        open
        title={hasInProgress ? `Học viên ${studentName} đang thi Speaking` : `Bài Speaking của ${studentName} chưa đủ Part`}
        description={description}
        busy={busy}
        onClose={onCancel}
        panelClassName="mlv-void-dialog"
        actions={<>
          <button type="button" className="adm-btn-secondary" onClick={onCancel} disabled={busy}>
            Để học viên làm tiếp
          </button>
          <button type="button" className="adm-btn-danger" onClick={() => void onConfirm(true)} disabled={busy}>
            {busy ? 'Đang đối chiếu…' : 'Vẫn ghi nhận'}
          </button>
        </>}
      >
        <p className="mlv-field-note">
          {incomplete.message}
        </p>
      </Dialog>
    );
  }

  return (
    <Dialog
      open
      title={`Ghi nhận bài Speaking của ${studentName}?`}
      description="Chỉ dùng khi học viên đã nói xong mà bài chưa về. Sau đó học viên không làm tiếp phần Speaking của lượt này được."
      busy={busy}
      onClose={onCancel}
      panelClassName="mlv-void-dialog"
      actions={<>
        <button type="button" className="adm-btn-secondary" onClick={onCancel} disabled={busy}>
          Hủy
        </button>
        <button type="button" className="adm-btn-primary" onClick={() => void onConfirm(false)} disabled={busy}>
          {busy ? 'Đang đối chiếu…' : 'Ghi nhận bài Speaking'}
        </button>
      </>}
    >
      <></>
    </Dialog>
  );
}
