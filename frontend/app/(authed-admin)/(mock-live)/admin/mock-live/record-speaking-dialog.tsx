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
    // A Part being spoken right now is "đang làm", not also "còn thiếu".
    const absentParts = incomplete.missingParts.filter((p) => !incomplete.inProgressParts.includes(p));
    const absent = absentParts.length ? ` Còn thiếu ${formatParts(absentParts)}.` : '';
    const lead = hasInProgress
      ? `Học viên đang làm ${formatParts(incomplete.inProgressParts)}.`
      : presentParts.length ? `Mới có ${formatParts(presentParts)}.` : 'Chưa có Part nào.';
    const description = `${lead}${absent} Vẫn ghi nhận?`;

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
        <></>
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
