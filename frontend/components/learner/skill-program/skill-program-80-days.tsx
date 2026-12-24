'use client';

import { useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';

import { DayWorkspace } from '@/app/(authed-listening)/listening/ielts/80-days/[day]/source-day';
import { liveHref } from '@/components/ui/shell/learner-sections';
import {
  sourceCollectionContext,
  sourceCollectionHref,
  sourceDayHref,
  type ListeningSourceCollectionWire,
  type ListeningSourceDayWire,
} from '@/lib/listening-source-collection-api';
import {
  PREVIEW_WEEK1_DAYS,
  SKILL_PROGRAM_STAGES,
  normalize80DaysCollection,
  sourceGroupFromStage,
  stageFromSourceGroup,
  type SkillProgramStage,
} from '@/lib/skill-program-v2-model.mjs';
import { useListeningSource } from '@/lib/use-listening-source';

import styles from './skill-program-v2.module.css';

const ACCOUNT_HREF = liveHref({ href: '/account', today: null });
const ACTIVATE_HREF = liveHref({ href: '/activate', today: null });
const LIBRARY_HREF = liveHref({ href: '/library', today: null });
// PROGRAM-80-COURSE-LINK-1 (D-327): null while /courses is not public yet.
const COURSES_HREF = liveHref({ href: '/courses', today: null });

function UnownedPreview() {
  return (
    <>
      <header>
        <p className={styles.eyebrow}>Chưa có trong khoá của bạn</p>
        <h1 className={styles.title}>Chương trình 80 ngày</h1>
        <p className={styles.subtitle}>
          Đi qua bốn chặng: bài nghe ngắn, luyện kỹ năng, từ vựng theo chủ đề và đề mô phỏng.
        </p>
      </header>
      <section className={styles.previewGate} aria-label="Xem trước chương trình 80 ngày">
        <div>
          <p className={styles.eyebrow}>Chưa có trong khoá của bạn</p>
          <h2 className={styles.todayTitle}>Chương trình 80 ngày có trong Khoá Listening for IELTS.</h2>
          <p className={styles.subtitle}>
            Khoá bạn đang học không gồm chương trình này. Nếu bạn học lớp offline, hãy hỏi giáo viên xem lớp có được mở chương trình này không.
          </p>
          <div className={styles.todayActions}>
            {ACCOUNT_HREF ? <a className={styles.primaryBtn} href={ACCOUNT_HREF}>Xem khoá trong Tài khoản</a> : null}
            {COURSES_HREF ? <a className={styles.secondaryBtn} href={COURSES_HREF}>Xem các khoá học online</a> : null}
            {ACTIVATE_HREF ? <a className={styles.secondaryBtn} href={ACTIVATE_HREF}>Nhập mã kích hoạt</a> : null}
            {LIBRARY_HREF ? <a className={styles.secondaryBtn} href={LIBRARY_HREF}>Đọc thư viện miễn phí</a> : null}
          </div>
        </div>
        <div>
          <p className={styles.eyebrow}>Xem trước · Tuần 1</p>
          <ol className={styles.previewGrid}>
            {PREVIEW_WEEK1_DAYS.map((item) => (
              <li key={item.day} className={styles.previewTile}>
                <strong style={{ display: 'block', marginBottom: 4 }}>Day {item.day}</strong>
                <span lang="en">{item.title}</span>
              </li>
            ))}
          </ol>
        </div>
      </section>
    </>
  );
}

export function SkillProgram80Days() {
  const { state, retry } = useListeningSource<ListeningSourceCollectionWire>('/api/listening/source-collections/80-days');
  const searchParams = useSearchParams();
  const context = sourceCollectionContext(searchParams);
  const [stage, setStage] = useState<SkillProgramStage>(() => stageFromSourceGroup(context.group));
  const [query, setQuery] = useState(context.query);
  const [openWeeks, setOpenWeeks] = useState<Record<number, boolean>>({});

  useEffect(() => {
    setStage(stageFromSourceGroup(context.group));
    setQuery(context.query);
  }, [context.group, context.query]);

  if (state.status === 'loading') {
    return (
      <>
        <h1 className={styles.title}>Chương trình 80 ngày</h1>
        <div className={styles.noticeBox} role="status">Đang tải lịch 80 ngày…</div>
      </>
    );
  }

  if (state.status === 'error') {
    if (state.code === 403) return <UnownedPreview />;
    return (
      <>
        <h1 className={styles.title}>Chương trình 80 ngày</h1>
        <div className={`${styles.noticeBox} ${styles.noticeError}`} role="alert">
          <p style={{ marginTop: 0 }}>
            {state.code === 404
              ? 'Bộ nội dung chưa được xuất bản hoặc hiện không còn khả dụng.'
              : 'Chưa tải được chương trình 80 ngày. Hãy thử lại.'}
          </p>
          <button type="button" className={styles.primaryBtn} onClick={retry}>Thử lại</button>
        </div>
      </>
    );
  }

  const activeGroup = sourceGroupFromStage(stage);
  const effectiveContext = { group: activeGroup, query };
  const model = normalize80DaysCollection(state.data, {
    stage,
    openWeeks,
    context: effectiveContext,
  });

  const handleStageChange = (nextStage: SkillProgramStage) => {
    setStage(nextStage);
    if (typeof window !== 'undefined') {
      window.history.replaceState(null, '', sourceCollectionHref({ group: sourceGroupFromStage(nextStage), query }));
    }
  };

  const handleQueryChange = (nextQuery: string) => {
    setQuery(nextQuery);
    if (typeof window !== 'undefined') {
      window.history.replaceState(null, '', sourceCollectionHref({ group: activeGroup, query: nextQuery }));
    }
  };

  return (
    <>
      <div className={styles.heroSplit}>
        <div>
          <h1 className={styles.title}>Chương trình 80 ngày</h1>
          <p className={styles.subtitle}>
            Mỗi ngày một buổi nghe khoảng 20–30 phút, đi qua bốn chặng: bài nghe ngắn, luyện kỹ năng, từ vựng theo chủ đề, rồi đề mô phỏng. Ngày nào cũng mở sẵn; bạn đi theo thứ tự hoặc chọn ngày mình cần.
          </p>
          <p className={styles.note}>Nộp xong bạn xem ngay đáp án tham khảo và lời giải để tự đối chiếu. Trang không tự chấm đúng/sai, không tính lượt chấm AI, không quy ra band.</p>
        </div>
        {model.todayCard ? (
          <aside className={styles.todayCard} aria-label="Bài gợi ý hôm nay">
            <p className={styles.eyebrow}>Hôm nay: Day {model.todayCard.day}</p>
            <p lang={model.todayCard.lang} className={styles.todayTitle}>{model.todayCard.title}</p>
            <p className={styles.todayMeta}>
              Chặng {model.todayCard.stageLabel} · {model.todayCard.meta}
            </p>
            <div className={styles.todayActions}>
              {model.todayCard.href ? (
                <a className={styles.primaryBtn} href={model.todayCard.href}>
                  {model.todayCard.rawStatus === 'open' ? `Làm tiếp Day ${model.todayCard.day}` : `Mở Day ${model.todayCard.day}`}
                </a>
              ) : null}
              <a className={styles.textLink} href="#lich-theo-tuan">Xem lịch theo tuần ›</a>
            </div>
          </aside>
        ) : null}
      </div>

      {model.partialData ? (
        <div className={styles.noticeBox} role="status">
          Tiến độ hiện chưa tải đầy đủ. Nội dung bên dưới vẫn là bản đã xuất bản.
        </div>
      ) : null}

      <section className={styles.section} aria-labelledby="h-prog">
        <div className={styles.sectionHeader}>
          <h2 id="h-prog" className={styles.sectionTitle}>Bạn đã đi tới đâu</h2>
          <span className={styles.note}>Cập nhật khi bạn nộp một phần</span>
        </div>
        <p className={styles.countSummary}>
          <strong>{model.counts.done}</strong> ngày đã xong · <strong>{model.counts.open}</strong> ngày đã mở nhưng chưa xong · <strong>{model.counts.remaining + model.counts.res}</strong> ngày còn lại
        </p>
        <div
          className={styles.strip}
          role="img"
          aria-label={`80 ô theo thứ tự ngày: ${model.counts.done} đã xong, ${model.counts.open} còn dở`}
        >
          {model.days.map((d) => (
            <span
              key={d.day}
              className={styles.stripCell}
              data-status={d.status}
              title={`Day ${d.day} · ${d.title} · ${d.stateLabel}`}
            />
          ))}
        </div>
        <div className={styles.stripAxis} aria-hidden="true">
          <span>Day 1–50 · Bài nghe ngắn</span>
          <span>51–60 · Kỹ năng</span>
          <span>61–70 · Từ vựng</span>
          <span>71–80 · Đề mô phỏng</span>
        </div>
        <div className={styles.legend}>
          <span className={styles.legendItem}><span className={styles.legendSwatch} data-status="done" />Đã xong</span>
          <span className={styles.legendItem}><span className={styles.legendSwatch} data-status="today" />Hôm nay</span>
          <span className={styles.legendItem}><span className={styles.legendSwatch} data-status="open" />Còn dở: đã mở, chưa xong</span>
          <span className={styles.legendItem}><span className={styles.legendSwatch} data-status="new" />Chưa mở</span>
          <span className={styles.legendItem}><span className={styles.legendSwatch} data-status="res" />Chỉ có tài liệu</span>
        </div>
        {model.incompleteDays.length ? (
          <div className={styles.incompleteBar}>
            <strong>Còn dở:</strong>
            {model.incompleteDays.map((item) => (
              <span key={item.day}>
                {item.href ? (
                  <a className={styles.incompleteLink} href={item.href}>
                    Day {item.day} · {item.title}
                  </a>
                ) : (
                  <span>Day {item.day} · {item.title}</span>
                )}{' '}
                <span className={styles.note}>({item.meta})</span>
              </span>
            ))}
          </div>
        ) : null}
      </section>

      <section id="lich-theo-tuan" className={styles.section} aria-labelledby="h-cal">
        <div className={styles.sectionHeader}>
          <h2 id="h-cal" className={styles.sectionTitle}>Lịch theo tuần</h2>
          <span className={styles.note}>Tuần đã xong hết được gập lại</span>
        </div>
        <div className={styles.controlsRow}>
          <div className={styles.stageTabs} role="group" aria-label="Lọc theo chặng">
            {SKILL_PROGRAM_STAGES.map((item) => (
              <button
                key={item.key}
                type="button"
                className={styles.stageTab}
                aria-pressed={stage === item.key}
                onClick={() => handleStageChange(item.key)}
              >
                {item.label}
              </button>
            ))}
          </div>
          <label className={styles.searchField}>
            Tìm ngày
            <input
              type="search"
              className={styles.searchInput}
              value={query}
              onChange={(event) => handleQueryChange(event.target.value)}
              placeholder="Số ngày hoặc tên bài"
            />
          </label>
        </div>

        {model.weeks.length === 0 ? (
          <div className={styles.noticeBox} role="status">Không có ngày học khớp với tìm kiếm.</div>
        ) : null}

        {model.weeks.map((week) => (
          <div key={week.week} className={styles.weekRow}>
            {!week.isOpen ? (
              <div className={styles.weekCollapsed}>
                <span className={styles.weekLabel}>{week.label}</span>
                <span className={styles.note}>{week.range}{week.summary ? ` · ${week.summary}` : ''}</span>
                <button
                  type="button"
                  className={styles.textLink}
                  aria-expanded={false}
                  onClick={() => setOpenWeeks((prev) => ({ ...prev, [week.week]: true }))}
                >
                  Mở tuần ›
                </button>
              </div>
            ) : (
              <div className={styles.weekExpanded}>
                <div>
                  <p className={styles.weekLabel}>{week.label}</p>
                  <p className={styles.note}>{week.range}</p>
                  {week.canFold ? (
                    <button
                      type="button"
                      className={styles.textLink}
                      aria-expanded={true}
                      onClick={() => setOpenWeeks((prev) => ({ ...prev, [week.week]: false }))}
                    >
                      ‹ Gập tuần
                    </button>
                  ) : null}
                </div>
                <ol className={styles.weekGrid}>
                  {week.days.map((d) => (
                    <li key={d.day} className={styles.dayCellWrap}>
                      {d.visible && d.href ? (
                        <a className={styles.dayCard} data-status={d.status} href={d.href} aria-label={d.ariaLabel}>
                          <span className={styles.dayCardTop}>
                            <strong>Day {d.day}</strong>
                            <span className={styles.dayState}>{d.stateLabel}</span>
                          </span>
                          <span lang={d.lang} className={styles.dayCardTitle}>{d.title}</span>
                          <span className={styles.dayCardMeta}>{d.meta}</span>
                        </a>
                      ) : (
                        <span className={styles.dayCardHidden}>Day {d.day}</span>
                      )}
                    </li>
                  ))}
                </ol>
              </div>
            )}
          </div>
        ))}
      </section>

      <section className={styles.section} aria-labelledby="h-miss">
        <div className={styles.explainGrid}>
          <div>
            <h2 id="h-miss" className={styles.explainTitle}>Lỡ một ngày thì sao?</h2>
            <p className={styles.subtitle}>
              Không sao. Các ngày không khoá theo lịch và không mất đi. “Hôm nay” luôn là ngày ngay sau ngày xa nhất bạn đã làm xong; ngày bạn bỏ qua nằm ở dòng “Còn dở” để làm bù khi tiện. Không đếm chuỗi ngày liên tiếp.
            </p>
          </div>
          <div>
            <h2 className={styles.explainTitle}>Một ngày được tính là xong khi nào?</h2>
            <p className={styles.subtitle}>
              Khi bạn nộp đủ các phần có câu hỏi của ngày đó. Bạn tự đối chiếu với đáp án, nên không cần đúng hết để được tính là xong.
            </p>
          </div>
        </div>
      </section>
    </>
  );
}

export function SkillProgram80Day({ day }: { day: number }) {
  const context = sourceCollectionContext(useSearchParams());
  const { state, retry } = useListeningSource<ListeningSourceDayWire>(`/api/listening/source-collections/80-days/days/${day}`);

  return (
    <>
      <link rel="stylesheet" href="/css/listening-source-collection.css" />
      <div className={styles.dayNavRow} style={{ marginTop: 0, paddingTop: 0, borderTop: 0, marginBottom: 16 }}>
        <a className={styles.textLink} href={sourceCollectionHref(context)}>← Về lịch 80 ngày</a>
        <nav aria-label="Chuyển ngày" style={{ display: 'flex', gap: 10 }}>
          {day > 1 ? <a className={styles.secondaryBtn} href={sourceDayHref(day - 1, context)}>‹ Day {day - 1}</a> : null}
          {day < 80 ? <a className={styles.secondaryBtn} href={sourceDayHref(day + 1, context)}>Day {day + 1} ›</a> : null}
        </nav>
      </div>

      {state.status === 'loading' ? (
        <div className={styles.noticeBox} role="status">Đang tải Day {day}…</div>
      ) : state.status === 'error' ? (
        <div className={`${styles.noticeBox} ${styles.noticeError}`} role="alert">
          <p style={{ marginTop: 0 }}>
            {state.code === 403
              ? 'Chương trình 80 ngày chưa có trong khoá của bạn.'
              : state.code === 404
                ? `Day ${day} chưa được xuất bản hoặc không còn khả dụng.`
                : `Chưa tải được Day ${day}. Hãy thử lại.`}
          </p>
          <div className={styles.todayActions}>
            {state.code === 403 ? (
              <>
                <a className={styles.primaryBtn} href="/listening/ielts/80-days">Xem lịch xem trước 80 ngày</a>
                {COURSES_HREF ? <a className={styles.secondaryBtn} href={COURSES_HREF}>Xem các khoá học online</a> : null}
              </>
            ) : (
              <button type="button" className={styles.primaryBtn} onClick={retry}>Thử lại</button>
            )}
          </div>
        </div>
      ) : (
        <div className={styles.embedWrap}>
          <DayWorkspace key={`${day}:${state.data.manifest_sha256}`} data={state.data} />
        </div>
      )}
    </>
  );
}
