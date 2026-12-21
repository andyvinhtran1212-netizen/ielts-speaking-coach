'use client';

// D-442 CORE-PLAYER-LEGACY-RETIRED-GUARD-1: an attempt the server pinned to a
// removed legacy player page cannot continue in the Next player, and sending
// it to the old path loops back here (tooling/legacy-url-mapping.mjs). Every
// core player shows this one notice instead and logs the case once.

// Listening test, Dictation and Reading attempts carry a resume expiry; past it
// the attempt can no longer be saved or submitted and stops blocking a new
// start (listening/attempts.py _open_guarded_attempts, dictation.py resume
// lookup, reading_student.py resume_expires_at), so only they promise it.
export const CORE_PLAYER_RETIRED_MESSAGE =
  'Lượt này được mở từ phiên bản cũ nên không làm tiếp được ở đây. Lượt sẽ tự đóng khi hết hạn tiếp tục.';
// Speaking: no evidence that a session closes on its own, so no promise.
export const CORE_PLAYER_RETIRED_SPEAKING_MESSAGE =
  'Lượt này được mở từ phiên bản cũ nên không làm tiếp được ở đây.';
// Writing: the editor lease expires without touching the assignment or its
// draft (writing_student.py _effective_writing_renderer), but the next claim
// still checks the assignment's status and whether the class still accepts it,
// so no promise of a time: only that the work is kept and may reopen.
export const CORE_PLAYER_RETIRED_WRITING_MESSAGE =
  'Bài này đang gắn với trình soạn cũ nên chưa mở được ở đây. Bài và bản nháp không bị xóa. Bạn có thể thử mở lại sau khi phiên trình soạn cũ hết hạn, nếu bài vẫn còn nhận.';

const reported = new Set<string>();

/** One error_logs row per attempt per tab session: surface + attempt id only, no learner data or answers. */
export function reportRetiredCorePlayerAttempt(surface: string, attemptId: string | null | undefined): void {
  const key = `${surface}:${attemptId || 'unknown'}`;
  if (reported.has(key)) return;
  reported.add(key);
  try {
    const storageKey = `core-player-retired-logged:${key}`;
    if (window.sessionStorage.getItem(storageKey)) return;
    window.sessionStorage.setItem(storageKey, '1');
  } catch {
    // Without storage the in-page guard still limits it to once per load.
  }
  try {
    (window as unknown as { aver?: { reportError?: (message: string, extra?: Record<string, unknown>, options?: { dedupeKey?: string }) => void } })
      .aver?.reportError?.('core player attempt pinned to a retired legacy route', {
        type: 'core_player_legacy_retired', surface, attempt_id: attemptId || null,
      }, { dedupeKey: `core_player_legacy_retired:${key}` });
  } catch {
    // Logging must never change what the learner sees.
  }
}

export function CorePlayerRetiredNotice({ backHref, className }: { backHref: string; className?: string }) {
  return <main className={className ? `core-player-retired ${className}` : 'core-player-retired'}>
    <section role="alert" className="core-player-retired__panel">
      <p>{CORE_PLAYER_RETIRED_MESSAGE}</p>
      <a className="av-button av-button-primary" href={backHref}>Về danh sách bài</a>
    </section>
  </main>;
}
