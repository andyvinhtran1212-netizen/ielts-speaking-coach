// WR-BANK-V2-1 (item 550): the Writing prompt bank as rows of the shared
// practice list. Pure. Status covers self practice only: a prompt answered as
// class work still says "Chưa làm", under a column named "Tự luyện gần nhất".
import type { PracticeListRow } from '@/components/learner/practice-list/practice-list';
import type { PracticeRowBase } from '@/lib/practice-list-model.mjs';
import { vnDateCopy } from '@/lib/skill-hub-model.mjs';
import { PROMPT_BANK_TOPICS, promptBankDifficultyLabel } from '@/lib/writing-prompt-bank-model.mjs';
import type { normalizeSelfPracticeEligibility } from '@/lib/writing-self-practice-model.mjs';

export type ActiveSession = { promptId: string; wordCount: number; updatedAt: string | null };
export type Eligibility = Omit<NonNullable<ReturnType<typeof normalizeSelfPracticeEligibility>>, 'activeSessions'>
  & { activeSessions: ActiveSession[] };

export type BankPrompt = {
  id: string;
  title: string;
  prompt_text: string;
  task_type?: string | null;
  difficulty?: string | null;
  tags?: string[] | null;
  has_prompt_image?: boolean;
  prompt_image_url?: string | null;
};

export type BankEssay = {
  status?: string;
  created_at?: string | null;
  is_flagged?: boolean;
  overall_band_score?: number | null;
  result_sealed?: boolean;
  self_practice_prompt_id?: string | null;
};

export type BankRow = PracticeListRow & PracticeRowBase;

export const BANK_PATH = '/writing/dashboard';
export const TASK_LABELS: Record<string, string> = {
  task1_academic: 'Task 1 Academic',
  task1_general: 'Task 1 General',
  task2: 'Task 2',
};

export function writeHref(promptId: string): string {
  return `${BANK_PATH}?self_practice_prompt_id=${encodeURIComponent(promptId)}`;
}

/** The essays of `GET /my-essays`, or null when the server cannot say which prompts they answer. */
export function knownEssays(raw: unknown): BankEssay[] | null {
  const body = raw && typeof raw === 'object' ? raw as Record<string, unknown> : null;
  return body?.self_practice_prompts_known === true && Array.isArray(body.essays)
    ? body.essays as BankEssay[] : null;
}

function latestByPrompt(essays: readonly BankEssay[]): Map<string, { essay: BankEssay; count: number }> {
  const out = new Map<string, { essay: BankEssay; count: number }>();
  for (const essay of essays) {
    const id = essay?.self_practice_prompt_id;
    if (!id) continue;
    const seen = out.get(id);
    if (!seen) out.set(id, { essay, count: 1 });
    else {
      seen.count += 1;
      if (String(essay.created_at ?? '') > String(seen.essay.created_at ?? '')) seen.essay = essay;
    }
  }
  return out;
}

/** Never a band for a flagged, unfinished or withheld essay; a returned one without a band is still marked. */
function resultText(essay: BankEssay): string {
  const band = essay.overall_band_score;
  if (essay.is_flagged || essay.status !== 'delivered' || essay.result_sealed) return 'Chưa có điểm';
  return typeof band === 'number' ? `Band ${band.toFixed(1)}` : 'Đã chấm';
}

export function bankRows({ prompts, eligibility, essays, readHref }: {
  prompts: readonly BankPrompt[];
  eligibility: Eligibility | null;
  /** null: unknown, so no row claims a status. */
  essays: readonly BankEssay[] | null;
  readHref: (promptId: string) => string;
}): { rows: BankRow[]; statusKnown: boolean } {
  const canPractise = Boolean(eligibility?.enabled && eligibility.eligible);
  const statusKnown = canPractise && essays !== null;
  const open = new Map<string, ActiveSession>((canPractise ? eligibility!.activeSessions : []).map((s) => [s.promptId, s]));
  const done = latestByPrompt(essays ?? []);
  const rows = prompts.map((prompt): BankRow => {
    const session = open.get(prompt.id);
    const written = done.get(prompt.id);
    const status = !statusKnown ? null : session ? 'doing' : written ? 'done' : 'todo';
    const task2 = prompt.task_type === 'task2';
    const topics = (Array.isArray(prompt.tags) ? prompt.tags : [])
      .map((tag) => String(tag).trim().toLowerCase())
      .filter((tag) => Object.hasOwn(PROMPT_BANK_TOPICS, tag)).map((tag) => PROMPT_BANK_TOPICS[tag]);
    let last: BankRow['last'] = null;
    if (status === 'doing') {
      last = { title: 'Đang dở', detail: [`${session!.wordCount} từ`, vnDateCopy(session!.updatedAt)].filter(Boolean).join(' · ') };
    } else if (status === 'done') {
      const { essay, count } = written!;
      last = {
        title: resultText(essay),
        detail: [vnDateCopy(essay.created_at), count > 1 ? `${count} lần viết` : null].filter(Boolean).join(' · ') || null,
      };
    } else if (status === 'todo') last = { title: 'Chưa làm' };
    return {
      key: prompt.id,
      title: prompt.title.trim() || 'Đề bài',
      titleHref: readHref(prompt.id),
      sub: [...new Set(topics), promptBankDifficultyLabel(prompt.difficulty)].filter(Boolean).join(' · ') || null,
      facts: {
        task: TASK_LABELS[prompt.task_type ?? ''] ?? null,
        words: task2 ? 'ít nhất 250 từ' : 'ít nhất 150 từ',
        minutes: task2 ? '40 phút' : '20 phút',
      },
      status,
      submitted: Boolean(written),
      last,
      // Out of today's turns, the editor refuses a draft too; the note above the list says so once.
      action: canPractise && eligibility!.remaining > 0
        ? { label: session ? 'Viết tiếp' : status === 'done' ? 'Viết lại' : 'Viết bài', href: writeHref(prompt.id) }
        : null,
    };
  });
  return { rows, statusKnown };
}

/** Said once above the list; null when there is nothing to explain. */
export function practiceNote(eligibility: Eligibility | null): string | null {
  if (!eligibility) return 'Chưa kiểm tra được lượt tự luyện hôm nay nên chưa có nút viết bài. Bạn vẫn đọc đề được.';
  if (!eligibility.enabled) return 'Tính năng tự luyện Writing hiện chưa được bật. Bạn vẫn đọc đề được.';
  if (!eligibility.eligible) return 'Tài khoản cần có quyền Writing để viết bài tự luyện từ Kho đề. Bạn vẫn đọc đề được.';
  if (eligibility.remaining > 0) return `Hôm nay còn ${eligibility.remaining}/${eligibility.limit} bài tự luyện.`;
  return `Hôm nay bạn đã viết đủ ${eligibility.limit} bài tự luyện. Mai bạn viết tiếp được (làm mới lúc 00:00). Bài giao của lớp vẫn nộp bình thường.`;
}
