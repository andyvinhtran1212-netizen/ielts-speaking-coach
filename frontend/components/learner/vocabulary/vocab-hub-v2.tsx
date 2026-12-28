'use client';

// v2 of /vocabulary/hub (sheet TuVungHocVien, frame 1): one page read from top
// to bottom instead of four tabs. Old `?view=` links open the page at their
// block. Every number comes from the same reads as the old page; the open
// library by topic is still read only when the learner asks for it.
import { useEffect, useState, type ReactNode } from 'react';

import {
  useTopicLibrary, useVocabularyHub, weakVocabLookupHref,
} from '@/app/(authed-vocabulary-hub)/vocabulary/hub/vocabulary-hub-behavior';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { StatCard, StatCardGrid } from '@/components/ui/stat-card';
import { modeLabels, type VocabSet } from '@/components/vocabulary-workspace';

import {
  FilterSelect, ListError, ListLoading, PracticeList, PracticeListFrame, type PracticeListRow,
} from '../practice-list/practice-list';
import own from './vocab-hub-v2.module.css';
import { VocabSection } from './vocab-section';
import styles from './vocabulary-v2.module.css';

type Hub = ReturnType<typeof useVocabularyHub>;

const SAVED_DUE_HREF = '/vocabulary/flashcards/study?stack=auto:due';
const setHref = (id: string) => `/vocabulary/sets/${id}`;
const studyHref = (id: string) => `/vocabulary/study/${id}`;

function Block({ id, children }: { id: string; children: ReactNode }) {
  return <div id={id} className={own.block}>{children}</div>;
}

function audience(hub: Hub, set: VocabSet): string {
  return set.library ? 'Thư viện chung' : hub.names(set.course_ids, set.cohort_ids).join(', ') || 'Lớp của bạn';
}

function progressOf(set: VocabSet): string {
  const familiar = set.progress?.filter((item) => item.familiar).length ?? 0;
  const recalled = set.progress?.filter((item) => item.recall_correct > 0).length ?? 0;
  if (!familiar && !recalled) return 'Chưa học';
  return [familiar ? `${familiar} tự đánh giá nhớ` : null, recalled ? `${recalled} trả lời đúng` : null].filter(Boolean).join(' · ');
}

/** No class and nothing to open: the class block would only tell a learner without a class about "your class". */
function hasNoClassBlock({ data, catalog }: Hub): boolean {
  return Boolean(data && !catalog.error && data.cohorts.length === 0 && data.sets.length === 0);
}

function Due({ hub }: { hub: Hub }) {
  const { catalog, data, dueSets, dueCount, dueStatus, retryPersonal } = hub;
  const rows: PracticeListRow[] = [
    ...dueSets.map((set) => ({
      key: set.id,
      title: set.title,
      sub: audience(hub, set),
      status: null,
      facts: { due: `${set.due_count} từ đến hạn` },
      action: { label: 'Ôn từ', href: setHref(set.id) },
    })),
    ...(dueCount > 0 ? [{
      key: 'saved',
      title: 'Sổ từ của bạn',
      sub: 'Từ bạn tự lưu',
      status: null,
      facts: { due: `${dueCount} từ đến hạn` },
      action: { label: 'Ôn từ', href: SAVED_DUE_HREF },
    }] : []),
  ];
  const loading = (!data && !catalog.error) || dueStatus === 'loading';
  const failed = Boolean(catalog.error) || dueStatus === 'error';
  return (
    <VocabSection title="Ôn hôm nay" note="Từ bạn nhớ sẽ giãn lịch ôn ra; từ chưa nhớ quay lại sớm hơn.">
      {rows.length ? (
        <PracticeList
          label="Từ đến hạn ôn"
          titleLabel="Ở đâu"
          columns={[{ key: 'due', label: 'Đến hạn', width: '150px' }]}
          rows={rows}
        />
      ) : null}
      {loading ? <p role="status" className={styles.text}>Đang tải lịch ôn…</p> : null}
      {!loading && !failed && !rows.length ? (
        <p className={styles.text}>Hôm nay không còn từ nào đến hạn ôn. Bạn có thể học từ mới trong {hasNoClassBlock(hub) ? 'Thư viện từ' : 'bộ từ'} bên dưới.</p>
      ) : null}
      {catalog.error ? (
        <p className={styles.text}>Chưa biết từ đến hạn trong bộ từ của lớp vì danh sách bộ từ chưa tải được.</p>
      ) : null}
      {dueStatus === 'error' ? (
        <Notice kind="warning" live="status" title="Chưa tải được lịch ôn của sổ từ." action={<Button variant="secondary" onClick={retryPersonal}>Thử lại</Button>}>
          Từ và tiến độ của bạn vẫn còn nguyên.
        </Notice>
      ) : null}
    </VocabSection>
  );
}

function Sets({ hub }: { hub: Hub }) {
  const { catalog, data, sets, course, setCourse, noAssignedSets, flags } = hub;
  return (
    <VocabSection title="Bộ từ của lớp" count={data && data.sets.length ? `${sets.length} bộ` : undefined}>
      {catalog.error ? <ListError title="Chưa tải được bộ từ của lớp." onRetry={catalog.retry} /> : null}
      {!data && !catalog.error ? <ListLoading title="Đang tải bộ từ của lớp" /> : null}
      {noAssignedSets ? (
        <PageState
          kind="empty"
          title="Lớp của bạn chưa có bộ từ nào"
          body={flags.flashcards
            ? 'Bộ từ mới hiện ở đây ngay khi giáo viên giao. Trong lúc chờ, bạn có thể tra từ theo chủ đề và học thẻ.'
            : 'Bộ từ mới hiện ở đây ngay khi giáo viên giao. Trong lúc chờ, bạn có thể tra từ theo chủ đề và kỳ thi.'}
          action={<Button variant="secondary" href="/vocabulary/exam">Mở từ vựng luyện thi</Button>}
        />
      ) : null}
      {data && data.sets.length ? (
        <>
          {data.courses.length > 1 ? (
            <FilterSelect
              label="Khoá học"
              value={course}
              options={[{ value: '', label: 'Tất cả bộ được giao' }, ...data.courses.map((item) => ({ value: item.id, label: item.name }))]}
              onChange={setCourse}
            />
          ) : null}
          {sets.length ? (
            <PracticeList
              label="Bộ từ của lớp"
              titleLabel="Bộ từ"
              columns={[
                { key: 'audience', label: 'Dành cho', width: '170px' },
                { key: 'words', label: 'Số từ', width: '80px' },
                { key: 'progress', label: 'Tiến độ của bạn', width: '230px' },
              ]}
              rows={sets.map((set) => ({
                key: set.id,
                title: set.title,
                sub: set.description || null,
                status: null,
                facts: { audience: audience(hub, set), words: `${set.card_ids.length} từ`, progress: progressOf(set) },
                action: { label: 'Mở bộ từ', href: setHref(set.id) },
              }))}
            />
          ) : <p className={styles.text}>Khoá này chưa có bộ từ nào.</p>}
        </>
      ) : null}
    </VocabSection>
  );
}

function Personal({ hub }: { hub: Hub }) {
  const { stats, statsError, flags, retryPersonal } = hub;
  const value = (count: number | null | undefined) => (count === undefined ? 'Chưa có' : count === null ? '—' : count);
  return (
    <VocabSection title="Sổ từ và luyện tập của bạn">
      {statsError ? (
        <Notice kind="warning" live="status" title="Chưa tải được số liệu từ vựng của bạn." action={<Button variant="secondary" onClick={retryPersonal}>Thử lại</Button>}>
          Từ đã lưu vẫn còn nguyên.
        </Notice>
      ) : (
        <StatCardGrid>
          <StatCard label="Từ đã lưu" value={value(stats?.saved)} state={stats ? 'ready' : 'loading'} />
          <StatCard label="Từ đạt kiểm tra nhanh" value={value(stats?.recalled)} state={stats ? 'ready' : 'loading'} />
          <StatCard label="Phiên kiểm tra nhanh" value={value(stats?.quizzes)} state={stats ? 'ready' : 'loading'} />
        </StatCardGrid>
      )}
      <div className={styles.actions}>
        {flags.flashcards ? <Button variant="secondary" href="/vocabulary/flashcards">Mở sổ từ</Button> : null}
        <Button variant="secondary" href="/vocabulary/practice">Kiểm tra nhanh theo chủ đề</Button>
        {flags.d1 ? <Button variant="secondary" href="/vocabulary/fill-in">Điền từ vào câu</Button> : null}
        {flags.curated ? <Button variant="secondary" href="/vocabulary/learn">Học từ có chủ đích</Button> : null}
        <Button variant="secondary" href="/quiz/progress?skill_area=vocab">Lịch sử kiểm tra nhanh</Button>
      </div>
    </VocabSection>
  );
}

function Weak({ hub }: { hub: Hub }) {
  const { weakVocab, retryPersonal } = hub;
  if (weakVocab.status === 'loading' || (weakVocab.status === 'ready' && !weakVocab.items.length)) return null;
  return (
    <VocabSection title="Từ nên ôn thêm" note="Chọn theo các lỗi từ vựng đã ghi nhận trong bài làm của bạn.">
      {weakVocab.status === 'error' ? (
        <Notice kind="warning" live="status" action={<Button variant="secondary" onClick={retryPersonal}>Thử lại</Button>}>
          Chưa tải được danh sách từ nên ôn thêm.
        </Notice>
      ) : (
        <PracticeList
          label="Từ nên ôn thêm"
          titleLabel="Từ"
          columns={[{ key: 'level', label: 'Trình độ', width: '110px' }, { key: 'count', label: 'Đã ghi nhận', width: '120px' }]}
          rows={weakVocab.items.slice(0, 6).map((item) => {
            const href = weakVocabLookupHref(item);
            return {
              key: item.kpId,
              title: item.title,
              status: null,
              facts: { level: item.level || null, count: item.evidenceCount ? `${item.evidenceCount} lần` : null },
              action: href ? { label: 'Tra từ', href } : null,
            };
          })}
        />
      )}
    </VocabSection>
  );
}

function sessionResult(session: NonNullable<NonNullable<Hub['data']>['sessions']>[number]): string {
  if (!session.completed) return `Đang học · ${session.answered} trên ${session.total}`;
  if (session.mode === 'flashcards') return `Đã đánh giá ${session.answered} thẻ`;
  return session.correct == null ? 'Đã xong' : `Đúng ${session.correct} trên ${session.total} câu`;
}

function Sessions({ hub }: { hub: Hub }) {
  const sessions = hub.data?.sessions ?? [];
  if (!sessions.length) return null;
  return (
    <VocabSection title="Phiên học gần đây">
      <PracticeList
        label="Phiên học gần đây"
        titleLabel="Bộ từ"
        columns={[{ key: 'mode', label: 'Cách học', width: '190px' }, { key: 'result', label: 'Kết quả', width: '190px' }]}
        rows={sessions.map((session) => ({
          key: session.id,
          title: session.title,
          status: session.completed ? null : 'doing' as const,
          facts: { mode: modeLabels[session.mode], result: sessionResult(session) },
          action: { label: session.completed ? 'Xem lại' : 'Tiếp tục', href: studyHref(session.id) },
        }))}
      />
    </VocabSection>
  );
}

function Topics({ flashcards }: { flashcards: boolean }) {
  const { error, retry, loaded, groups } = useTopicLibrary();
  if (error) return <ListError title="Chưa tải được các chủ đề." onRetry={retry} />;
  if (!loaded) return <ListLoading title="Đang tải các chủ đề" />;
  if (!groups.length) return <p className={styles.text}>Chưa có chủ đề nào.</p>;
  return (
    <PracticeList
      label="Thư viện từ theo chủ đề"
      titleLabel="Chủ đề"
      columns={[{ key: 'words', label: 'Số từ', width: '90px' }]}
      actionLabel="Mở"
      actionWidth="290px"
      rows={groups.map((group) => {
        const slug = encodeURIComponent(group.slug);
        return {
          key: group.slug,
          title: group.title,
          status: null,
          facts: { words: `${group.count} từ` },
          actions: [
            { label: 'Tra từ', href: `/vocabulary?cat=${slug}` },
            ...(flashcards ? [{ label: 'Lật thẻ', href: `/vocabulary/flashcards/study?stack=wiki:${slug}` }] : []),
            ...(group.topic ? [{ label: 'Kiểm tra nhanh', href: `/quiz?skill_area=vocab&topic_id=${encodeURIComponent(group.topic)}` }] : []),
          ],
        };
      })}
    />
  );
}

const BLOCK_OF = { today: null, sets: 'bo-tu', review: 'on-hom-nay', lookup: 'thu-vien' } as const;

function HubPage() {
  const hub = useVocabularyHub();
  const { view, data, catalog, resumable, flags } = hub;
  const [topicsOpen, setTopicsOpen] = useState(view === 'lookup');
  const settled = Boolean(data || catalog.error);
  useEffect(() => { if (view === 'lookup') setTopicsOpen(true); }, [view]);
  // An old tab link lands on its block once the class sets above it have their height.
  useEffect(() => {
    const block = BLOCK_OF[view];
    if (settled && block) document.getElementById(block)?.scrollIntoView?.();
  }, [settled, view]);
  return (
    <div className={styles.sections}>
      {resumable ? (
        <VocabSection title="Phiên đang dở">
          <div className={own.resume}>
            <p className={styles.text}>
              <strong>{resumable.title}</strong> · {modeLabels[resumable.mode]} · đã làm {resumable.answered} trên {resumable.total}
            </p>
            <Button href={studyHref(resumable.id)}>Tiếp tục học</Button>
          </div>
        </VocabSection>
      ) : null}
      <Block id="on-hom-nay"><Due hub={hub} /></Block>
      {hasNoClassBlock(hub) ? null : <Block id="bo-tu"><Sets hub={hub} /></Block>}
      <Personal hub={hub} />
      <Weak hub={hub} />
      <Sessions hub={hub} />
      <Block id="thu-vien">
        <VocabSection title="Thư viện từ" note="Đọc nghĩa, phát âm và ví dụ trước khi luyện tập.">
          <div className={styles.actions}>
            <Button variant="secondary" href="/vocabulary">Tra một từ</Button>
            <Button variant="secondary" href="/vocabulary/exam">Từ vựng luyện thi: AWL, TOEIC, THPT</Button>
            {topicsOpen ? null : <Button variant="secondary" onClick={() => setTopicsOpen(true)}>Xem theo chủ đề</Button>}
          </div>
          {topicsOpen ? <Topics flashcards={flags.flashcards} /> : null}
        </VocabSection>
      </Block>
    </div>
  );
}

export function VocabHubV2({ accountId }: { accountId: string }) {
  return (
    <PracticeListFrame
      title="Từ vựng"
      lede="Ôn từ đến hạn, học bộ từ giáo viên chuẩn bị cho lớp và ôn từ bạn tự lưu."
      parents={[]}
      path="/vocabulary/hub"
      links={[{ label: 'Tra một từ ở Thư viện', href: '/vocabulary' }]}
    >
      <HubPage key={accountId} />
    </PracticeListFrame>
  );
}
