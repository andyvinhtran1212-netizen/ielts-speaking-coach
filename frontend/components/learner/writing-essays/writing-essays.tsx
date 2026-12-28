'use client';

// "Bài viết của tôi" (552, sheet bai-viet-cua-toi): `/writing/dashboard?tab=essays`
// and `?view=all` while learner_v2 is on. Besides the list it keeps two things
// only the old page did: text this browser still holds after a hand-in, and
// the check of submissions that never got an answer.
import '@/styles/av2/tokens.css';
import '@/styles/av2/base.css';

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';

import { LearnerFrame } from '@/components/learner/learner-frame';
import { Breadcrumb } from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { liveHref } from '@/components/ui/shell/learner-sections';
import { writingUnassignedProfileCopy } from '@/lib/writing-empty-profile.mjs';
import {
  essayFilter,
  essayRow,
  filterEssays,
  withEssayFilter,
  type EssayFilter,
  type WritingEssay,
} from '@/lib/writing-essay-list.mjs';
import { refusedNotice } from '@/lib/writing-submit-conflict.mjs';
import { av2FontClass } from '@/styles/av2/fonts';

import { downloadEssay } from './download-essay';
import { RetainedDrafts } from './retained-drafts';
import { UnfinishedDrafts } from './unfinished-drafts';
import { useWritingEssays, type Reconciled, type WritingAssignment } from './use-writing-essays';
import styles from './writing-essays.module.css';

const PRACTICE_HREF = liveHref({ href: '/practice', today: null });
const WRITING_HREF = '/writing/dashboard';
const PROMPT_BANK_HREF = `${WRITING_HREF}?tab=prompt-bank`;

const FILTER_LABELS: Record<EssayFilter, string> = {
  all: 'Tất cả',
  delivered: 'Đã chấm',
  pending: 'Chờ chấm',
  flagged: 'Bị đánh dấu',
};

/** Remounts for another account, so nobody sees the previous learner's essays. */
export function WritingEssays({ accountId }: { accountId: string }) {
  return <WritingEssaysPage key={accountId} accountId={accountId} />;
}

function WritingEssaysPage({ accountId }: { accountId: string }) {
  const { phase, assignments, reconciled, reload } = useWritingEssays(accountId);
  const [filter, setFilter] = useState<EssayFilter>(() => essayFilter(window.location.search));
  const heading = useRef<HTMLHeadingElement>(null);
  const focusHeading = useCallback(() => heading.current?.focus(), []);
  const retried = useRef(false);

  useEffect(() => {
    const sync = () => setFilter(essayFilter(window.location.search));
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);

  // "Thử lại" is gone by the time the answer arrives, and the focus with it.
  useLayoutEffect(() => {
    if (!retried.current || phase.kind === 'loading') return;
    retried.current = false;
    if (document.activeElement === document.body) focusHeading();
  }, [phase, focusHeading]);

  const choose = (next: EssayFilter) => {
    const { pathname, search, hash } = window.location;
    window.history.replaceState(null, '', `${pathname}${withEssayFilter(search, next)}${hash}`);
    setFilter(next);
  };

  return (
    <div className={`av2-root ${av2FontClass}`}>
      <LearnerFrame>
        <div className={styles.page}>
          <div className={styles.inner}>
            <Breadcrumb
              items={[
                ...(PRACTICE_HREF ? [{ label: 'Luyện tập', href: PRACTICE_HREF }] : []),
                { label: 'Writing', href: WRITING_HREF },
                { label: 'Bài viết của tôi' },
              ]}
            />
            <h1 ref={heading} tabIndex={-1} className={styles.title}>Bài viết của tôi</h1>
            {reconciled ? <ReconciledNotice reconciled={reconciled} assignments={assignments} /> : null}
            {/* Drawn after the check, which may settle some of these copies. */}
            {reconciled && assignments ? (
              <RetainedDrafts accountId={accountId} assignments={assignments} onEmptied={focusHeading} />
            ) : null}
            <UnfinishedDrafts onEmptied={focusHeading} />
            {phase.kind === 'loading' ? <PageState kind="loading" title="Đang tải bài viết của bạn" /> : null}
            {phase.kind === 'unassigned' ? <UnassignedProfile /> : null}
            {phase.kind === 'error' ? (
              <Notice
                kind="error"
                title="Chưa tải được bài viết của bạn."
                live="alert"
                action={(
                  <Button variant="secondary" onClick={() => { retried.current = true; void reload(); }}>Thử lại</Button>
                )}
              >
                {phase.message}
              </Notice>
            ) : null}
            {phase.kind === 'ready' ? <EssayList essays={phase.essays} filter={filter} onFilter={choose} /> : null}
          </div>
        </div>
      </LearnerFrame>
    </div>
  );
}

function ReconciledNotice({ reconciled, assignments }: { reconciled: Reconciled; assignments: WritingAssignment[] | null }) {
  const { outcome, textKept, notGraded, unanswered } = reconciled;
  return (
    <>
      {notGraded.length ? (
        <Notice kind="warning" live="status" className={styles.notice}>
          {[...notGraded, 'Nếu bạn nghĩ đây là lỗi, vui lòng liên hệ giáo viên.'].join(' ')}
        </Notice>
      ) : null}
      {outcome === 'confirmed' && !notGraded.length ? (
        <Notice kind="success" className={styles.notice}>Đã đối chiếu: bài viết của bạn đã được nộp thành công.</Notice>
      ) : null}
      {outcome === 'superseded' ? (
        <Notice kind="warning" live="status" className={styles.notice}>
          {refusedNotice('Bài đã được nộp ở một tab khác. Danh sách đã được đồng bộ lại.', textKept ? 'kept' : null)}
        </Notice>
      ) : null}
      {unanswered.map((assignmentId) => {
        const listed = assignments?.find((a) => a.id === assignmentId);
        const name = listed?.name || listed?.writing_prompts?.title;
        return (
          <Notice
            key={assignmentId}
            kind="warning"
            live="status"
            className={styles.notice}
            title={name ? `Bài “${name}” chưa nhận được xác nhận đã nộp.` : 'Có một bài nộp chưa nhận được xác nhận.'}
            action={(
              <a className={styles.link} href={`${WRITING_HREF}?assignment_id=${encodeURIComponent(assignmentId)}`}>
                Mở lại bài
              </a>
            )}
          >
            Mở lại bài để đối chiếu hoặc gửi lại an toàn với cùng mã yêu cầu.
          </Notice>
        );
      })}
    </>
  );
}

function UnassignedProfile() {
  const { title, hint, actions } = writingUnassignedProfileCopy();
  return (
    <PageState
      kind="empty"
      title={title}
      body={hint}
      action={(
        <span className={styles.stateActions}>
          {actions.map(({ label, href }, i) => (
            <Button key={href} href={href} variant={i ? 'secondary' : 'primary'}>{label}</Button>
          ))}
        </span>
      )}
    />
  );
}

function EssayList({ essays, filter, onFilter }: {
  essays: WritingEssay[];
  filter: EssayFilter;
  onFilter: (filter: EssayFilter) => void;
}) {
  if (!essays.length) {
    return (
      <PageState
        kind="empty"
        title="Chưa có bài viết nào để xem."
        body="Bài bạn nộp sẽ hiện ở đây."
        action={<Button href={WRITING_HREF}>Về trang Writing</Button>}
      />
    );
  }
  const shown = filterEssays(essays, filter);
  const choices = (Object.keys(FILTER_LABELS) as EssayFilter[])
    .map((value) => ({ value, count: filterEssays(essays, value).length }))
    .filter(({ value, count }) => value !== 'flagged' || count > 0 || filter === 'flagged');
  return (
    <>
      <div role="group" aria-label="Lọc bài viết" className={styles.chips}>
        {choices.map(({ value, count }) => (
          <button key={value} type="button" className={styles.chip} aria-pressed={value === filter} onClick={() => onFilter(value)}>
            {FILTER_LABELS[value]} {count}
          </button>
        ))}
      </div>
      {shown.length ? (
        <ul className={styles.list}>
          {shown.map((essay) => <Essay key={essay.id} essay={essay} />)}
        </ul>
      ) : (
        <p className={styles.noMatch}>Không có bài nào trong nhóm này.</p>
      )}
    </>
  );
}

function trackView(essayId: string) {
  void window.api?.post?.('/api/analytics/events', {
    event_name: 'prompt_view',
    event_data: { essay_id: essayId, source: 'writing-dashboard' },
  })?.catch?.(() => {});
}

function Essay({ essay }: { essay: WritingEssay }) {
  const id = useId();
  const row = essayRow(essay);
  const [download, setDownload] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });
  const save = async () => {
    if (download.busy) return;
    setDownload({ busy: true, error: null });
    setDownload({ busy: false, error: await downloadEssay(essay.id) });
  };
  return (
    <li className={styles.row}>
      <div className={styles.about}>
        <p id={id} className={styles.prompt}>{row.prompt}</p>
        <p className={styles.facts}>{row.facts}</p>
        {row.note ? <p className={styles.facts}>{row.note}</p> : null}
      </div>
      <p className={styles.status}>
        {row.status}
        {row.isNew ? <> · <strong>Mới</strong></> : null}
      </p>
      <div className={styles.actions}>
        {row.view ? (
          <Button
            variant="secondary"
            href={`/writing/result?essay_id=${encodeURIComponent(essay.id)}`}
            aria-describedby={id}
            onClick={() => trackView(essay.id)}
          >
            {row.view}
          </Button>
        ) : null}
        {row.toPromptBank ? <Button variant="secondary" href={PROMPT_BANK_HREF}>Về Kho đề</Button> : null}
        {row.download ? (
          <button type="button" className={styles.download} aria-describedby={id} aria-disabled={download.busy || undefined} onClick={() => { void save(); }}>
            {download.busy ? 'Đang tải…' : 'Tải .docx'}
          </button>
        ) : null}
      </div>
      {download.error ? <Notice kind="error" className={styles.rowNotice}>{download.error}</Notice> : null}
    </li>
  );
}
