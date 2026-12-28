'use client';

// PUBLICSITE-0059 T04 — the catalogue body of `/courses`.
//
// Data truth: the server passes the guest catalogue; a signed-in visitor's own
// `viewer` states come from one browser read with the session (never cached).
// That read is tied to the account: sign-in, sign-out and A → B start over,
// and an answer for an earlier viewer is dropped. When it fails the page says
// so and keeps the guest rows; it never guesses a personal state.
//
// Every field that is null is left out (FR-004: no "0", "XXX" or empty box);
// course names come from the data only (FR-028).

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { OpenAlertListProvider, OpenAlertToggle } from '@/components/courses/open-alert-toggle';
import { Button, ChoiceGroup, Notice } from '@/components/ui';
import { liveHref } from '@/components/ui/shell/learner-sections';
import { useAuth } from '@/lib/auth/auth-provider';
import { fetchCatalogForViewer } from '@/lib/commerce-client';
import {
  ORDERS_PAUSED_MESSAGE,
  catalogCounts,
  courseRowLabel,
  courseRowState,
  formatViDate,
  formatVnd,
} from '@/lib/commerce-model.mjs';
import type { CourseItem } from '@/lib/commerce-types';
import { COURSE_ACCESS_ACTIONS, accessActionLabel } from '@/lib/course-access-labels.mjs';
import { openAlertViewerKey } from '@/lib/open-alert-model.mjs';
import { coursesHref } from '@/lib/public-commerce.mjs';

import styles from './courses.module.css';

/** Where "Vào học" goes once `/course` is live, with `/home` fallback. */
const LEARN_HREF = liveHref({ href: '/course', today: '/home' }) ?? '/home';
const LIBRARY_HREF = liveHref({ href: '/library', today: null });
const HELP_HREF = liveHref({ href: '/help', today: null });
const CONTACT_HREF = liveHref({ href: '/contact', today: null });
const ACTIVATE_PATH = '/activate';

type ViewerRead =
  | { accountId: string; status: 'loading' | 'error' }
  | { accountId: string; status: 'ready'; items: CourseItem[] };
type RowState = ReturnType<typeof courseRowState>;

function courseHref(slug: string): string {
  return coursesHref(slug) ?? '/';
}

function levelText(item: CourseItem): string | null {
  if (item.level_from && item.level_to) return `${item.level_from} → ${item.level_to}`;
  return item.level_from ?? item.level_to ?? null;
}

function facts(item: CourseItem): string[] {
  const out: string[] = [];
  if (typeof item.lesson_count === 'number' && item.lesson_count > 0) out.push(`${item.lesson_count} bài học`);
  if (typeof item.access_days === 'number' && item.access_days > 0) out.push(`Truy cập ${item.access_days} ngày`);
  if (item.ai_credits > 0) out.push(`${item.ai_credits} lượt chấm AI`);
  return out;
}

/** The learning row with the latest expiry gets the one primary "Vào học" (FR-005). */
function primaryLearningSlug(items: CourseItem[]): string | null {
  let best: CourseItem | null = null;
  for (const item of items) {
    if (courseRowState(item) !== 'learning') continue;
    const days = item.viewer?.days_left ?? -Infinity;
    if (!best || days > (best.viewer?.days_left ?? -Infinity)) best = item;
  }
  return best?.slug ?? null;
}

function StateBadge({ item, ordersOpen }: { item: CourseItem; ordersOpen?: boolean | null }) {
  const state = courseRowState(item);
  return <span className={styles.badge} data-state={state}>{courseRowLabel(item, { ordersOpen })}</span>;
}

function RowActions({
  item, state, primary, ordersOpen,
}: {
  item: CourseItem;
  state: RowState;
  primary: boolean;
  ordersOpen?: boolean | null;
}) {
  const view = (
    <a className={styles.viewLink} href={courseHref(item.slug)}>
      Xem khoá <span aria-hidden="true">›</span>
    </a>
  );
  if (state === 'learning') {
    return (
      <div className={styles.actions}>
        <Button href={LEARN_HREF} variant={primary ? 'primary' : 'secondary'}>{COURSE_ACCESS_ACTIONS.continue}</Button>
        {view}
      </div>
    );
  }
  if (state === 'expired') {
    // "Đăng ký lại" only while the course takes enrolments; otherwise the
    // button would lead to a page with nothing to sign up for (CR #2623, D-269).
    if (item.status !== 'open' || ordersOpen === false) return <div className={styles.actions}>{view}</div>;
    return (
      <div className={styles.actions}>
        <Button href={courseHref(item.slug)} variant="secondary">{accessActionLabel('expired')}</Button>
      </div>
    );
  }
  if (state === 'upcoming') {
    return (
      <div className={styles.actions}>
        {view}
        <div className={styles.alert}><OpenAlertToggle slug={item.slug} variant="card" /></div>
      </div>
    );
  }
  const hasOpenOrder = item.viewer?.state === 'open_order' && Boolean(item.viewer.open_order_code);
  if (state === 'open' && ordersOpen === false && !hasOpenOrder) {
    return (
      <div className={styles.actions}>
        {view}
        {CONTACT_HREF ? <a className={styles.viewLink} href={CONTACT_HREF}>Liên hệ</a> : null}
      </div>
    );
  }
  return <div className={styles.actions}>{view}</div>;
}

function CourseRow({ item, primary, ordersOpen }: { item: CourseItem; primary: boolean; ordersOpen?: boolean | null }) {
  const state = courseRowState(item);
  const level = levelText(item);
  const list = facts(item);
  const opensOn = state === 'upcoming' ? formatViDate(item.expected_open_on) : null;
  const fee = state === 'open' ? formatVnd(item.tuition_vnd) : null;
  const hasOpenOrder = item.viewer?.state === 'open_order' && Boolean(item.viewer.open_order_code);
  const ordersPaused = state === 'open' && ordersOpen === false && !hasOpenOrder;
  return (
    <li className={styles.row} data-row-state={state}>
      <div className={styles.rowMain}>
        <StateBadge item={item} ordersOpen={ordersOpen} />
        <h3 className={styles.rowTitle}><a href={courseHref(item.slug)}>{item.title}</a></h3>
        {item.summary ? <p className={styles.summary}>{item.summary}</p> : null}
        {item.author?.name ? <p className={styles.meta}>Người soạn và giảng: {item.author.name}</p> : null}
        {level ? <p className={styles.meta}>Trình độ {level}</p> : null}
        {list.length ? <p className={styles.meta}>{list.join(' · ')}</p> : null}
      </div>
      <div className={styles.rowSide}>
        {fee ? <p className={styles.fee}>{fee}</p> : null}
        {state === 'upcoming' ? <p className={styles.meta}>Học phí công bố khi mở đăng ký</p> : null}
        {opensOn ? <p className={styles.meta}>Dự kiến mở: {opensOn}</p> : null}
        {ordersPaused ? <p className={styles.meta}>{ORDERS_PAUSED_MESSAGE}</p> : null}
        <RowActions item={item} state={state} primary={primary} ordersOpen={ordersOpen} />
      </div>
    </li>
  );
}

type CompareRow = {
  label: string;
  cell: (item: CourseItem, ordersOpen?: boolean | null) => string | null;
  always?: boolean;
};

const COMPARE_ROWS: CompareRow[] = [
  { label: 'Trình độ đầu vào', cell: (i) => i.level_from },
  { label: 'Mục tiêu', cell: (i) => i.level_to },
  { label: 'Số bài học', cell: (i) => (typeof i.lesson_count === 'number' && i.lesson_count > 0 ? `${i.lesson_count} bài` : null) },
  {
    label: 'Bài học thử',
    always: true,
    cell: (i) => (courseRowState({ status: i.status, viewer: null }) === 'upcoming' ? 'Khi mở đăng ký' : 'Có ở trang khoá'),
  },
  { label: 'Thời hạn truy cập', cell: (i) => (typeof i.access_days === 'number' && i.access_days > 0 ? `${i.access_days} ngày` : null) },
  { label: 'Lượt chấm AI', cell: (i) => (i.ai_credits > 0 ? `${i.ai_credits} lượt` : null) },
  {
    // The table is the general, guest-level view of every course: the fee
    // follows `status` only, while a row in the list hides it for a course the
    // viewer is already learning (FR-005).
    label: 'Học phí',
    always: true,
    cell: (i) => (i.status === 'open' ? formatVnd(i.tuition_vnd) : 'Công bố khi mở đăng ký'),
  },
  { label: 'Trạng thái', always: true, cell: (i, ordersOpen) => courseRowLabel(i, { ordersOpen }) },
];

function CompareTable({ items, ordersOpen }: { items: CourseItem[]; ordersOpen?: boolean | null }) {
  const rows = COMPARE_ROWS.filter((row) => row.always || items.some((item) => row.cell(item, ordersOpen)));
  return (
    <section className={styles.section} aria-labelledby="so-sanh">
      <h2 id="so-sanh">So sánh các khoá</h2>
      <p className={styles.sectionText}>Cùng thông tin như danh sách trên, xếp theo cột để đọc ngang.</p>
      <div className={styles.tableWrap} tabIndex={0} role="region" aria-labelledby="so-sanh">
        <table className={styles.table}>
          <thead>
            <tr>
              <td />
              {items.map((item) => <th key={item.slug} scope="col">{item.short_title || item.title}</th>)}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.label}>
                <th scope="row">{row.label}</th>
                {items.map((item) => <td key={item.slug}>{row.cell(item, ordersOpen) ?? 'Chưa công bố'}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** Short learner-need labels keyed by course slug for the `/courses` chooser (D-100). */
const NEED_LABELS: Record<string, string> = {
  'ngu-phap-nen-tang': 'Hổng ngữ pháp, viết câu hay sai',
  'vocabulary-skills-ideas-for-ielts': 'Thiếu từ và ý khi nói, viết',
  'listening-for-ielts': 'Nghe IELTS hay sót ý',
  'reading-for-ielts': 'Đọc IELTS không kịp giờ',
  'writing-for-ielts': 'Viết Task 1, Task 2 chưa lên band',
  'speaking-for-ielts': 'Nói chưa trôi, thiếu ý',
};

/** FR-006: runs in the browser only, no API call, nothing stored, first answer chosen. */
function CourseChooser({ items }: { items: CourseItem[] }) {
  const options = useMemo(
    () => items.flatMap((item) => {
      const needLabel = NEED_LABELS[item.slug];
      const fallback = typeof item.summary === 'string' && item.summary.trim() ? item.summary.trim() : null;
      const label = needLabel ?? fallback;
      return label ? [{ value: item.slug, label }] : [];
    }),
    [items],
  );
  const [chosen, setChosen] = useState<string | null>(null);
  if (options.length < 2) return null;
  const value = chosen && options.some((o) => o.value === chosen) ? chosen : options[0].value;
  const course = items.find((item) => item.slug === value);
  if (!course) return null;
  const upcoming = courseRowState(course) === 'upcoming';
  const level = levelText(course);
  return (
    <section className={styles.section} aria-labelledby="chon-khoa">
      <h2 id="chon-khoa">Chưa biết bắt đầu từ khoá nào?</h2>
      <p className={styles.sectionText}>
        Chọn điều bạn đang cần nhất. Đây là gợi ý theo mô tả, không phải bài kiểm tra; các khoá không có thứ tự bắt
        buộc, cần nhiều kỹ năng thì đăng ký nhiều khoá và học song song.
      </p>
      <div className={styles.chooser}>
        <ChoiceGroup mode="single" legend="Bạn đang cần" options={options} value={value} onChange={setChosen} />
        <div className={styles.suggestion} aria-live="polite">
          <p className={styles.eyebrow}>Gợi ý cho bạn</p>
          <p className={styles.suggestionTitle}>{course.title}</p>
          {level ? <p className={styles.meta}>Trình độ {level}</p> : null}
          {course.summary ? <p className={styles.summary}>{course.summary}</p> : null}
          {upcoming ? (
            <p>
              {course.status === 'closed' ? 'Khoá này đang tạm đóng đăng ký.' : 'Khoá này sắp mở.'} Trong lúc chờ, bạn có thể ôn bằng Thư viện miễn phí, hoặc bấm "Báo cho tôi khi mở" ở
              trang khoá.
            </p>
          ) : (
            <p>Xem trang khoá để học thử bài đầu. Cần thêm kỹ năng khác thì xem khoá đó; các khoá học song song được.</p>
          )}
          <div className={styles.actions}>
            <a className={styles.viewLink} href={courseHref(course.slug)}>Xem khoá <span aria-hidden="true">›</span></a>
            {upcoming ? <a className={styles.viewLink} href="/library">Vào Thư viện</a> : null}
          </div>
        </div>
      </div>
    </section>
  );
}

export function CourseCatalog({
  initialItems,
  ordersOpen = null,
}: {
  initialItems: CourseItem[];
  ordersOpen?: boolean | null;
}) {
  const { status, user } = useAuth();
  const signedIn = status === 'signed-in';
  const accountId = signedIn ? user?.id ?? null : null;
  const [viewerRead, setViewerRead] = useState<ViewerRead | null>(null);
  const generation = useRef(0);

  const loadViewer = useCallback((id: string, gen: number) => {
    setViewerRead({ accountId: id, status: 'loading' });
    const onError = () => {
      if (gen === generation.current) setViewerRead({ accountId: id, status: 'error' });
    };
    fetchCatalogForViewer().then(
      (data) => {
        if (gen !== generation.current) return;
        setViewerRead({ accountId: id, status: 'ready', items: data.items });
      },
      onError,
    );
  }, []);

  useEffect(() => {
    const gen = ++generation.current;
    if (accountId) loadViewer(accountId, gen);
    else setViewerRead(null);
    return () => { generation.current += 1; };
  }, [accountId, initialItems, loadViewer]);

  // Never render the previous viewer's result, even before the effect runs.
  const ownRead = viewerRead?.accountId === accountId ? viewerRead : null;
  const items = ownRead?.status === 'ready' ? ownRead.items : initialItems;
  const isLoading = accountId !== null && (!ownRead || ownRead.status === 'loading');
  const counts = catalogCounts(items);
  const primary = primaryLearningSlug(items);
  const activateHref = signedIn ? liveHref({ href: ACTIVATE_PATH, today: null }) : '/login';
  const activateLabel = signedIn ? 'Nhập mã' : 'Đăng nhập để nhập mã';

  if (!items.length) {
    return (
      <section className={styles.section} aria-labelledby="courses-empty-message">
        <p id="courses-empty-message" className={styles.sectionText}>Chưa có khoá học nào được công bố.</p>
        {LIBRARY_HREF || HELP_HREF ? (
          <div className={styles.emptyActions}>
            {LIBRARY_HREF ? <Button variant="secondary" href={LIBRARY_HREF}>Đọc Thư viện</Button> : null}
            {HELP_HREF ? <Button variant="secondary" href={HELP_HREF}>Trợ giúp</Button> : null}
          </div>
        ) : null}
      </section>
    );
  }

  return (
    // One "Báo cho tôi khi mở" list read for every "Sắp mở" card (OPEN-ALERTS-ONE-READ-1).
    <OpenAlertListProvider viewerKey={openAlertViewerKey(status, user?.id)} signedIn={signedIn}>
      {ownRead?.status === 'error' ? (
        <Notice
          kind="warning"
          live="alert"
          action={<Button variant="secondary" onClick={() => loadViewer(ownRead.accountId, generation.current)}>Thử lại</Button>}
        >
          Chưa tải được trạng thái khoá học của bạn. Danh sách dưới đây là thông tin chung.
        </Notice>
      ) : null}

      <section className={styles.section} aria-labelledby="danh-sach">
        <div className={styles.listHead}>
          <h2 id="danh-sach">Danh sách khoá</h2>
          <p className={styles.count}>
            {[
              counts.open && `${counts.open} ${ordersOpen === false ? 'khoá tạm dừng nhận đơn' : 'khoá đang mở đăng ký'}`,
              counts.upcoming && `${counts.upcoming} khoá sắp mở`,
              counts.closed && `${counts.closed} khoá tạm đóng đăng ký`,
            ].filter(Boolean).join(' · ')}
          </p>
        </div>
        {activateHref ? (
          <aside className={styles.activate} aria-label="Mã kích hoạt">
            <p>Có mã kích hoạt từ lớp?</p>
            <a href={activateHref}>{activateLabel}</a>
          </aside>
        ) : null}
        <ol className={styles.list} aria-busy={isLoading || undefined}>
          {items.map((item) => <CourseRow key={item.slug} item={item} primary={item.slug === primary} ordersOpen={ordersOpen} />)}
        </ol>
      </section>

      <CompareTable items={items} ordersOpen={ordersOpen} />
      <CourseChooser items={items} />
    </OpenAlertListProvider>
  );
}
