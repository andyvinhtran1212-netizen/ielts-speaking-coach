'use client';

// v2 of /listening/general and /listening/ielts (sheet ChuongTrinhKyNang): the
// lessons of one programme, and for IELTS the other ways to practise. Data,
// filter and scroll position come from the old page's own hook.
import {
  FILTERS,
  lessonState,
  openIeltsModes,
  useListeningAccount,
  useProgrammeLibrary,
  type Lesson,
} from '@/app/(authed-listening)/listening/programme-library';
import {
  FilterChoices, ListError, ListLoading, NoMatch, PracticeList, PracticeListFrame, type PracticeListRow,
} from '@/components/learner/practice-list/practice-list';
import listStyles from '@/components/learner/practice-list/practice-list.module.css';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { listeningLessonHref } from '@/lib/listening-library-context.mjs';
import { SOURCE_COLLECTION_PATH } from '@/lib/listening-source-collection-api';

import styles from './listening-programme-v2.module.css';

const PROGRAMMES = {
  general: {
    programmeId: 'general-listening-practice',
    path: '/listening/general',
    title: 'Listening tổng quát',
    lede: 'Bài học theo tình huống và mục tiêu nghe cụ thể. Kết quả để bạn tự đối chiếu, không quy đổi CEFR hay trình độ.',
    showIeltsModes: false,
  },
  ielts: {
    programmeId: 'ielts-listening-practice',
    path: '/listening/ielts',
    title: 'IELTS Listening Practice',
    lede: 'Nghe, trả lời và đối chiếu từng câu. Đây là bài luyện, không tính band IELTS.',
    showIeltsModes: true,
  },
} as const;

const MODE_LEADS: Record<string, string> = {
  practice: 'Phản hồi từng câu.',
  drill: 'Chấm điểm bài luyện theo dạng câu hỏi.',
  mini: 'Một phần của đề, có điểm và band ước tính.',
  full: 'Bốn phần, có điểm và band ước tính.',
};

const STATE_LABELS = { new: 'Chưa bắt đầu', in_progress: 'Đang học', completed: 'Đã hoàn thành' } as const;
const ROW_STATUS = { new: 'todo', in_progress: 'doing', completed: 'done' } as const;

type Library = ReturnType<typeof useProgrammeLibrary>;

function lessonRow(lesson: Lesson, library: Library): PracticeListRow {
  const state = lessonState(lesson);
  return {
    key: lesson.id,
    title: lesson.title,
    sub: [lesson.sequence > 0 ? `Bài ${lesson.sequence}` : '', lesson.instructions || lesson.outcomes[0] || ''].filter(Boolean).join(' · ') || null,
    facts: { forms: `${lesson.completed} trên ${lesson.formCount} bài nghe` },
    status: ROW_STATUS[state],
    last: {
      title: STATE_LABELS[state],
      detail: lesson.independentCompleted > 0 ? `${lesson.independentCompleted} bài tự làm, không mở đối chiếu` : null,
    },
    action: { label: 'Mở bài', href: listeningLessonHref(library.programmePath, lesson.id, { filter: library.filter }) },
  };
}

function IeltsModes({ overview, retry }: { overview: Library['overview']; retry: () => void }) {
  const known = overview.status === 'ready';
  return (
    <section className={styles.block} aria-labelledby="ielts-modes">
      <h2 id="ielts-modes" className={styles.blockTitle}>Cách luyện khác</h2>
      {overview.status === 'error' || (known && overview.sourceAvailable === null) ? (
        <Notice
          kind="warning"
          live="status"
          className={listStyles.notice}
          action={<Button variant="secondary" size="sm" onClick={retry}>Thử lại</Button>}
        >
          {known ? 'Chưa kiểm tra được chương trình 80 ngày.' : 'Chưa tải được số bài. Bạn vẫn mở được các mục dưới đây.'}
        </Notice>
      ) : null}
      <ul className={styles.cards}>
        {known && overview.sourceAvailable ? (
          <li>
            <a className={styles.card} href={SOURCE_COLLECTION_PATH}>
              <span className={styles.cardTitle}>Chương trình 80 ngày</span>
              <span className={styles.cardMeta}>Mỗi ngày một buổi: bài nghe ngắn, kỹ năng, từ vựng, đề mô phỏng.</span>
            </a>
          </li>
        ) : null}
        {openIeltsModes(overview).map((mode) => (
          <li key={mode.key}>
            <a className={styles.card} href={mode.href}>
              <span className={styles.cardTitle}>{mode.title}</span>
              <span className={styles.cardMeta}>{MODE_LEADS[mode.key]}{known ? ` ${overview.counts[mode.key]} bài.` : ''}</span>
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

function LessonList({ library }: { library: Library }) {
  const { state, filter, setFilter, visible, retry } = library;
  if (state.status === 'loading') return <ListLoading title="Đang tải bài học" />;
  if (state.status === 'error') return <ListError title="Chưa tải được bài học." onRetry={retry} />;
  if (!state.lessons.length) return <PageState kind="empty" title="Chưa có bài học nào" body="Bài học mới sẽ hiện ở đây khi được phát hành." />;
  return (
    <>
      {state.partial ? (
        <Notice kind="warning" live="status" className={listStyles.notice}>Tiến độ có thể chưa đầy đủ. Bạn vẫn mở được bài học.</Notice>
      ) : null}
      <section aria-label="Bộ lọc" className={listStyles.filters}>
        <FilterChoices
          joined
          label="Trạng thái"
          value={filter}
          options={FILTERS.map(([value, label]) => ({ value, label }))}
          onChange={(value) => setFilter(value as typeof filter)}
        />
        <div className={listStyles.count}><strong role="status">{visible.length} bài học</strong></div>
      </section>
      {visible.length ? (
        <PracticeList
          label="Danh sách bài học"
          titleLabel="Bài học"
          columns={[{ key: 'forms', label: 'Đã nộp', width: '150px' }]}
          lastLabel="Trạng thái"
          rows={visible.map((lesson) => lessonRow(lesson, library))}
        />
      ) : (
        <NoMatch title="Không có bài học nào ở trạng thái này." body="Chọn trạng thái khác để xem tiếp." onClear={() => setFilter('all')} />
      )}
    </>
  );
}

function Library({ programme, accountKey }: { programme: keyof typeof PROGRAMMES; accountKey: string | null }) {
  const { programmeId, path, title, lede, showIeltsModes } = PROGRAMMES[programme];
  const library = useProgrammeLibrary({ programmeId, showIeltsModes, accountKey });
  return (
    <PracticeListFrame title={title} lede={lede} parents={[{ label: 'Listening', href: '/listening' }]} path={path}>
      {showIeltsModes ? <IeltsModes overview={library.overview} retry={library.retry} /> : null}
      {showIeltsModes ? <h2 className={styles.blockTitle}>Bài học</h2> : null}
      <LessonList library={library} />
    </PracticeListFrame>
  );
}

export function ListeningLibraryV2({ programme }: { programme: keyof typeof PROGRAMMES }) {
  const { accountKey, key } = useListeningAccount();
  return <Library programme={programme} accountKey={accountKey} key={key} />;
}
