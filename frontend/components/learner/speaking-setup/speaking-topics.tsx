'use client';

// Chọn chủ đề Speaking, `/speaking?tab=partbpart|practice` and `?view=all` with
// learner_v2 on (SKILL-HUB-VIEW-ALL-V2-1, item 554; sheet DanhSachDe). `tab`
// carries how the learner practises, so an old link opens the way it always did.
import { useEffect, useId, useRef, useState } from 'react';

import { useLearnerMe } from '@/components/learner/learner-frame';
import { FilterBar, FilterChoices, FilterSelect, ListError, ListLoading, NoMatch, PagedList, PracticeList, PracticeListFrame } from '@/components/learner/practice-list/practice-list';
import { useListLoad, type ListLoad } from '@/components/learner/practice-list/use-list-load';
import { useListQuery, type ListQuery } from '@/components/learner/practice-list/use-list-query';
import { Button } from '@/components/ui/button';
import { ChoiceGroup } from '@/components/ui/choice-group';
import { Dialog } from '@/components/ui/dialog';
import { PageState } from '@/components/ui/page-state';
import { admitCorePlayer } from '@/lib/core-player-affinity.mjs';
import { foldText, oneOf, pageOf, readPage, searchRows } from '@/lib/practice-list-model.mjs';
import { routeFor } from '@/lib/route-registry.mjs';
import {
  effectiveSpeakingPermissions,
  expiredCodeLockCopy,
  expiredScopeDateVi,
  hasPermission,
  PERMISSIONS_UNREAD_COPY,
  permissionsUnread,
} from '@/lib/speaking-copy.mjs';
import { dropSpeakingStartReceipt } from '@/lib/speaking-start-intent.mjs';
import { unfinishedStartedText } from '@/lib/speaking-unfinished.mjs';

import { OwnTopicDialog } from './own-topic-dialog';
import { MODES, PART_OPTIONS, type PracticeMode } from './practice-choices';
import styles from './speaking-setup.module.css';
import { StartFailureNotice } from './start-failure';
import { useSpeakingStart } from './use-speaking-start';
import { useUnfinishedRun, type UnfinishedRun } from './use-unfinished-run';

type Topic = { id: string; title: string; category: string | null; part: number };

const PARENTS = [{ label: 'Speaking', href: '/speaking' }];

async function readTopics(signal: AbortSignal): Promise<Topic[]> {
  const rows = await window.api.getWith<unknown>('/topics', undefined, { signal });
  if (!Array.isArray(rows) || rows.some((row) => typeof row?.title !== 'string' || !row.title.trim())) {
    throw new Error('unexpected /topics reply');
  }
  return rows as Topic[];
}

function TopicList({ accountId, query, mode, ownOpen, state, retry }: {
  accountId: string; query: ListQuery; mode: PracticeMode;
  /** "Dùng đề của bạn" is on the screen: the learner has left the list. */
  ownOpen: boolean;
  state: ListLoad<Topic[]>; retry: () => void;
}) {
  const { busy, failure, start, discard } = useSpeakingStart(accountId);
  const [started, setStarted] = useState<string | null>(null);
  const scope = `${accountId}:${mode}:${ownOpen}`;
  const { looking, find } = useUnfinishedRun(scope);
  /** The unfinished runs of the topic that was pressed, the latest first, while the box asks. */
  const [found, setFound] = useState<{ topic: Topic; runs: UnfinishedRun[] } | null>(null);
  const [opening, setOpening] = useState(false);
  /** The topic the last request to start was for: a failure is told beside it. */
  const [asked, setAsked] = useState<string | null>(null);
  const resumeButton = useRef<HTMLButtonElement>(null);
  const bodyId = useId();
  const taken = busy || looking || opening;

  useEffect(() => () => setFound(null), [scope]);
  useEffect(() => {
    // Back from the room can restore this page as it was left: opening.
    const onShow = (event: PageTransitionEvent) => { if (event.persisted) setOpening(false); };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, []);

  if (state.status === 'loading') return <ListLoading title="Đang tải chủ đề Speaking" />;
  if (state.status === 'error') return <ListError title="Chưa tải được danh sách chủ đề." onRetry={retry} />;
  const topics = state.data;
  if (!topics.length) {
    return <PageState kind="empty" title="Chưa có chủ đề nào" body="Bạn vẫn luyện được với đề của mình: bấm “Dùng đề của bạn” ở trên." />;
  }

  const part = oneOf(query.params.get('part')?.trim(), PART_OPTIONS.map((o) => o.value));
  const inPart = topics.filter((topic) => !part || String(topic.part) === part);
  const groups = [...new Set(inPart.map((topic) => topic.category?.trim() || ''))].filter(Boolean)
    .sort((a, b) => a.localeCompare(b, 'vi'));
  const group = oneOf(query.params.get('group'), groups);
  const search = query.params.get('q') ?? '';
  const needle = foldText(search);
  const matches = searchRows(topics, search, (topic) => topic.title)
    .filter((topic) => (!part || String(topic.part) === part) && (!group || topic.category?.trim() === group));
  const current = pageOf(matches, readPage(query.params));
  const filtered = Boolean(part || group || needle);
  const clear = { part: null, group: null, q: null };

  const startNew = (topic: Topic, unfinished: UnfinishedRun[]) => {
    setAsked(topic.id);
    const intent = { mode, part: topic.part, topic: topic.title.trim() };
    void start({
      slot: 'topic',
      intent: async () => {
        // A code left by a lost reply is the id of an unfinished run: sent again, it would reopen that run.
        if (unfinished.length) {
          dropSpeakingStartReceipt(window.sessionStorage, accountId, 'topic', unfinished.map((run) => run.id));
        }
        return intent;
      },
      prepare: async () => ({ body: { mode, part: topic.part, topic: topic.title } }),
    });
  };
  const begin = async (topic: Topic) => {
    setStarted(topic.id);
    const runs = await find({ mode, part: topic.part, topic: topic.title });
    if (!runs) return;
    if (runs.length) setFound({ topic, runs });
    else startNew(topic, []);
  };
  const resume = (run: UnfinishedRun) => {
    try {
      dropSpeakingStartReceipt(window.sessionStorage, accountId, 'topic', [run.id]);
    } catch { /* The run opens all the same. */ }
    setFound(null);
    setOpening(true);
    window.location.assign(admitCorePlayer('speaking', { session_id: run.id }));
  };

  return (
    <>
      <FilterBar
        query={query}
        search={{ label: 'Tìm chủ đề', placeholder: 'Tìm tên chủ đề' }}
        count={filtered ? `${matches.length} chủ đề khớp` : `${topics.length} chủ đề`}
        filtered={filtered}
        clearPatch={clear}
        sheet={{ activeLabels: [part && `Part ${part}`, group].filter(Boolean), matches: matches.length, noun: 'chủ đề' }}
      >
        <FilterChoices
          label="Part"
          value={part}
          options={[{ value: '', label: 'Tất cả' }, ...PART_OPTIONS]}
          onChange={(value) => query.update({ part: value, group: null })}
        />
        {groups.length ? (
          <FilterSelect
            label="Nhóm"
            value={group}
            options={[{ value: '', label: 'Tất cả' }, ...groups.map((name) => ({ value: name, label: name }))]}
            onChange={(value) => query.update({ group: value })}
          />
        ) : null}
      </FilterBar>
      {matches.length ? (
        <PagedList query={query} page={current.page} totalPages={current.totalPages} totalLabel={`${matches.length} chủ đề`}>
          <PracticeList
            label="Danh sách chủ đề Speaking"
            titleLabel="Chủ đề"
            columns={[{ key: 'part', label: 'Phần', width: '100px' }, { key: 'group', label: 'Nhóm', width: '220px' }]}
            actionWidth="150px"
            rows={current.items.map((topic) => ({
              key: topic.id,
              title: topic.title,
              facts: { part: `Part ${topic.part}`, group: topic.category },
              status: null,
              action: {
                label: 'Bắt đầu',
                busy: taken && started === topic.id,
                busyLabel: opening ? 'Đang mở bài…' : 'Đang tạo buổi luyện…',
                onClick: () => { if (!taken) void begin(topic); },
              },
              // Beside the button that was pressed, wherever that row is on the screen.
              sub: asked === topic.id && failure && !looking
                ? <StartFailureNotice failure={failure} onDiscard={(slot) => { void discard(slot); }} />
                : null,
            }))}
          />
        </PagedList>
      ) : (
        <NoMatch
          title="Không có chủ đề nào khớp."
          body="Thử bỏ bớt một điều kiện, hoặc bấm “Dùng đề của bạn” để nhập chủ đề này."
          onClear={() => query.update(clear, { reset: true })}
        />
      )}
      {found ? (
        <Dialog
          open
          title="Bạn đang làm dở chủ đề này"
          describedBy={bodyId}
          initialFocusRef={resumeButton}
          onClose={() => setFound(null)}
          actions={(
            <>
              <Button ref={resumeButton} onClick={() => resume(found.runs[0])}>Làm tiếp</Button>
              <Button variant="secondary" onClick={() => { setFound(null); startNew(found.topic, found.runs); }}>Bắt đầu lại</Button>
            </>
          )}
        >
          <p id={bodyId}>
            {unfinishedStartedText(found.runs[0].started_at)} Làm tiếp thì vào lại bài đó và giữ các câu đã gửi.
          </p>
        </Dialog>
      ) : null}
    </>
  );
}

function Body({ accountId }: { accountId: string }) {
  const profile = useLearnerMe();
  const query = useListQuery();
  const [ownOpen, setOwnOpen] = useState(false);
  // Read beside the profile, not after it, and shown only once the profile has
  // settled. A refused profile or another account unmounts this and drops the list.
  const { state, retry } = useListLoad(`speaking-topics:${accountId}`, readTopics);
  if (profile.status === 'loading') return <ListLoading title="Đang tải chủ đề Speaking" />;

  // No permission list: let the learner try, the server decides.
  const permissions = effectiveSpeakingPermissions(profile.me);
  const allowed = MODES.filter((mode) => !permissions || hasPermission(permissions, mode.scope));
  if (!allowed.length) {
    if (permissionsUnread(profile.me)) {
      return (
        <PageState
          kind="error"
          title="Chưa mở được phần luyện Speaking"
          body={PERMISSIONS_UNREAD_COPY}
          action={<Button onClick={() => window.location.reload()}>Tải lại trang</Button>}
        />
      );
    }
    const expiredDate = expiredScopeDateVi(profile.me, MODES.map((m) => m.scope));
    if (expiredDate) {
      const copy = expiredCodeLockCopy(expiredDate);
      const activateLive = routeFor('/activate')?.status === 'live';
      return (
        <PageState
          kind="locked"
          title={copy.title}
          body={copy.body}
          action={(
            <>
              {activateLive ? <Button href="/activate">{copy.primaryLabel}</Button> : null}
              <Button href="/account" variant="secondary">{copy.secondaryLabel}</Button>
            </>
          )}
        />
      );
    }
    return (
      <PageState
        kind="locked"
        title="Luyện Speaking theo chủ đề chưa mở cho bạn"
        body="Gói truy cập của bạn không bao gồm phần luyện này. Liên hệ admin để nâng cấp."
        action={<Button href="/account" variant="secondary">Khoá học và lượt AI</Button>}
      />
    );
  }
  const wanted = query.params.get('tab')?.trim().toLowerCase() === 'practice' ? 'practice' : 'test_part';
  const mode = (allowed.find((m) => m.value === wanted) ?? allowed[0]).value;

  return (
    <div className={styles.fields}>
      <div className={styles.modeBar}>
        <ChoiceGroup
          mode="single"
          className={styles.modes}
          legend="Cách luyện"
          value={mode}
          options={MODES.map((m) => ({ value: m.value, label: m.label, disabled: !allowed.includes(m) }))}
          hint={allowed.length < MODES.length ? (permissionsUnread(profile.me) ? PERMISSIONS_UNREAD_COPY : 'Gói truy cập của bạn chỉ mở một cách luyện.') : undefined}
          onChange={(value) => query.update({
            tab: MODES.find((m) => m.value === value)?.tab, view: null, page: readPage(query.params),
          })}
        />
        <Button variant="secondary" aria-haspopup="dialog" onClick={() => setOwnOpen(true)}>Dùng đề của bạn</Button>
      </div>
      <TopicList accountId={accountId} query={query} mode={mode} ownOpen={ownOpen} state={state} retry={retry} />
      <OwnTopicDialog
        accountId={accountId}
        open={ownOpen}
        part={Number(query.params.get('part'))}
        mode={mode}
        modeLabel={MODES.find((m) => m.value === mode)!.label}
        onClose={() => setOwnOpen(false)}
      />
    </div>
  );
}

export function SpeakingTopics({ accountId }: { accountId: string }) {
  return (
    <PracticeListFrame
      title="Chọn chủ đề Speaking"
      lede="Chọn cách luyện, rồi chọn một chủ đề. Câu hỏi được soạn theo chủ đề khi bạn bấm bắt đầu."
      parents={PARENTS}
      links={[
        { label: 'Thi thử Speaking 3 Part', href: '/speaking?tab=fulltest' },
        { label: 'Bài nói đã làm', href: '/speaking?tab=history' },
      ]}
    >
      <Body key={accountId} accountId={accountId} />
    </PracticeListFrame>
  );
}
