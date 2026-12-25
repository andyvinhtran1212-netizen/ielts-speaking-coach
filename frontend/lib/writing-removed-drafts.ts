// Item 1011: drafts of self-practice prompts that left the bank. They cannot be
// submitted any more, but the learner can still read and copy the text (spec
// 0106, edge cases). Both Writing prompt banks choose and read them here.
import { getBrowserJsonAt } from '@/lib/browser-api';
import { withDeadline } from '@/lib/request-with-timeout.mjs';
import { vnDateCopy } from '@/lib/skill-hub-model.mjs';

import type { Eligibility } from './writing-bank-rows';

export type RemovedDraft = { sessionId: string; label: string };

export const REMOVED_DRAFTS_TITLE = 'Bản nháp của đề đã gỡ';
export const REMOVED_DRAFTS_HINT = 'Đề không còn trong Kho đề nên không nộp được. Bạn vẫn xem và sao chép được bài đang viết.';
export const REMOVED_DRAFT_LOADING = 'Đang tải bản nháp…';
export const REMOVED_DRAFT_ERROR = 'Chưa tải được bản nháp.';
export const COPY_DONE = 'Đã sao chép.';
export const COPY_BLOCKED = 'Không sao chép tự động được. Đoạn chữ đã được chọn, hãy nhấn Ctrl+C.';

/**
 * `prompts` is the whole bank just loaded, never a filtered list. A bank that is
 * off, still loading or failed (`null`) proves nothing about a prompt, so no draft
 * is called removed then. A `submitting` session is on its way to be marked.
 */
export function removedPromptDrafts({ prompts, enabled, eligibility }: {
  prompts: readonly { id: string }[] | null;
  enabled: boolean;
  eligibility: Eligibility | null;
}): RemovedDraft[] {
  if (!prompts || !enabled || !eligibility) return [];
  const listed = new Set(prompts.map((prompt) => String(prompt.id)));
  return eligibility.activeSessions
    .filter((session) => session.status === 'in_progress' && session.wordCount > 0 && !listed.has(session.promptId))
    .map((session) => {
      const edited = vnDateCopy(session.updatedAt);
      return {
        sessionId: session.sessionId,
        label: `${session.wordCount} từ${edited ? ` · sửa lần cuối ${edited}` : ''}`,
      };
    });
}

/** Only the learner's text: the reply also carries the removed prompt, which stays off the page. */
export async function readRemovedDraft(sessionId: string, signal: AbortSignal): Promise<string> {
  const session = await withDeadline(getBrowserJsonAt(
    '/api/writing/self-practice/sessions/{session_id}',
    `/api/writing/self-practice/sessions/${encodeURIComponent(sessionId)}`,
    signal,
  ));
  if (typeof session?.draft_text !== 'string') throw new Error('self-practice session without draft_text');
  return session.draft_text;
}

/** Copies the text, or selects it in its box when the browser refuses. Returns the line to show. */
export async function copyDraftText(text: string, box: HTMLTextAreaElement | null): Promise<string> {
  try {
    await navigator.clipboard.writeText(text);
    return COPY_DONE;
  } catch {
    box?.focus();
    box?.select();
    return COPY_BLOCKED;
  }
}
