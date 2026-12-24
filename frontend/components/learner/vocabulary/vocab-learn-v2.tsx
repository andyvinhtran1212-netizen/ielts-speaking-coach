'use client';

// v2 of /vocabulary/learn (sheet TuVungHocVien): what is due first, then what
// the learner's own Speaking mistakes suggest, then new lessons and pathways.
import {
  curatedUnitHref,
  type Pathway, type TodayPayload, type UnitSummary,
} from '@/app/(authed-vocab-curated)/vocabulary/learn/vocab-curated-home';
import { Button } from '@/components/ui/button';
import { PageState } from '@/components/ui/page-state';
import { getCurrentUser } from '@/lib/auth-api';
import { getBrowserJson } from '@/lib/browser-api';
import { vocabDimensionReviewReason } from '@/lib/learning-labels.mjs';

import {
  ListError, ListLoading, PracticeList, PracticeListFrame, type PracticeListRow,
} from '../practice-list/practice-list';
import { useListLoad } from '../practice-list/use-list-load';
import { VOCABULARY_PARENT, VocabSection } from './vocab-section';
import styles from './vocabulary-v2.module.css';

const FIRST_UNITS = 4;

type Learn = { locked: true } | { locked: false; today: TodayPayload; pathways: Pathway[] };

async function readLearn(signal: AbortSignal): Promise<Learn> {
  const me = await getCurrentUser(signal);
  if (me?.vocab_curated_enabled !== true) return { locked: true };
  // The API contract leaves these bodies untyped; the page's own shapes stay.
  const [today, pathways] = await Promise.all([
    getBrowserJson('/api/me/vocabulary/today', undefined, signal) as Promise<TodayPayload>,
    getBrowserJson('/api/vocabulary/pathways', undefined, signal) as Promise<{ pathways?: Pathway[] }>,
  ]);
  return { locked: false, today: today || {}, pathways: Array.isArray(pathways?.pathways) ? pathways.pathways : [] };
}

function unitRow(key: string, unit: UnitSummary, { action, reason, recommendationId }: {
  action: string;
  reason?: string;
  recommendationId?: string;
}): PracticeListRow {
  return {
    key,
    title: unit.title_vi || unit.display_headword,
    sub: reason || unit.learning_goal_vi,
    status: null,
    facts: { level: unit.target_level, minutes: unit.estimated_minutes ? `${unit.estimated_minutes} phút` : null },
    action: { label: action, href: curatedUnitHref(unit, recommendationId) },
  };
}

function UnitList({ label, rows }: { label: string; rows: PracticeListRow[] }) {
  return (
    <PracticeList
      label={label}
      titleLabel="Bài học"
      columns={[{ key: 'level', label: 'Trình độ', width: '110px' }, { key: 'minutes', label: 'Thời lượng', width: '110px' }]}
      rows={rows}
    />
  );
}

function PathwayUnits({ units, start }: { units: Pathway['units']; start: number }) {
  return (
    <ol start={start} className={styles.pathUnits}>
      {units.map((item) => (
        <li key={item.unit.id}><a href={curatedUnitHref(item.unit)}>{item.unit.display_headword}</a></li>
      ))}
    </ol>
  );
}

function Ready({ today, pathways }: { today: TodayPayload; pathways: Pathway[] }) {
  const due = today.due || [];
  const recommendations = today.recommendations || [];
  const discover = today.discover || [];
  return (
    <div className={styles.sections}>
      {due.length ? (
        <VocabSection title="Đến hạn ôn" count={`${due.length} mục`}>
          <UnitList
            label="Bài học đến hạn ôn"
            rows={due.map((item, index) => unitRow(`${item.unit.id}:${item.dimension}:${index}`, item.unit, {
              action: 'Ôn lại', reason: vocabDimensionReviewReason(item.dimension),
            }))}
          />
        </VocabSection>
      ) : null}
      {recommendations.length ? (
        <VocabSection
          title="Gợi ý từ bài nói của bạn"
          count={`${recommendations.length} đề xuất`}
          note="Chọn theo lỗi có thật trong các bài Speaking bạn đã làm."
        >
          <UnitList
            label="Bài học gợi ý từ bài nói"
            rows={recommendations.map((item) => unitRow(item.id, item.unit, {
              action: 'Học bài', reason: item.reason_vi, recommendationId: item.id,
            }))}
          />
        </VocabSection>
      ) : null}
      <VocabSection title="Bài học mới">
        {discover.length ? (
          <UnitList label="Bài học mới" rows={discover.map((unit) => unitRow(unit.id, unit, { action: 'Học bài' }))} />
        ) : (
          <p className={styles.text}>Bạn đã học hết các bài đang mở. Bài cần ôn sẽ hiện ở đây khi đến hạn.</p>
        )}
      </VocabSection>
      {pathways.length ? (
        <VocabSection title="Lộ trình theo vấn đề">
          <div className={styles.paths}>
            {pathways.map((path) => (
              <article key={path.id} className={styles.path}>
                <h3 className={styles.pathTitle}>{path.title_vi}</h3>
                <p className={styles.note}>{path.target_level} · {path.units.length} bài</p>
                <p className={styles.text}>{path.description_vi}</p>
                <PathwayUnits units={path.units.slice(0, FIRST_UNITS)} start={1} />
                {path.units.length > FIRST_UNITS ? (
                  <details className={styles.details}>
                    <summary>Xem {path.units.length - FIRST_UNITS} bài còn lại</summary>
                    <PathwayUnits units={path.units.slice(FIRST_UNITS)} start={FIRST_UNITS + 1} />
                  </details>
                ) : null}
              </article>
            ))}
          </div>
        </VocabSection>
      ) : null}
    </div>
  );
}

export function VocabLearnV2({ accountId }: { accountId: string }) {
  const { state, retry } = useListLoad(accountId, readLearn);
  return (
    <PracticeListFrame
      title="Học từ có chủ đích"
      lede="Mỗi bài dạy một nghĩa, một cấu trúc và một tình huống nói cụ thể, nhắm vào lỗi học viên Việt Nam hay gặp."
      parents={[VOCABULARY_PARENT]}
      path="/vocabulary/learn"
      links={[{ label: 'Tra một từ ở Thư viện', href: '/vocabulary' }]}
    >
      {state.status === 'loading' ? <ListLoading title="Đang tải các bài học từ vựng" /> : null}
      {state.status === 'error' ? <ListError title="Chưa tải được các bài học từ vựng." onRetry={retry} /> : null}
      {state.status === 'ready' && state.data.locked ? (
        <PageState
          kind="locked"
          label="Chưa mở"
          title="Chưa mở cho tài khoản này"
          body="Học từ có chủ đích đang được thử với một nhóm nhỏ học viên."
          action={<Button variant="secondary" href={VOCABULARY_PARENT.href}>Về Từ vựng</Button>}
        />
      ) : null}
      {state.status === 'ready' && !state.data.locked ? <Ready today={state.data.today} pathways={state.data.pathways} /> : null}
    </PracticeListFrame>
  );
}
