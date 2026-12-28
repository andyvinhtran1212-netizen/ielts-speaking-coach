'use client';

// "Bài tự luyện viết dở" (1294): self-practice text the server holds and the
// learner can no longer go on with. A read of its own, so a failure here leaves
// the essay list alone and the other way round.
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { getWithTimeout } from '@/lib/request-with-timeout.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';
import { dateText } from '@/lib/writing-essay-list.mjs';

import { DraftCopy } from './retained-drafts';
import styles from './writing-essays.module.css';

const PATH = '/api/writing/self-practice/unfinished-drafts';

interface UnfinishedDraft {
  session_id: string;
  draft_text: string;
  word_count: number;
  updated_at: string | null;
  reason: 'prompt_withdrawn' | 'access_ended';
  /** null when the prompt is not public any more. */
  prompt_title: string | null;
}

const WHY: Record<UnfinishedDraft['reason'], string> = {
  prompt_withdrawn: 'Đề này không còn mở để tự luyện, nên không nộp được. Bạn vẫn sao chép được chữ đã viết.',
  access_ended: 'Tài khoản hiện không có quyền Writing, nên chưa viết tiếp được. Bạn vẫn sao chép được chữ đã viết.',
};
const REASONS = Object.keys(WHY) as UnfinishedDraft['reason'][];

function titleOf({ prompt_title: title, updated_at: at, word_count: words }: UnfinishedDraft): string {
  if (title?.trim()) return title.trim();
  const date = dateText(at);
  return date ? `Sửa lần cuối ${date}, ${words} từ` : `Bài viết dở, ${words} từ`;
}

async function read(): Promise<UnfinishedDraft[]> {
  if (!await whenGlobalReady(() => typeof window.api?.get === 'function', 'window.api (bài tự luyện viết dở)')) {
    throw new Error('window.api is missing');
  }
  try {
    const data = await getWithTimeout<{ drafts?: UnfinishedDraft[] } | null>(window.api, PATH);
    if (!Array.isArray(data?.drafts)) throw new Error('No drafts in the answer');
    return data.drafts;
  } catch (error) {
    // The account itself is refused. The essay list is refused too and says why.
    if (Number((error as { status?: unknown } | null)?.status) === 403) return [];
    throw error;
  }
}

export function UnfinishedDrafts({ onEmptied }: {
  /** "Thử lại" found nothing to show, and the block with that button is gone. */
  onEmptied: () => void;
}) {
  const id = useId();
  const box = useRef<HTMLElement>(null);
  const latest = useRef(0);
  const retried = useRef(false);
  const [busy, setBusy] = useState(false);
  const [drafts, setDrafts] = useState<UnfinishedDraft[] | 'failed' | null>(null);

  const load = useCallback(async () => {
    const run = ++latest.current;
    const next = await read().catch(() => 'failed' as const);
    if (run !== latest.current) return;
    setDrafts(next);
    setBusy(false);
  }, []);

  useEffect(() => {
    void load();
    return () => { latest.current += 1; };
  }, [load]);

  useLayoutEffect(() => {
    if (!retried.current || busy) return;
    retried.current = false;
    if (document.activeElement !== document.body) return;
    if (box.current) box.current.focus();
    else onEmptied();
  }, [busy, onEmptied]);

  if (drafts === 'failed') {
    return (
      <Notice
        kind="error"
        title="Chưa tải được bài viết dở."
        live="status"
        className={styles.notice}
        action={(
          <Button
            variant="secondary"
            loading={busy}
            loadingLabel="Đang tải…"
            onClick={() => { retried.current = true; setBusy(true); void load(); }}
          >
            Thử lại
          </Button>
        )}
      >
        Kiểm tra kết nối mạng rồi thử lại.
      </Notice>
    );
  }
  if (!drafts?.length) return null;

  return (
    <section ref={box} tabIndex={-1} aria-labelledby={id} className={styles.drafts}>
      <h2 id={id} className={styles.draftsTitle}>Bài tự luyện viết dở</h2>
      {REASONS.map((reason) => {
        const group = drafts.filter((draft) => draft.reason === reason);
        return group.length ? (
          <div key={reason} className={styles.draftsGroup}>
            <p className={styles.draftsHint}>{WHY[reason]}</p>
            {group.map((draft) => <DraftCopy key={draft.session_id} title={titleOf(draft)} text={draft.draft_text} />)}
          </div>
        ) : null;
      })}
    </section>
  );
}
