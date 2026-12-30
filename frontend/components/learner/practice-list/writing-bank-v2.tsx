'use client';

// v2 Writing prompt bank (sheet DanhSachDe, Writing variant; WR-BANK-V2-1). The
// prompts, turns and essays come from the reads the old page uses; writing
// itself stays in the existing editor, opened by `?self_practice_prompt_id=`.
import { useEffect, useRef, useState, type MouseEvent } from 'react';

import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { getBrowserJson } from '@/lib/browser-api';
import { PRACTICE_PAGE_SIZE, pageOf, readPage, readStatus, selectRows } from '@/lib/practice-list-model.mjs';
import { withDeadline } from '@/lib/request-with-timeout.mjs';
import { creditsLine, normalizeSkillHub } from '@/lib/skill-hub-model.mjs';
import {
  BANK_PATH, TASK_LABELS, bankRows, knownEssays, practiceNote,
  type BankEssay, type BankPrompt, type BankRow, type Eligibility,
} from '@/lib/writing-bank-rows';
import { normalizeWritingContentList } from '@/lib/writing-content-navigation.mjs';
import {
  filterPromptBank, promptBankDifficulties, promptBankDifficultyLabel, promptBankFacetCounts,
  promptBankFilterFromUrl, promptBankTaskCounts, promptBankTopics,
} from '@/lib/writing-prompt-bank-model.mjs';
import { removedPromptDrafts } from '@/lib/writing-removed-drafts';
import { normalizeSelfPracticeEligibility } from '@/lib/writing-self-practice-model.mjs';

import { FilterBar, FilterChoices, FilterSelect, ListError, ListLoading, NoMatch, PagedList, PracticeList, PracticeListFrame } from './practice-list';
import listStyles from './practice-list.module.css';
import { RemovedDrafts } from './removed-drafts';
import { useListLoad } from './use-list-load';
import { useListQuery } from './use-list-query';
import styles from './writing-bank-v2.module.css';

const PARENTS = [{ label: 'Writing', href: BANK_PATH }];
const TASK_KEYS = ['task1_academic', 'task1_general', 'task2'] as const;

type Bank = { enabled: boolean; prompts: BankPrompt[]; eligibility: Eligibility | null; essays: BankEssay[] | null };

async function readBank(signal: AbortSignal): Promise<Bank> {
  // Only the prompts are the page. Without the other two it says less, never something untrue.
  const [bank, eligibility, essays] = await Promise.all([
    withDeadline(getBrowserJson('/api/writing/prompt-bank', undefined, signal)),
    withDeadline(getBrowserJson('/api/writing/self-practice/eligibility', undefined, signal)).then(normalizeSelfPracticeEligibility, () => null),
    withDeadline(getBrowserJson('/api/writing/my-essays', undefined, signal)).then(knownEssays, () => null),
  ]);
  const prompts = normalizeWritingContentList('prompt', bank) as BankPrompt[];
  return { enabled: (bank as { enabled?: boolean }).enabled === true, prompts, eligibility, essays };
}

/**
 * The bank's turns. Once they are used up, `reset_at` brings them back: they are read
 * again then, or on the next return to a tab that slept through it. A failed read keeps
 * what is known. Only the turns are read, so an open prompt or draft stays open.
 */
function useTurns(bank: Bank | null): Eligibility | null {
  const [later, setLater] = useState<{ bank: Bank; eligibility: Eligibility } | null>(null);
  const eligibility = later && later.bank === bank ? later.eligibility : bank?.eligibility ?? null;
  const resetAt = eligibility && eligibility.remaining <= 0 && eligibility.resetAt ? Date.parse(eligibility.resetAt) : NaN;
  useEffect(() => {
    if (!bank || Number.isNaN(resetAt)) return undefined;
    const controller = new AbortController();
    let reading = false;
    const read = async () => {
      if (reading || Date.now() < resetAt) return;
      reading = true;
      const next = await withDeadline(getBrowserJson('/api/writing/self-practice/eligibility', undefined, controller.signal))
        .then(normalizeSelfPracticeEligibility, () => null);
      reading = false;
      if (next && !controller.signal.aborted) setLater({ bank, eligibility: next });
    };
    const onVisible = () => { if (document.visibilityState === 'visible') void read(); };
    const wait = resetAt - Date.now();
    // A second late, so the server's day has turned too.
    const timer = wait > 0 ? setTimeout(() => void read(), wait + 1000) : undefined;
    document.addEventListener('visibilitychange', onVisible);
    return () => { controller.abort(); clearTimeout(timer); document.removeEventListener('visibilitychange', onVisible); };
  }, [bank, resetAt]);
  return eligibility;
}

function creditCopy(raw: unknown): string | null {
  const line = creditsLine(normalizeSkillHub(raw, 'writing')?.credits ?? null, 'writing');
  if (!line || line.kind === 'not_metered') return null;
  return line.kind === 'empty'
    ? 'Nộp chấm dùng 1 lượt. Bạn đã hết lượt chấm AI; viết và lưu nháp không tính lượt.'
    : `Nộp chấm dùng 1 lượt. Bạn còn ${line.total} lượt; viết và lưu nháp không tính lượt.`;
}

function PromptDialog({ prompt, row, onClose, onReload }: {
  prompt: BankPrompt; row: BankRow | undefined; onClose: () => void; onReload: () => void;
}) {
  const [imageFailed, setImageFailed] = useState(false);
  const noImage = imageFailed || (prompt.has_prompt_image && !prompt.prompt_image_url);
  const meta = [TASK_LABELS[prompt.task_type ?? ''], promptBankDifficultyLabel(prompt.difficulty)].filter(Boolean).join(' · ');
  return (
    <Dialog
      open
      size="md"
      title={prompt.title.trim() || 'Đề bài'}
      eyebrow={meta || undefined}
      closeLabel="Đóng đề"
      onClose={onClose}
      actions={(
        <>
          {row?.action ? <Button href={row.action.href}>{row.action.label}</Button> : null}
          <Button variant="secondary" onClick={onClose}>Đóng</Button>
        </>
      )}
    >
      {noImage ? (
        <Notice kind="warning" live="status" action={<Button variant="secondary" onClick={onReload}>Tải lại hình</Button>}>
          Không tải được hình của đề này.
        </Notice>
      ) : prompt.prompt_image_url ? (
        <img className={styles.figure} src={prompt.prompt_image_url} alt="Hình của đề Writing Task 1" onError={() => setImageFailed(true)} />
      ) : null}
      <p lang="en" className={styles.prompt}>{prompt.prompt_text}</p>
    </Dialog>
  );
}

export function WritingBankV2({ accountId }: { accountId: string }) {
  const query = useListQuery();
  const { state, retry } = useListLoad(`writing-bank:${accountId}`, readBank);
  const credits = useListLoad(`writing-bank-credits:${accountId}`, async (signal) => (
    creditCopy(await getBrowserJson('/api/student/skill-hub', new URLSearchParams({ skill: 'writing' }), signal))
  )).state;
  const turns = useTurns(state.status === 'ready' ? state.data : null);
  /** This page added the entry, so closing is Back; a shared link only drops `prompt`. */
  const pushedPrompt = useRef(false);

  const openId = query.params.get('prompt') ?? '';
  // Only when the prompt changes: run on a new list as well, this could land after
  // the click that opened a prompt and forget that the page added the entry.
  useEffect(() => { if (!openId) pushedPrompt.current = false; }, [openId]);
  useEffect(() => {
    if (!openId) return;
    const task_type = state.status === 'ready' ? state.data.prompts.find((p) => p.id === openId)?.task_type : undefined;
    if (task_type === undefined) return;
    void window.api.post?.('/api/analytics/events', {
      event_name: 'prompt_bank_view', event_data: { prompt_id: openId, task_type },
    })?.catch?.(() => {});
  }, [openId, state]);

  const page = readPage(query.params);
  const openPrompt = (event: MouseEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = (event.target as Element).closest('a[href]');
    if (!(link instanceof HTMLAnchorElement)) return;
    const id = new URL(link.href, window.location.href).searchParams.get('prompt');
    // Paging links keep the address, but never open a prompt.
    if (!id || link.closest('nav')) return;
    event.preventDefault();
    link.focus();
    pushedPrompt.current = true;
    query.update({ prompt: id, page }, { push: true });
  };
  const closePrompt = () => {
    if (pushedPrompt.current) window.history.back();
    else query.update({ prompt: null, page });
  };

  const bankOff = state.status === 'ready' && !state.data.enabled;
  let body;
  if (state.status === 'loading') {
    body = <ListLoading title="Đang tải kho đề Writing" />;
  } else if (state.status === 'error') {
    body = <ListError title="Chưa tải được kho đề." onRetry={retry} />;
  } else if (!state.data.enabled) {
    body = <PageState kind="empty" title="Kho đề chưa mở" body="Bạn vẫn làm bài được giao và xem bài đã nộp như bình thường." action={<Button href="/writing/dashboard">Về trang Writing</Button>} />;
  } else if (!state.data.prompts.length) {
    body = (
      <>
        <RemovedDrafts drafts={removedPromptDrafts({ ...state.data, eligibility: turns })} />
        <PageState kind="empty" title="Chưa có đề nào" body="Đề mới sẽ hiện ở đây khi được phát hành." />
      </>
    );
  } else {
    const { prompts, essays } = state.data;
    const eligibility = turns;
    const taskCounts = promptBankTaskCounts(prompts);
    const topics = promptBankTopics(prompts);
    const difficulties = promptBankDifficulties(prompts);
    const param = (key: string) => query.params.get(key) ?? '';
    const wantedTask = promptBankFilterFromUrl(param('task'), taskCounts);
    const taskType = wantedTask === 'task1_academic' || wantedTask === 'task1_general' || wantedTask === 'task2'
      ? (taskCounts[wantedTask] ? wantedTask : 'all') : 'all';
    const topic = topics.some((t) => t.key === param('topic')) ? param('topic') : 'all';
    const difficulty = difficulties.some((d) => d.key === param('difficulty')) ? param('difficulty') : 'all';
    const facets = promptBankFacetCounts(prompts, { taskType, topic, difficulty });
    const readHref = (id: string) => query.hrefFor({ prompt: id, page });
    const all = bankRows({ prompts, eligibility, essays, readHref });
    const status = all.statusKnown ? readStatus(query.params) : '';
    const inFacets = new Set(filterPromptBank(prompts, { taskType, topic, difficulty }).map((p) => p.id));
    const matches = selectRows(all.rows.filter((row) => inFacets.has(row.key)), { status });
    const current = pageOf(matches, page);
    const facetOn = topic !== 'all' || difficulty !== 'all';
    const filtered = facetOn || taskType !== 'all' || Boolean(status);
    const chosenLabels = [
      TASK_LABELS[taskType],
      topics.find((item) => item.key === topic)?.label,
      difficulties.find((item) => item.key === difficulty)?.label,
    ].filter((label): label is string => Boolean(label));
    const note = practiceNote(eligibility);
    const creditNote = eligibility?.enabled && eligibility.eligible && credits.status === 'ready' ? credits.data : null;
    const chosen = openId ? prompts.find((p) => p.id === openId) : undefined;
    const chip = (key: 'task' | 'topic' | 'difficulty') => (value: string) => query.update({ [key]: value });
    const options = (items: ReadonlyArray<{ key: string; label: string }>, counts: Record<string, number>) => [
      { value: '', label: 'Tất cả' },
      ...items.map((item) => ({ value: item.key, label: item.label, disabled: !counts[item.key] })),
    ];
    const valueOf = (value: string) => (value === 'all' ? '' : value);

    body = (
      <>
        {openId && !chosen ? (
          <Notice
            kind="warning"
            live="status"
            className={listStyles.notice}
            action={<Button variant="secondary" onClick={closePrompt}>Xem cả kho đề</Button>}
          >
            Không tìm thấy đề trong liên kết này. Có thể đề đã được gỡ.
          </Notice>
        ) : null}
        {note ? (
          <Notice
            kind={eligibility ? 'info' : 'warning'}
            live="status"
            className={listStyles.notice}
            action={eligibility ? undefined : <Button variant="secondary" onClick={retry}>Thử lại</Button>}
          >
            {[note, creditNote].filter(Boolean).join(' ')}
          </Notice>
        ) : null}
        <FilterBar
          query={query}
          count={filtered ? `${matches.length} đề khớp` : `${prompts.length} đề`}
          filtered={filtered}
          status={all.statusKnown ? { value: status, onChange: (value) => query.update({ status: value }) } : null}
          sheet={{ activeLabels: chosenLabels, matches: matches.length, noun: 'đề' }}
          clearPatch={{ task: null, topic: null, difficulty: null, status: null }}
        >
          <FilterChoices
            label="Task"
            value={valueOf(taskType)}
            options={options(TASK_KEYS.filter((key) => taskCounts[key]).map((key) => ({ key, label: TASK_LABELS[key] })), facets.taskTypes)}
            onChange={chip('task')}
          />
          {topics.length ? (
            <FilterSelect label="Chủ đề" value={valueOf(topic)} options={options(topics, facets.topics)} onChange={chip('topic')} />
          ) : null}
          {difficulties.length ? (
            <FilterSelect label="Độ khó" value={valueOf(difficulty)} options={options(difficulties, facets.difficulties)} onChange={chip('difficulty')} />
          ) : null}
        </FilterBar>
        <RemovedDrafts drafts={removedPromptDrafts({ ...state.data, eligibility: turns })} />
        {matches.length ? (
          <div onClick={openPrompt}>
            <PagedList
              query={query}
              page={current.page}
              totalPages={current.totalPages}
              totalLabel={`${matches.length} đề`}
              note={all.statusKnown ? `Sắp theo: đề đang dở trước, rồi đề chưa làm, rồi đề đã làm · ${PRACTICE_PAGE_SIZE} đề mỗi trang` : undefined}
            >
              <PracticeList
                label="Danh sách đề Writing"
                titleLabel="Tên đề"
                columns={[
                  { key: 'task', label: 'Task', width: '150px' },
                  { key: 'words', label: 'Số từ', width: '130px' },
                  { key: 'minutes', label: 'Thời lượng', width: '100px' },
                ]}
                lastLabel={all.statusKnown ? 'Tự luyện gần nhất' : undefined}
                rows={current.items}
              />
            </PagedList>
          </div>
        ) : (
          <NoMatch
            title="Không có đề nào khớp bộ lọc."
            body={facetOn ? 'Thử bỏ lọc chủ đề và độ khó.' : 'Thử bỏ bớt một điều kiện.'}
            clearLabel={facetOn ? 'Bỏ lọc chủ đề và độ khó' : undefined}
            onClear={() => query.update(facetOn ? { topic: null, difficulty: null } : { task: null, status: null }, { reset: true })}
          />
        )}
        {chosen ? (
          <PromptDialog
            key={chosen.id}
            prompt={chosen}
            row={all.rows.find((row) => row.key === chosen.id)}
            onClose={closePrompt}
            onReload={retry}
          />
        ) : null}
      </>
    );
  }

  return (
    <PracticeListFrame
      title="Đề Writing"
      lede={`Đề Task 1 và Task 2, mỗi đề một tiêu đề ngắn tiếng Anh.${bankOff ? '' : ' Nộp để AI chấm theo bốn tiêu chí.'}`}
      parents={PARENTS}
      links={[{ label: 'Bài viết của tôi', href: `${BANK_PATH}?tab=essays` }]}
    >
      {body}
    </PracticeListFrame>
  );
}
