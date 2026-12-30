'use client';

// v2 of /listening/skills: one question type at a time, then its drills. The
// drills, the opened type and the filter come from the old page's own hook.
import { LISTENING_HISTORY_UNAVAILABLE_CTA, LISTENING_HISTORY_UNAVAILABLE_TEXT } from '@/app/(authed-listening)/listening/attempts-history-notice';
import { useListeningAccount } from '@/app/(authed-listening)/listening/programme-library';
import { SKILLS, displayDrillTitle, useListeningSkills } from '@/app/(authed-listening)/listening/skills/listening-skills-behavior';
import { ACTION_LABELS, HISTORY_COLUMN, lastAttempt } from '@/components/learner/practice-list/listening-test-list-v2';
import {
  FilterChoices, FilterSelect, ListError, ListLoading, NoMatch, PracticeList, PracticeListFrame, type PracticeListRow,
} from '@/components/learner/practice-list/practice-list';
import listStyles from '@/components/learner/practice-list/practice-list.module.css';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { admitCorePlayer } from '@/lib/core-player-affinity.mjs';
import { listeningReviewHref } from '@/lib/listening-test-controller.mjs';
import { attemptStatus } from '@/lib/practice-list-model.mjs';

import styles from './listening-programme-v2.module.css';

type SkillsPage = ReturnType<typeof useListeningSkills>;

const STATUSES = [
  { value: 'all', label: 'Tất cả' },
  { value: 'new', label: 'Chưa làm' },
  { value: 'done', label: 'Đã làm' },
];

function drillRow(drill: SkillsPage['drills'][number], historyUnavailable: boolean): PracticeListRow {
  const submitted = drill.submittedAttemptCount > 0;
  const status = historyUnavailable ? null : attemptStatus({ resumable: drill.hasResumableAttempt, submitted });
  return {
    key: drill.key,
    title: displayDrillTitle(drill),
    facts: { level: [drill.level, drill.task].filter(Boolean).join(' · ') || null },
    status,
    last: status
      ? lastAttempt({
          status,
          openedCount: drill.attemptCount,
          submittedCount: drill.submittedAttemptCount,
          scoreText: drill.bestScore === null ? null : `Cao nhất ${drill.bestScore} điểm`,
        })
      : null,
    action: {
      label: status ? ACTION_LABELS[status] : LISTENING_HISTORY_UNAVAILABLE_CTA,
      href: admitCorePlayer('listening_test', { id: drill.id, from: 'drill' }),
    },
    links: [
      ...(status && submitted && drill.latestAttemptId
        ? [{ label: 'Xem chữa bài', href: listeningReviewHref(drill.latestAttemptId, 'drill') }]
        : []),
      { label: 'Chép chính tả', href: admitCorePlayer('listening_dictation', { test_id: drill.id, from: 'drill' }) },
    ],
  };
}

function Drills({ page }: { page: SkillsPage }) {
  const { drills, historyUnavailable, selectedSkill, selectedDrills, selectedTotal, unmatchedOpenedSkill, filter, setFilter, setActiveSkill } = page;
  const available = SKILLS.flatMap((skill) => {
    const count = drills.filter((drill) => drill.drillType === skill.key).length;
    return count ? [{ value: skill.key as string, label: `${skill.label} · ${count}` }] : [];
  });
  return (
    <>
      {historyUnavailable ? (
        <Notice kind="warning" live="status" className={listStyles.notice}>{LISTENING_HISTORY_UNAVAILABLE_TEXT}</Notice>
      ) : null}
      {unmatchedOpenedSkill && unmatchedOpenedSkill === selectedSkill.key ? (
        <Notice live="status" className={listStyles.notice}>Chưa có bài luyện dạng này. Đang mở: {selectedSkill.label}.</Notice>
      ) : null}
      <section aria-label="Bộ lọc" className={listStyles.filters}>
        <FilterSelect label="Dạng câu hỏi" value={selectedSkill.key} options={available} onChange={setActiveSkill} />
        {historyUnavailable ? null : (
          <FilterChoices joined label="Trạng thái" value={filter} options={STATUSES} onChange={(value) => setFilter(value as typeof filter)} />
        )}
        <div className={listStyles.count}>
          <strong role="status">
            {filter === 'all' ? `${selectedTotal} bài` : `${selectedDrills.length} trên ${selectedTotal} bài`}
          </strong>
        </div>
      </section>
      <h2 className={styles.blockTitle}>{selectedSkill.label}</h2>
      <p className={styles.note}>{selectedSkill.lede}</p>
      {selectedDrills.length ? (
        <PracticeList
          label={`Bài luyện: ${selectedSkill.label}`}
          titleLabel="Tên bài"
          columns={[{ key: 'level', label: 'Bậc', width: '110px' }]}
          lastLabel={historyUnavailable ? undefined : HISTORY_COLUMN}
          rows={selectedDrills.map((drill) => drillRow(drill, historyUnavailable))}
        />
      ) : (
        <NoMatch title="Không có bài nào ở trạng thái này." body="Chọn trạng thái hoặc dạng câu hỏi khác." onClear={() => setFilter('all')} />
      )}
    </>
  );
}

function Skills({ accountKey }: { accountKey: string | null }) {
  const page = useListeningSkills(accountKey);
  let body;
  if (page.state.status === 'loading') body = <ListLoading title="Đang tải danh sách bài luyện" />;
  else if (page.state.status === 'error') body = <ListError title="Chưa tải được danh sách bài luyện." onRetry={page.retry} />;
  else if (!page.drills.length) body = <PageState kind="empty" title="Chưa có bài luyện nào" body="Bài luyện mới sẽ hiện ở đây khi có." />;
  else body = <Drills page={page} />;
  return (
    <PracticeListFrame
      title="Luyện theo dạng câu hỏi"
      lede="Tập riêng từng dạng câu hỏi IELTS Listening. Nộp xong có điểm ngay và nghe lại được đúng đoạn bạn làm sai."
      parents={[{ label: 'Listening', href: '/listening' }]}
      path="/listening/skills"
      links={[{ label: 'Xem thống kê Listening', href: '/listening/analytics' }]}
    >
      {body}
    </PracticeListFrame>
  );
}

export function ListeningSkillsV2() {
  const { accountKey, key } = useListeningAccount();
  return <Skills accountKey={accountKey} key={key} />;
}
