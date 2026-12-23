'use client';

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useSearchParams } from 'next/navigation';

import { useAdminProfile } from '@/components/admin-access-gate';
import { AdminV2Header, AdminV2Page, Button, Notice, adminV2MessageOf, adminV2Styles } from '@/components/admin/v2';
import { ExamWorkflowSteps } from '@/components/admin/exam-workflow-steps';
import { cx } from '@/components/ui/cx';
import type { ApiGetJson } from '@/lib/openapi-contract';
import {
  filterMockExams,
  mockReviewEligible,
  mockReviewEligibilityUnknown,
  mockSectionLabel,
  mockExamStage,
  mockTestsExamForTab,
  mockTestsFrame,
  mockTestsHref,
  mockTestsStageForTab,
  mockTestsTab,
  normalizeMockExamList,
} from '@/lib/admin-mock-tests-model.mjs';

import styles from './admin-mock-tests.module.css';

type Exam = {
  id: string;
  code: string;
  title: string;
  status: string;
  isOpen: boolean;
  activeSection: string;
  examMode: string;
  reviewEligible: boolean | null;
};
type Tab = 'manage' | 'live' | 'review' | 'writing';
type Stage = 'all' | 'draft' | 'live' | 'closed' | 'archived';
type AdminMockExamListWire = ApiGetJson<'/admin/mock-exams'>;

const TABS: { id: Tab; label: string; description: string; needsExam: boolean; legacy: boolean }[] = [
  { id: 'manage', label: 'Quản lý & giao đề', description: 'Soạn, phát hành, gán lớp', needsExam: false, legacy: false },
  { id: 'live', label: 'Phòng thi live', description: 'Mở phòng, thu bài', needsExam: true, legacy: false },
  { id: 'review', label: 'Nhận & chấm bài', description: 'Nhận hồ sơ, chốt band', needsExam: true, legacy: false },
  { id: 'writing', label: 'Chấm Writing', description: 'Hàng chờ chấm nháp', needsExam: false, legacy: false },
];
const STAGES: { id: Stage; label: string }[] = [
  { id: 'all', label: 'Tất cả' },
  { id: 'draft', label: 'Nháp' },
  { id: 'live', label: 'Đang thi' },
  { id: 'closed', label: 'Đã đóng' },
  { id: 'archived', label: 'Lưu trữ' },
];
const STAGE_PILL: Record<string, string> = { live: adminV2Styles.pillOk, closed: adminV2Styles.pillWarn };
const STAGE_LABEL: Record<string, string> = { draft: 'Nháp', live: 'Đang thi', closed: 'Đã đóng', archived: 'Lưu trữ' };
const FRAME_TITLE: Record<Tab, string> = {
  manage: 'Quản lý đề Mock Test',
  live: 'Phòng thi Mock Test trực tiếp',
  review: 'Duyệt bài thi Mock Test',
  writing: 'Hàng chờ chấm Writing Mock Test',
};

export function AdminMockTests() {
  const profile = useAdminProfile();
  const params = useSearchParams();
  const initialTab = useMemo(() => mockTestsTab(params?.get('tab')) as Tab, [params]);
  const requestedExam = params?.get('exam_id')?.trim() || '';
  const [tab, setTab] = useState<Tab>(initialTab);
  const [frameEpoch, setFrameEpoch] = useState(0);
  const [stage, setStage] = useState<Stage>('all');
  const [query, setQuery] = useState('');
  const [exams, setExams] = useState<Exam[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const accountRef = useRef(profile.id);
  const requestRef = useRef(0);
  const loadingRef = useRef(false);
  const reloadRef = useRef<() => void>(() => {});
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  accountRef.current = profile.id;

  useEffect(() => {
    setTab(initialTab);
    setStage(mockTestsStageForTab(initialTab) as Stage);
    setSelectedId((current) => mockTestsExamForTab(exams, initialTab, current, requestedExam));
  }, [initialTab]); // URL navigation owns the task scope; the list loader admits the requested exam later.

  useEffect(() => {
    let dead = false;
    const account = profile.id;
    setExams([]);
    setSelectedId('');
    setError(null);
    setNotice(null);

    const load = async (silent = false) => {
      if (loadingRef.current) return;
      loadingRef.current = true;
      const request = ++requestRef.current;
      if (!silent) setLoading(true);
      try {
        const normalized = normalizeMockExamList(await window.api.get<AdminMockExamListWire>('/admin/mock-exams'));
        if (dead || accountRef.current !== account || request !== requestRef.current) return;
        if (!normalized) throw new Error('Danh sách đề thi sai contract.');
        setExams(normalized.rows);
        const currentUrl = new URL(window.location.href);
        const activeTask = mockTestsTab(currentUrl.searchParams.get('tab')) as Tab;
        const activeRequestedExam = currentUrl.searchParams.get('exam_id')?.trim() || '';
        setSelectedId((current) => mockTestsExamForTab(normalized.rows, activeTask, current, activeRequestedExam));
        setNotice(normalized.malformedCount
          ? `${normalized.malformedCount} đề sai contract đã bị loại; danh sách có thể chưa đầy đủ.`
          : null);
        setError(null);
      } catch (caught) {
        if (!dead && accountRef.current === account && request === requestRef.current) {
          setError(adminV2MessageOf(caught));
        }
      } finally {
        if (request === requestRef.current) loadingRef.current = false;
        if (!dead && accountRef.current === account && request === requestRef.current) setLoading(false);
      }
    };

    reloadRef.current = () => { void load(); };
    void load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load(true);
    }, 15_000);
    return () => {
      dead = true;
      window.clearInterval(timer);
      requestRef.current += 1;
      loadingRef.current = false;
    };
  }, [profile.id]);

  useEffect(() => {
    // Interactive navigation updates native history. Next's params can still
    // describe the entry URL when polling replaces the exam list.
    const currentRequestedExam = new URL(window.location.href).searchParams.get('exam_id')?.trim() || '';
    if (currentRequestedExam && exams.some((exam) => exam.id === currentRequestedExam)) setSelectedId(currentRequestedExam);
  }, [exams, requestedExam]);

  const shown = useMemo(() => {
    const staged = filterMockExams(exams, stage) as Exam[];
    const needle = query.trim().toLocaleLowerCase('vi');
    return needle ? staged.filter((exam) => `${exam.code} ${exam.title}`.toLocaleLowerCase('vi').includes(needle)) : staged;
  }, [exams, query, stage]);
  const counts = useMemo(() => ({
    draft: exams.filter((exam) => mockExamStage(exam) === 'draft').length,
    live: exams.filter((exam) => mockExamStage(exam) === 'live').length,
    closed: exams.filter((exam) => mockExamStage(exam) === 'closed').length,
  }), [exams]);
  const selected = exams.find((exam) => exam.id === selectedId) || null;
  const selectionHidden = Boolean(selected && !shown.some((exam) => exam.id === selected.id));
  const activeTab = TABS.find((item) => item.id === tab) || TABS[0];
  const liveDraftBlocked = tab === 'live' && Boolean(selected) && selected?.status !== 'published';
  const frame = liveDraftBlocked ? null : mockTestsFrame(tab, selectedId);
  const railVisible = tab !== 'writing';
  // Not read yet, or not readable: never say there is nothing.
  const listUnknown = !exams.length && (loading || Boolean(error));
  const noOpenRoom = tab === 'live' && !selected && counts.live === 0 && !listUnknown;
  const unknownReviewEligibility = exams.some(mockReviewEligibilityUnknown);
  const noActionableReview = !listUnknown && tab === 'review' && !selected && !unknownReviewEligibility && !exams.some(mockReviewEligible);

  useEffect(() => {
    const node = frameRef.current;
    const syncFrameTheme = () => {
      try {
        const theme = document.documentElement.getAttribute('data-theme') || 'light';
        node?.contentDocument?.documentElement.setAttribute('data-theme', theme);
      } catch { /* Same-origin rollback modules are expected; fail closed if that changes. */ }
    };
    const adoptStoredTheme = (event: StorageEvent) => {
      if (event.key !== 'av-theme') return;
      try {
        const theme = localStorage.getItem('av-theme');
        if (theme === 'light' || theme === 'dark') document.documentElement.setAttribute('data-theme', theme);
      } catch { /* Storage can be unavailable in hardened browser contexts. */ }
    };
    const observer = new MutationObserver(syncFrameTheme);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    node?.addEventListener('load', syncFrameTheme);
    window.addEventListener('storage', adoptStoredTheme);
    syncFrameTheme();
    return () => {
      observer.disconnect();
      node?.removeEventListener('load', syncFrameTheme);
      window.removeEventListener('storage', adoptStoredTheme);
    };
  }, [frame, frameEpoch]);

  useEffect(() => {
    if (tab !== 'review') return;
    const node = frameRef.current;
    if (!node) return;
    let resize: ResizeObserver | null = null;
    let pendingContent: MutationObserver | null = null;
    const observeReview = () => {
      resize?.disconnect(); pendingContent?.disconnect();
      try {
        const document = node.contentDocument;
        if (!document) return;
        const attach = () => {
          const main = document.querySelector<HTMLElement>('.mrr-shell');
          if (!main) return false;
          pendingContent?.disconnect();
          const syncHeight = () => {
            // Native review grows with its roster/detail; the outer page owns
            // vertical scrolling after the child admin gate has finished.
            node.style.height = `${Math.ceil(main.offsetTop + main.scrollHeight + 16)}px`;
          };
          resize = new ResizeObserver(syncHeight);
          resize.observe(main); syncHeight();
          return true;
        };
        if (!attach()) {
          pendingContent = new MutationObserver(attach);
          pendingContent.observe(document.documentElement, { childList: true, subtree: true });
        }
      } catch { /* Only same-origin native review content can be measured. */ }
    };
    node.addEventListener('load', observeReview); observeReview();
    return () => { resize?.disconnect(); pendingContent?.disconnect(); node.removeEventListener('load', observeReview); node.style.height = ''; };
  }, [frame, frameEpoch, tab]);

  const activateTab = (next: Tab) => {
    if (next === tab) setFrameEpoch((current) => current + 1);
    // A URL exam_id is an explicit deep link only while entering that URL.
    // Interactive tab changes must re-scope the current selection to the
    // destination task instead of carrying a closed exam into Live (or vice versa).
    const nextId = mockTestsExamForTab(exams, next, selectedId);
    setTab(next);
    setStage(mockTestsStageForTab(next) as Stage);
    setQuery('');
    setSelectedId(nextId);
    window.history.replaceState(window.history.state, '', mockTestsHref(next, nextId));
  };

  const selectExam = (id: string) => {
    setSelectedId(id);
    if (tab === 'live' || tab === 'review') window.history.replaceState(window.history.state, '', mockTestsHref(tab, id));
  };

  const onTabKey = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let target = -1;
    if (event.key === 'ArrowRight') target = (index + 1) % TABS.length;
    else if (event.key === 'ArrowLeft') target = (index - 1 + TABS.length) % TABS.length;
    else if (event.key === 'Home') target = 0;
    else if (event.key === 'End') target = TABS.length - 1;
    if (target < 0) return;
    event.preventDefault();
    document.getElementById(`mts-tab-${TABS[target].id}`)?.focus();
  };

  return (
    <AdminV2Page className={cx('mts-shell', styles.console)}>
      <AdminV2Header
        eyebrow="Vận hành khảo thí"
        title="Trung tâm vận hành Mock Test"
        subtitle="Một luồng xuyên suốt từ soạn và giao đề đến coi thi, thu bài, chấm nháp và trả kết quả."
        actions={<Button variant="secondary" href="/admin">Tổng quan Admin</Button>}
      />

      <section className={styles.stats} aria-label="Tổng quan đề thi">
        <div><span>Tổng số đề</span><strong>{listUnknown ? '—' : exams.length}</strong></div>
        <div><span>Đang soạn</span><strong>{listUnknown ? '—' : counts.draft}</strong></div>
        <div><span>Đang mở phòng</span><strong>{listUnknown ? '—' : counts.live}</strong></div>
        <div><span>Đã đóng</span><strong>{listUnknown ? '—' : counts.closed}</strong></div>
      </section>

      <ExamWorkflowSteps stage={tab} notes={{ '04': 'Quét thu & đối chiếu', '06': 'Công bố kết quả đã duyệt' }} />

      {error && (
        <Notice
          kind="error"
          title={exams.length ? 'Không làm mới được; đang giữ snapshot cũ.' : 'Không tải được danh sách đề.'}
          action={<Button size="sm" variant="secondary" onClick={() => reloadRef.current()}>Thử lại</Button>}
        >{error}</Notice>
      )}
      {notice && <Notice kind="warning">{notice}</Notice>}
      {tab === 'review' && unknownReviewEligibility && <Notice kind="warning" live="status">Trạng thái bài cần duyệt của một số đề chưa xác định. Bạn vẫn có thể chọn đề trong danh sách; hãy tải lại sau khi hệ thống cập nhật.</Notice>}

      <div className={`mts-cockpit${railVisible ? '' : ' is-wide'}`}>
        {railVisible && <aside className="mts-rail" aria-label="Danh sách đề thi">
          <div className="mts-rail__head">
            <div><h2>Đề thi</h2><small>{listUnknown ? '—' : `${shown.length}/${exams.length}`}</small></div>
            <span className="mts-live-dot" aria-label="Tự làm mới mỗi 15 giây">TRỰC TIẾP</span>
          </div>
          <div className="mts-filters" aria-label="Lọc trạng thái đề">
            {STAGES.map((item) => <button key={item.id} type="button" className={stage === item.id ? 'is-active' : ''} aria-pressed={stage === item.id} onClick={() => setStage(item.id)}>{item.label}</button>)}
          </div>
          <label className="mts-search"><span className={styles.hidden}>Tìm đề thi</span><input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Tìm mã hoặc tên đề…" /></label>
          {selectionHidden && <Notice kind="warning" live="status">Đề đang thao tác bị ẩn bởi bộ lọc. Chọn một đề đang hiển thị để đổi phạm vi.</Notice>}
          {loading && !exams.length
            ? <div className="mts-rail__state" role="status">Đang tải đề thi…</div>
            : !shown.length
              ? <div className="mts-rail__state">{exams.length ? 'Không có đề khớp bộ lọc.' : error ? 'Không tải được danh sách đề.' : 'Chưa có đề nào.'}</div>
              : <ul className="mts-list">{shown.map((exam) => {
                const examStage = mockExamStage(exam);
                const reviewNote = tab === 'review'
                  ? mockReviewEligibilityUnknown(exam) ? 'Chưa xác định bài cần duyệt' : mockReviewEligible(exam) ? 'Có bài cần duyệt' : 'Chưa có bài cần duyệt'
                  : mockSectionLabel(exam.activeSection);
                return <li key={exam.id}><button type="button" className={exam.id === selectedId ? 'is-active' : ''} aria-current={exam.id === selectedId ? 'true' : undefined} onClick={() => selectExam(exam.id)}><span className="mts-exam__top"><strong>{exam.code || 'Chưa có mã'}</strong><span className={cx('mts-stage', adminV2Styles.pill, STAGE_PILL[examStage])}>{STAGE_LABEL[examStage]}</span></span><span className="mts-exam__title">{exam.title || 'Chưa có tiêu đề'}</span><small>{exam.examMode === 'retake' ? 'Thi lại theo học viên' : 'Thi tuần tự theo lớp'} · {reviewNote}</small></button></li>;
              })}</ul>}
        </aside>}

        <section className="mts-panel" aria-labelledby={`mts-tab-${tab}`}>
          <nav className="mts-tabs" role="tablist" aria-label="Không gian Mock Test">
            {TABS.map((item, index) => <button key={item.id} id={`mts-tab-${item.id}`} type="button" role="tab" aria-selected={tab === item.id} aria-controls="mts-panel" tabIndex={tab === item.id ? 0 : -1} data-needs-exam={item.needsExam ? '' : undefined} onKeyDown={(event) => onTabKey(event, index)} onClick={() => activateTab(item.id)}><strong>{item.label}</strong><small>{item.description}</small></button>)}
          </nav>
          {activeTab.legacy && <div className="mts-migration-note" role="status"><span>MODULE ROLLBACK</span> Workspace điều phối đã là Next.js; module nghiệp vụ này vẫn chạy bản HTML trong batch hiện tại.</div>}
          {activeTab.needsExam && selected && <div className="mts-context"><span>Đang thao tác trên</span><strong>{selected.code || selected.id}</strong><span>{selected.title}</span></div>}
          <div id="mts-panel" className="mts-frame-wrap" role="tabpanel" aria-labelledby={`mts-tab-${tab}`} tabIndex={0}>
            {!frame
              ? <div className="mts-need-exam"><strong>{listUnknown ? (loading ? 'Đang tải đề thi…' : 'Không tải được danh sách đề.') : liveDraftBlocked ? 'Đề chưa được phát hành' : noOpenRoom ? 'Không có phòng thi đang mở' : noActionableReview ? 'Chưa có bài thi cần duyệt' : unknownReviewEligibility && tab === 'review' ? 'Chưa xác định bài thi cần duyệt' : 'Chưa chọn đề thi'}</strong><span>{listUnknown ? null : liveDraftBlocked ? 'Publish đề trong tab Quản lý trước khi mở phòng thi trực tiếp.' : noOpenRoom ? 'Mở một kỳ thi từ không gian Quản lý & giao đề, sau đó quay lại đây để điều hành.' : noActionableReview ? 'Khi có bài thi hoàn tất cần chấm hoặc trả kết quả, đề sẽ xuất hiện tại đây.' : unknownReviewEligibility && tab === 'review' ? 'Hãy chọn đề trong danh sách hoặc tải lại sau khi hệ thống cập nhật.' : `Chọn một đề ở danh sách bên trái để ${tab === 'live' ? 'mở phòng thi trực tiếp' : 'duyệt bài thi'}.`}</span>{(noOpenRoom || noActionableReview) && <Button onClick={() => activateTab('manage')}>Đến Quản lý & giao đề</Button>}</div>
              : <iframe ref={frameRef} key={`${frame}:${frameEpoch}`} className="mts-frame" src={frame} title={FRAME_TITLE[tab]} />}
          </div>
        </section>
      </div>
    </AdminV2Page>
  );
}
