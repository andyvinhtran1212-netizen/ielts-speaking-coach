// EXAMWRITE-0068 FR-001 (WRITING-TIMED-START-GUARD-1): the question before a timed
// assignment starts. POST /start stamps `started_at` on the server and the clock never
// stops after that, so the learner says yes first. One question for the exam room and
// for the old editor; this module decides and draws, writing-behavior.tsx opens.
import { createRoot } from 'react-dom/client';

export type TimedStartQuestion = { promptTitle: string; minutes: number };

type AssignmentDetail = {
  assignment?: {
    status?: string | null;
    started_at?: string | null;
    class_archived?: boolean;
    archive_finish_allowed?: boolean;
    writing_prompts?: { title?: string | null } | null;
  } | null;
  timer?: { is_timed?: boolean; time_limit_minutes?: number | null; started_at?: string | null } | null;
};

/** The question for this assignment, or null when there is nothing to ask: not timed, already started, or not open for work. */
export function timedStartQuestion(detail: AssignmentDetail): TimedStartQuestion | null {
  const { assignment, timer } = detail;
  if (!assignment || !timer?.is_timed || !timer.time_limit_minutes) return null;
  if (timer.started_at || assignment.started_at) return null;
  // Submitted in another tab: the usual opening path tells the learner so.
  if (assignment.status && !['pending', 'in_progress'].includes(assignment.status)) return null;
  if (assignment.class_archived === true && assignment.archive_finish_allowed !== true) return null;
  return { promptTitle: assignment.writing_prompts?.title || '', minutes: timer.time_limit_minutes };
}

/**
 * Loads the question's own code (the dialog and the "Bản in" root a legacy page lacks) before
 * anything is drawn: a chunk that cannot load is an error to report, not an empty page.
 */
export async function loadTimedStartQuestion() {
  const [{ Dialog }, { Button }, { LegacyRoomRoot }] = await Promise.all([
    import('@/components/ui/dialog'), import('@/components/ui/button'), import('@/components/exam-room/legacy-room-root'),
  ]);

  /** Shows the question. `close` takes it away; a press that lands after that does nothing. */
  return function showTimedStartQuestion({ promptTitle, minutes }: TimedStartQuestion, answer: { onStart: () => void; onLater: () => void }): { close: () => void } {
    const host = document.createElement('div');
    host.dataset.writingTimedStart = '';
    document.body.appendChild(host);
    const root = createRoot(host);
    let open = true;
    const close = () => {
      if (!open) return;
      open = false;
      root.unmount();
      host.remove();
    };
    const once = (then: () => void) => () => {
      if (!open) return;
      close();
      then();
    };
    const onLater = once(answer.onLater);
    root.render(
      <LegacyRoomRoot>
        <Dialog
          open
          onClose={onLater}
          title="Bắt đầu bài có giờ?"
          actions={(
            <>
              <Button variant="primary" data-timed-start-confirm="" onClick={once(answer.onStart)}>Bắt đầu làm bài</Button>
              <Button variant="secondary" data-timed-start-later="" onClick={onLater}>Để sau</Button>
            </>
          )}
        >
          {promptTitle ? <p><strong>{promptTitle}</strong></p> : null}
          <p>Bạn có {minutes} phút để viết. Đồng hồ chạy ngay khi bạn bắt đầu và không dừng khi bạn đóng bài. Hết giờ, bài tự nộp nếu bạn vẫn đang mở trang. Nếu đã đóng, bạn hãy mở lại bài để nộp.</p>
        </Dialog>
      </LegacyRoomRoot>,
    );
    return { close };
  };
}
