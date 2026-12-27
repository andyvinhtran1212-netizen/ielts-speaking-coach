'use client';

// v2 of /vocabulary/exam (sheet TuVungHocVien, "Danh sách từ học thuật AWL và
// từ luyện thi khác"): one ruled list per exam family.
import { normalizeFamilies } from '@/app/(authed-vocab-exam)/vocabulary/exam/vocab-exam-behavior';
import { Button } from '@/components/ui/button';
import { PageState } from '@/components/ui/page-state';
import { getBrowserJson } from '@/lib/browser-api';

import { ListError, ListLoading, PracticeList, PracticeListFrame } from '../practice-list/practice-list';
import { useListLoad } from '../practice-list/use-list-load';
import { VOCABULARY_PARENT, VocabSection } from './vocab-section';
import styles from './vocabulary-v2.module.css';

export function VocabExamV2({ accountId }: { accountId: string }) {
  const { state, retry } = useListLoad(accountId, async (signal) => normalizeFamilies(
    await getBrowserJson('/api/vocabulary/exam', undefined, signal),
  ));
  return (
    <PracticeListFrame
      title="Từ vựng luyện thi"
      lede="Danh sách từ theo kỳ thi, học bằng cách lật thẻ. Các danh sách này tách riêng khỏi bộ từ của lớp và sổ từ của bạn."
      parents={[VOCABULARY_PARENT]}
      path="/vocabulary/exam"
    >
      {state.status === 'loading' ? <ListLoading title="Đang tải danh sách từ luyện thi" /> : null}
      {state.status === 'error' ? <ListError title="Chưa tải được danh sách từ luyện thi." onRetry={retry} /> : null}
      {state.status === 'ready' && !state.data.length ? (
        <PageState
          kind="empty"
          title="Chưa có danh sách từ luyện thi nào"
          body="Danh sách mới sẽ hiện ở đây khi được phát hành."
          action={<Button variant="secondary" href={VOCABULARY_PARENT.href}>Về Từ vựng</Button>}
        />
      ) : null}
      {state.status === 'ready' && state.data.length ? (
        <div className={styles.sections}>
          {state.data.map((family) => (
            <VocabSection key={family.key} title={family.title}>
              <PracticeList
                label={family.title}
                titleLabel="Danh sách"
                columns={[{ key: 'count', label: 'Số từ', width: '110px' }]}
                rows={family.lists.map((list) => ({
                  key: list.slug,
                  title: list.title,
                  sub: list.description,
                  status: null,
                  facts: { count: `${list.count} từ` },
                  action: {
                    label: 'Lật thẻ',
                    href: `/vocabulary/flashcards/study?stack=examlist:${encodeURIComponent(list.slug)}`,
                  },
                }))}
              />
            </VocabSection>
          ))}
        </div>
      ) : null}
    </PracticeListFrame>
  );
}
