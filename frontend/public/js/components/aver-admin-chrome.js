/**
 * frontend/js/components/aver-admin-chrome.js — canonical Aver Learning
 * admin chrome as a Shadow DOM Web Component (Sprint 12.1).
 *
 * Renders the canonical admin nav: top bar (back link + brand + ADMIN
 * badge + theme toggle + user email) + left sidebar with sectioned nav.
 *
 * Pattern reference: <aver-chrome> (Sprint 7.11). Shadow DOM, attribute
 * API, design-token-only styles, single source of truth.
 *
 * Usage:
 *
 *   <aver-admin-chrome active="writing"></aver-admin-chrome>
 *   <aver-admin-chrome active="writing" subsection="grade"></aver-admin-chrome>
 *
 *   <script type="module" src="/js/components/aver-admin-chrome.js"></script>
 *
 * Attributes:
 *   active="overview" | "speaking" | "writing" | "listening" | "vocab"
 *        | "grammar" | "students" | "users" | "enrollments" | "cohorts" | "access-codes"
 *        | "usage" | "error-logs" | "ai-models" | "qa-tools" | "system"
 *     Highlights the matching sidebar entry. Reactive via observedAttributes.
 *
 *   subsection="<page-slug>"
 *     Highlights a child entry under the active section (e.g. "grade"
 *     under writing). Optional.
 *
 * Phase B placeholders: 'cohorts', 'usage', 'system' render with a "Sắp
 * ra mắt" badge and the link still works (lands on a placeholder page).
 *
 * Persistence: sidebar collapse state stored under
 * 'av-admin-sidebar-collapsed' in localStorage. Default expanded on
 * desktop; mobile (<768px) overlays the sidebar above content and the
 * hamburger button is the only trigger.
 */

import { readCuratedAvailability } from '/js/curated-availability.js';
import { bindToggleButton } from '/js/theme-toggle.js';
import { installPerfResourceHints } from '/js/components/perf-hints.js';


// ── Constants ──────────────────────────────────────────────────────


const VALID_ACTIVE = [
  'overview', 'dashboard',
  'speaking', 'writing', 'listening', 'reading', 'vocab', 'grammar', 'mock-tests',
  'instructors',
  'students', 'users', 'enrollments', 'classes',
  'access-codes', 'usage', 'foot-traffic',
  'error-logs', 'feedback',
  'ai-models', 'qa-tools',
  'system',
];

// Sprint 12.8 graduated `system` (AI Usage + Alerts now LIVE).
// Sprint 17.2 graduated `usage`; Sprint 17.3 graduated `cohorts` (management UI now LIVE).
// No Phase-B placeholders remain.
const PHASE_B_SECTIONS = new Set([]);

const SIDEBAR_LS_KEY = 'av-admin-sidebar-collapsed';
const ADMIN_SURFACE_STYLES = '/css/aver-design/admin-surface.css';

const POLL_INTERVAL_MS = 50;
const POLL_MAX_TRIES = 60;

installPerfResourceHints();


// ── Shadow tree styles ─────────────────────────────────────────────


const STYLE = /* css */ `
:host {
  display: block;
  font-family: var(--av-font-sans);
  --admin-sidebar-w: 264px;
  --admin-sidebar-w-collapsed: 72px;
  --admin-header-h: 68px;
}

.skip-link {
  position: fixed; top: var(--av-space-2); left: var(--av-space-2); z-index: var(--av-z-toast);
  min-height: var(--av-control-min-height);
  display: inline-flex; align-items: center;
  padding: 0 var(--av-space-4); border-radius: var(--av-radius-md);
  color: var(--av-text-on-primary); background: var(--av-primary); font-weight: var(--av-fw-bold);
  transform: translateY(-160%); transition: transform var(--av-duration-fast) var(--av-easing-default);
}
.skip-link:focus { transform: translateY(0); }

*, *::before, *::after { box-sizing: border-box; }

*:focus-visible {
  outline: 2px solid var(--av-border-focus);
  outline-offset: 2px;
  box-shadow: var(--av-shadow-focus);
}

/* ── Theme toggle (mirrors aver-chrome) ───────────────────────── */
.av-theme-toggle .icon-sun  { display: none; }
.av-theme-toggle .icon-moon { display: block; }
:host-context([data-theme="dark"]) .av-theme-toggle .icon-sun  { display: block; }
:host-context([data-theme="dark"]) .av-theme-toggle .icon-moon { display: none; }
.av-theme-toggle svg {
  width: 18px;
  height: 18px;
  stroke-width: 2;
  fill: none;
  stroke: currentColor;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.av-theme-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  padding: 0;
  background: var(--av-surface-card);
  border: 1px solid var(--av-border-default);
  border-radius: var(--av-radius-pill);
  color: var(--av-text-secondary);
  cursor: pointer;
  font-family: inherit;
}
.av-theme-toggle:hover {
  background: var(--av-primary-soft);
  color: var(--av-primary);
  border-color: var(--av-primary-border);
}

/* Quick search trigger (ADMINIA-0074 FR-075, G09-T19). The palette itself is
   React (components/staff-quick-search.tsx) and listens for the window event. */
.quick-search {
  display: inline-flex; align-items: center; gap: var(--av-space-2);
  min-height: 40px; padding: 0 var(--av-space-3);
  background: var(--av-surface-card);
  border: 1px solid var(--av-border-default);
  border-radius: var(--av-radius-pill);
  color: var(--av-text-secondary);
  font-family: inherit; font-size: var(--av-fs-sm);
  cursor: pointer;
}
.quick-search:hover { color: var(--av-primary); border-color: var(--av-primary-border); }
.quick-search:focus-visible { outline: none; box-shadow: var(--av-shadow-focus); }
.quick-search svg {
  width: 18px; height: 18px; fill: none; stroke: currentColor;
  stroke-width: 2; stroke-linecap: round;
}
.quick-search-kbd {
  padding: 1px 6px;
  border: 1px solid var(--av-border-default);
  border-radius: var(--av-radius-sm);
  background: var(--av-surface-sunken);
  color: var(--av-text-muted);
  font-family: var(--av-font-mono); font-size: var(--av-fs-xs);
}

/* ── Header (top bar) ─────────────────────────────────────────── */
.admin-header {
  position: sticky; top: 0; z-index: 30;
  height: var(--admin-header-h);
  display: flex; align-items: center;
  gap: var(--av-space-3);
  padding: 0 clamp(var(--av-space-4), 2.5vw, var(--av-space-8));
  background: var(--av-surface-card);
  background: color-mix(in srgb, var(--av-surface-card) 92%, transparent);
  border-bottom: 1px solid var(--av-border-subtle);
  box-shadow: var(--av-shadow-sm);
  backdrop-filter: blur(14px);
}
.hamburger {
  display: none;
  width: 40px; height: 40px;
  padding: 0;
  background: transparent;
  border: 1px solid var(--av-border-default);
  border-radius: var(--av-radius-pill);
  color: var(--av-text-secondary);
  cursor: pointer; font-family: inherit;
  align-items: center; justify-content: center;
}
.hamburger svg {
  width: 18px; height: 18px;
  stroke-width: 2; fill: none; stroke: currentColor;
  stroke-linecap: round; stroke-linejoin: round;
}
.back-link {
  display: inline-flex; align-items: center; gap: var(--av-space-1);
  font-size: var(--av-fs-sm);
  font-weight: var(--av-fw-medium);
  color: var(--av-text-secondary);
  text-decoration: none;
}
.back-link:hover { color: var(--av-primary); }
.brand {
  font-family: var(--av-font-sans);
  font-size: var(--av-fs-lg);
  font-weight: var(--av-fw-bold);
  letter-spacing: var(--av-tracking-tight);
  color: var(--av-text-primary);
  text-decoration: none;
}
.brand .mark { color: var(--av-primary); }
.admin-badge {
  font-family: var(--av-font-sans);
  font-size: var(--av-fs-xs);
  font-weight: var(--av-fw-bold);
  padding: 2px 8px;
  border-radius: var(--av-radius-pill);
  background: var(--av-primary-soft);
  color: var(--av-primary);
  border: 1px solid var(--av-primary-border);
  letter-spacing: var(--av-tracking-wide);
}
.brand-divider {
  color: var(--av-border-default);
  font-size: var(--av-fs-base);
}
.header-spacer { flex: 1; }
.header-email {
  font-size: var(--av-fs-xs);
  color: var(--av-text-muted);
  font-family: var(--av-font-mono);
}

/* ── Body grid (sidebar + content) ────────────────────────────── */
.admin-body {
  display: grid;
  grid-template-columns: var(--admin-sidebar-w) 1fr;
  min-height: calc(100vh - var(--admin-header-h));
}
/* ── Sidebar ──────────────────────────────────────────────────── */
.sidebar {
  position: sticky;
  top: var(--admin-header-h);
  align-self: flex-start;
  height: calc(100vh - var(--admin-header-h));
  overflow-y: auto;
  padding: var(--av-space-4) var(--av-space-3);
  background: var(--av-surface-card);
  border-right: 1px solid var(--av-border-subtle);
  display: flex; flex-direction: column;
  gap: var(--av-space-2);
  scrollbar-width: thin;
  scrollbar-color: var(--av-border-strong) transparent;
}
.collapse-btn {
  align-self: flex-end;
  width: 32px; height: 32px;
  padding: 0;
  background: transparent;
  border: 1px solid var(--av-border-default);
  border-radius: var(--av-radius-md);
  color: var(--av-text-secondary);
  cursor: pointer; font-family: inherit;
  display: inline-flex; align-items: center; justify-content: center;
  margin-bottom: var(--av-space-2);
}
.collapse-btn:hover { background: var(--av-primary-soft); color: var(--av-primary); }
.collapse-btn svg {
  width: 14px; height: 14px;
  stroke-width: 2; fill: none; stroke: currentColor;
  stroke-linecap: round; stroke-linejoin: round;
}
.nav-group {
  display: flex; flex-direction: column;
  gap: var(--av-space-1);
  margin-bottom: var(--av-space-3);
}
.nav-group-title {
  font-size: var(--av-fs-xs);
  text-transform: uppercase;
  letter-spacing: var(--av-tracking-widest);
  color: var(--av-text-muted);
  padding: var(--av-space-3) var(--av-space-3) var(--av-space-1);
  font-weight: var(--av-fw-semibold);
}
details.nav-group { display: block; }
.nav-group-toggle { cursor: pointer; }
.nav-item {
  display: flex; align-items: center;
  gap: var(--av-space-2);
  min-height: 42px;
  padding: var(--av-space-2) var(--av-space-3);
  border-radius: var(--av-radius-lg);
  font-size: var(--av-fs-sm);
  font-weight: var(--av-fw-medium);
  color: var(--av-text-secondary);
  text-decoration: none;
  border: 1px solid transparent;
  position: relative;
  transition: background-color var(--av-duration-fast) var(--av-easing-default),
              color var(--av-duration-fast) var(--av-easing-default),
              border-color var(--av-duration-fast) var(--av-easing-default);
}
.nav-item:hover {
  background: var(--av-surface-sunken);
  color: var(--av-text-primary);
}
.nav-item.active {
  background: var(--av-primary-soft);
  color: var(--av-primary);
  border-color: var(--av-primary-border);
  font-weight: var(--av-fw-semibold);
}
.nav-item.active::before {
  content: '';
  position: absolute;
  inset-block: 9px;
  inset-inline-start: -1px;
  width: 3px;
  border-radius: var(--av-radius-pill);
  background: var(--av-primary);
}
.nav-item .nav-icon {
  width: 16px; height: 16px;
  flex-shrink: 0;
  stroke-width: 2; fill: none; stroke: currentColor;
  stroke-linecap: round; stroke-linejoin: round;
}
.nav-item .nav-label { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.nav-item .phase-b-tag {
  margin-left: auto;
  font-family: var(--av-font-mono);
  font-size: 10px;
  padding: 1px 6px;
  border-radius: var(--av-radius-pill);
  background: var(--av-surface-card);
  color: var(--av-text-muted);
  border: 1px solid var(--av-border-default);
  letter-spacing: var(--av-tracking-wide);
}

@media (min-width: 769px) {
  :host([data-collapsed="1"]) .admin-body {
    grid-template-columns: var(--admin-sidebar-w-collapsed) 1fr;
  }
  :host([data-collapsed="1"]) .nav-group-title:not(.nav-group-toggle),
  :host([data-collapsed="1"]) .nav-label,
  :host([data-collapsed="1"]) .phase-b-tag { display: none; }
  :host([data-collapsed="1"]) .nav-item { justify-content: center; padding: var(--av-space-2); }
  :host([data-collapsed="1"]) .nav-subgroup { display: none; }
}

/* ── Sub-items (Sprint 12.2 F2) ──────────────────────────────── */
.nav-subgroup {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 2px 0 var(--av-space-2) calc(var(--av-space-3) + 16px);
  padding-left: var(--av-space-2);
  border-left: 1px solid var(--av-primary-border);
}
.nav-subitem {
  display: block;
  min-height: 32px;
  padding: 6px var(--av-space-2);
  border-radius: var(--av-radius-md);
  font-size: var(--av-fs-xs);
  color: var(--av-text-muted);
  text-decoration: none;
  border: 1px solid transparent;
}
[data-curated-availability] { display: block; font-size: var(--av-fs-xs); }
.nav-subitem:hover {
  background: var(--av-surface-sunken);
  color: var(--av-text-primary);
}
.nav-subitem.active {
  background: var(--av-primary-soft);
  color: var(--av-primary);
  border-color: var(--av-primary-border);
  font-weight: var(--av-fw-semibold);
}

/* ── Content slot ─────────────────────────────────────────────── */
.content {
  padding: clamp(var(--av-space-4), 2.6vw, var(--av-space-8));
  background: var(--av-surface-page, var(--av-surface-card));
  min-width: 0;
}

/* ── Backdrop (mobile) ────────────────────────────────────────── */
.backdrop {
  display: none;
  position: fixed;
  top: var(--admin-header-h); left: 0; right: 0; bottom: 0;
  background: var(--av-surface-overlay);
  z-index: 20;
}
:host([data-mobile-open="1"]) .backdrop { display: block; }

/* ── Mobile ───────────────────────────────────────────────────── */
@media (max-width: 768px) {
  .hamburger { display: inline-flex; }
  .header-email { display: none; }
  .admin-body { grid-template-columns: 1fr; }
  .sidebar {
    position: fixed;
    top: var(--admin-header-h); left: 0; bottom: 0;
    width: var(--admin-sidebar-w);
    /* Keep expanded QA tools inside the drawer's scrollable viewport. */
    align-self: stretch;
    height: auto;
    transform: translateX(-100%);
    visibility: hidden;
    pointer-events: none;
    transition: transform var(--av-duration-base) var(--av-easing-default);
    z-index: 25;
    background: var(--av-surface-card);
    box-shadow: var(--av-shadow-xl);
  }
  :host([data-mobile-open="1"]) .sidebar {
    transform: translateX(0);
    visibility: visible;
    pointer-events: auto;
  }
  .collapse-btn { display: none; }
}

@media (max-width: 767px) {
  .quick-search-label, .quick-search-kbd { display: none; }
  .quick-search { width: 40px; padding: 0; justify-content: center; }
}

@media (max-width: 520px) {
  .back-label, .brand-divider, .admin-badge { display: none; }
  .admin-header { gap: var(--av-space-2); }
}

/* The chrome owns its shadow tree, so document-level print CSS cannot reliably
   hide these elements. Keep the slotted page and remove every navigation layer. */
@media print {
  .admin-header, .sidebar, .backdrop { display: none !important; }
  .admin-body { display: block; min-height: 0; }
  .content { padding: 0; background: transparent; }
}

@media (prefers-reduced-motion: reduce) {
  .sidebar, .skip-link { transition: none; }
}
`;


// ── Sidebar content ────────────────────────────────────────────────


/**
 * Sidebar nav entries. Each entry: { section, label, href, group?,
 * phaseB?, subsections? }. `subsections` is a flat list under the
 * parent — sub-items render only when the parent is `active` (to keep
 * the sidebar manageable). Groups with collapsedByDefault use a native
 * disclosure; their items retain section + slug for page highlighting.
 * The route convention matches §5 of
 * docs/sprint-12-0-admin-discovery.md.
 */
const NAV_GROUPS = [
  {
    title: null,  // ungrouped top of sidebar
    items: [
      // The former ops Dashboard (6-metric overview + trends) was consolidated
      // INTO Tổng quan (dashboard-consolidation): one page, two tabs
      // (Vận hành / Nội dung). `/admin` is the native owner; the stable file
      // URL remains directly reachable as the rollback surface.
      { section: 'overview',  label: 'Tổng quan', href: '/admin', icon: 'home',
        subsections: [
          // reading-access-tracking C — reading-attempts drill-down (auth +
          // anonymous share-link takers: time/band/skills).
          { slug: 'reading-attempts', label: 'Reading — Lượt làm bài', href: '/admin/dashboard/reading-attempts' },
        ],
      },
    ],
  },
  {
    title: 'Nội dung',
    items: [
      { section: 'speaking',  label: 'Speaking',  href: '/admin/speaking',  icon: 'mic',
        subsections: [
          { slug: 'sessions', label: 'Sessions & grading', href: '/admin/speaking/sessions' },
          { slug: 'topics', label: 'Topics & questions', href: '/admin/speaking/topics' },
        ],
      },
      { section: 'writing',   label: 'Writing',   href: '/admin/writing',   icon: 'pen',
        subsections: [
          { slug: 'new',              label: 'Soạn bài viết',     href: '/admin/writing/new' },
          // F4 nav-dedup — "Chấm bài viết" was a duplicate of "Hàng chờ chấm"
          // (both → queue.html after F3), so it's removed. grade.html now sets
          // subsection="queue" so the grade view highlights "Hàng chờ chấm".
          // "Trạng thái chấm" stays, deep-linking to the F1 "Đang chấm" lane;
          // The native status route owns the per-essay poller; this nav entry
          // remains the cross-essay in-flight lane on the Queue.
          { slug: 'status',           label: 'Trạng thái chấm',   href: '/admin/writing/queue?status=grading' },
          { slug: 'assignments',      label: 'Gán bài tập',       href: '/admin/writing/assignments' },
          { slug: 'prompts',          label: 'Thư viện prompt',   href: '/admin/writing/prompts' },
          { slug: 'tips',             label: 'Mẹo viết',          href: '/admin/writing/tips' },
          { slug: 'cohorts',          label: 'Lớp học',           href: '/admin/writing/cohorts' },
          { slug: 'queue',            label: 'Hàng chờ chấm',     href: '/admin/writing/queue' },
          { slug: 'regrade-requests', label: 'Yêu cầu chấm lại',   href: '/admin/writing/regrade-requests' },
          { slug: 'instructor-queue', label: 'Hàng chờ giáo viên', href: '/admin/writing/instructor-queue' },
        ],
      },
      { section: 'mock-tests', label: 'Mock Test', href: '/admin/mock-tests', icon: 'clipboard',
        subsections: [
          { slug: 'manage', label: 'Tạo & quản lý đề', href: '/admin/mock-tests' },
          { slug: 'review', label: 'Duyệt bài thi',    href: '/admin/mock-tests?tab=review' },
          { slug: 'writing', label: 'Chấm Writing',    href: '/admin/mock-tests?tab=writing' },
        ],
      },
      { section: 'listening', label: 'Listening', href: '/admin/listening', icon: 'headphones',
        subsections: [
          { slug: 'content',   label: 'Quản lý nội dung', href: '/admin/listening' },
          { slug: 'tests',     label: 'Cambridge tests',  href: '/admin/listening/tests' },
          // Editors segment/gist/tf/mcq cần content_id, nên chúng chỉ xuất hiện
          // trong action của đúng content. Đưa vào sidebar không có context chỉ
          // dẫn tới màn lỗi “Thiếu content_id”.
          { slug: 'import-drills', label: 'Import bài luyện', href: '/admin/listening/import-drills' },
          { slug: 'import-fulltest', label: 'Import Cambridge', href: '/admin/listening/import-fulltest' },
          { slug: 'audit',      label: 'Audit nội dung',    href: '/admin/listening/audit' },
          { slug: 'attempts',  label: 'Lượt làm bài',     href: '/admin/listening/attempts' },
          { slug: 'dictation-reports', label: 'Báo cáo chép chính tả', href: '/admin/listening/dictation' },
        ],
      },
      { section: 'reading',   label: 'Reading',   href: '/admin/reading', icon: 'book-open',
        subsections: [
          { slug: 'content',  label: 'Quản lý nội dung', href: '/admin/reading/content' },
        ],
      },
      { section: 'vocab',     label: 'Vocab',     href: '/admin/vocab',     icon: 'book',
        subsections: [
          // FLASHCARD-0048 FR-013 — first Vocab child, ungated. The sets
          // pages mount active="vocab" without a subsection attribute, so
          // pathnameMatchesVocabSets supplies the highlight.
          { slug: 'sets',          label: 'Bộ từ theo lớp',   href: '/admin/vocab/sets' },
          { slug: 'topics',        label: 'Chủ đề (Topics)',  href: '/admin/vocab/topics' },
          { slug: 'content',       label: 'Nội dung từ vựng', href: '/admin/vocab/content' },
          { slug: 'quiz',          label: 'Quick-Check Quiz', href: '/admin/vocab/quiz' },
          { slug: 'quiz-analytics', label: 'Quiz — Học viên',  href: '/admin/vocab/quiz-analytics' },
          { slug: 'stats',         label: 'Stats',           href: '/admin/vocab/stats' },
        ],
      },
      // Native hub owns the clean route; child tools remain legacy until their
      // own cutover batches. The rollback hub stays directly reachable.
      { section: 'grammar',   label: 'Grammar',   href: '/admin/grammar',   icon: 'edit',
        subsections: [
          { slug: 'articles',         label: 'Articles',          href: '/admin/grammar/articles' },
          { slug: 'exercises',        label: 'Bài tập (Exercises)', href: '/admin/vocab/topics?skill_area=grammar' },
          { slug: 'analytics',        label: 'Analytics',         href: '/admin/grammar/analytics' },
        ],
      },
    ],
  },
  {
    title: 'Lớp & Người dùng',
    items: [
      { section: 'users',    label: 'Tất cả người dùng',  href: '/admin/users',                     icon: 'user-check' },
      { section: 'enrollments', label: 'Đơn đăng ký',     href: '/admin/enrollments',               icon: 'clipboard' },
      // ADMINIA-0074 FR-048: the activation-code ledger has its own page again.
      { section: 'access-codes', label: 'Mã kích hoạt', href: '/admin/activation-codes', icon: 'key' },
      // Sprint 18.1 — IA fold: the standalone "Học viên" (students) nav entry
      // is folded into this area. The cohorts + students pages now present as
      // one tabbed area ("Lớp & Học viên" tab bar); 'students' stays in
      // VALID_ACTIVE so the students page still resolves when reached via the tab.
      // GĐ Next: hai directory native sở hữu URL sạch; workspace chi tiết lớp
      // vẫn ở artifact legacy cho tới batch độc lập tiếp theo.
      // Slug đổi 'cohorts' → 'classes' để thư mục, slug
      // và thuộc tính active= của trang khớp nhau — lệch một cái là sidebar
      // thôi tô sáng mục đang mở mà không báo gì.
      // (Lưu ý: slug 'cohorts' trong mục Writing bên dưới là thứ KHÁC, giữ nguyên.)
      { section: 'classes',  label: 'Lớp & Học viên',     href: '/admin/classes',  icon: 'layers',
        subsections: [
          { slug: 'classes',  label: 'Lớp',      href: '/admin/classes' },
          { slug: 'students', label: 'Học viên', href: '/admin/students' },
        ] },
      { section: 'instructors', label: 'Giảng viên', href: '/admin/instructors', icon: 'users' },
    ],
  },
  // "Mã kích hoạt" (above) is the /admin/activation-codes ledger; the old
  // /admin/access-codes alias and /admin/users?tab=codes redirect there.
  // (Sprint 18.2 "Usage logs" + "Lưu lượng" remain folded into the Dashboard.)
  {
    title: 'Hệ thống',
    items: [
      // Native owner; the public HTML URL stays reachable as the rollback target.
      { section: 'error-logs', label: 'Báo lỗi',   href: '/admin/error-logs', icon: 'alert' },
      // Feedback feature — cross-skill inbox (đánh giá đề + báo lỗi đề + flag bài
      // giải) for reading + listening, grouped by test. Not under a skill since
      // it spans both. Endpoint: GET/PATCH /api/admin/feedback (#458).
      { section: 'feedback',   label: 'Feedback',  href: '/admin/feedback', icon: 'message' },
      // ADMINIA-0074 FR-073/074: the model table moved off /admin; "Tạo lỗi thử"
      // moved off the error inbox to the QA tools page.
      { section: 'ai-models',  label: 'AI và mô hình', href: '/admin/ai-models', icon: 'activity' },
      { section: 'qa-tools',   label: 'Công cụ QA', href: '/admin/qa-tools', icon: 'settings' },
      // The system dashboard remains in Tổng quan; these are cross-skill inboxes.
    ],
  },
  {
    title: 'Thí điểm & QA',
    collapsedByDefault: true,
    items: [
      // Keep each page's existing active/subsection contract after the move.
      { section: 'vocab', slug: 'curated', label: 'Curated Editorial', href: '/admin/vocab/curated', icon: 'book' },
      { section: 'vocab', slug: 'pilot-metrics', label: 'Pilot metrics', href: '/admin/vocab/pilot-metrics', icon: 'activity' },
      { section: 'vocab', slug: 'd1-curation', label: 'D1 Curation', href: '/admin/vocab/d1-curation', icon: 'book' },
      { section: 'vocab', slug: 'exercises', label: 'D1 Exercises', href: '/admin/vocab/exercises', icon: 'book' },
      { section: 'vocab', slug: 'lemmas', label: 'Lemma Overrides', href: '/admin/vocab/lemmas', icon: 'book' },
      { section: 'grammar', slug: 'recommend-test', label: 'Recommendation tester', href: '/admin/grammar/recommend-test', icon: 'edit' },
    ],
  },
];


/**
 * Inline SVG icon set. Lucide-style strokes, sized via .nav-icon.
 */
const ICONS = {
  home:        '<polyline points="3 12 12 3 21 12"/><path d="M5 10v10h14V10"/>',
  mic:         '<rect x="9" y="3" width="6" height="12" rx="3"/><path d="M5 11a7 7 0 0 0 14 0"/><line x1="12" y1="18" x2="12" y2="22"/>',
  pen:         '<path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z"/>',
  headphones:  '<path d="M3 18v-6a9 9 0 0 1 18 0v6"/><path d="M21 19a2 2 0 0 1-2 2h-1v-7h3v5z"/><path d="M3 19a2 2 0 0 0 2 2h1v-7H3v5z"/>',
  book:        '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>',
  // Sprint 20.8 A3 — the Reading sidebar entry has referenced 'book-open'
  // since 20.1 but the key was never added to ICONS; the SVG path fell back
  // to '' and the menu rendered iconless. Add the Lucide book-open glyph
  // (open spine, two facing pages) — visually parallel to `book` (Vocab).
  'book-open': '<path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/>',
  edit:        '<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>',
  users:       '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  'user-check':'<path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="8.5" cy="7" r="4"/><polyline points="17 11 19 13 23 9"/>',
  layers:      '<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>',
  key:         '<path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"/>',
  activity:    '<polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>',
  alert:       '<circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>',
  message:     '<path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/>',
  settings:    '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  // clipboard-check — 4-skill mock lifecycle (create → run → review → release)
  clipboard:   '<path d="M9 2h6a1 1 0 0 1 1 1v1H8V3a1 1 0 0 1 1-1z"/><path d="M8 4H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2h-2"/><path d="M9 14l2 2 4-4"/>',
};


// FR-013: active on the sets list and every nested sets route. Pathname
// only — a query string or a longer sibling prefix must not match.
function pathnameMatchesVocabSets(pathname) {
  return typeof pathname === 'string'
    && /^\/admin\/vocab\/sets(?:\/|$)/.test(pathname);
}

function currentPathname() {
  try {
    if (typeof location === 'undefined' || !location) return '';
    return location.pathname || '';
  } catch {
    return '';
  }
}


function renderNavItem(item, isActive, currentKind = null) {
  const cls = isActive ? 'nav-item active' : 'nav-item';
  const tag = item.phaseB
    ? '<span class="phase-b-tag">Sắp ra mắt</span>'
    : '';
  return `
    <a href="${item.href}" class="${cls}" data-section="${item.section}"${item.slug ? ` data-subsection="${item.slug}"` : ''}
       aria-label="${item.label}${item.phaseB ? ' — Phase B' : ''}"
       title="${item.label}"${currentKind ? ` aria-current="${currentKind}"` : ''}>
      <svg class="nav-icon" viewBox="0 0 24 24" aria-hidden="true">
        ${ICONS[item.icon] || ''}
      </svg>
      <span class="nav-label">${item.label}</span>
      ${tag}${item.section === 'vocab' && item.slug === 'curated' ? '<small data-curated-availability role="status"></small>' : ''}
    </a>
  `;
}


function renderSubItem(parentSection, sub, isActive) {
  const cls = isActive ? 'nav-subitem active' : 'nav-subitem';
  return `
    <a href="${sub.href}" class="${cls}"
       data-section="${parentSection}"
       data-subsection="${sub.slug}"
       aria-label="${sub.label}"${isActive ? ' aria-current="page"' : ''}>
      <span class="nav-sublabel">${sub.label}</span>
    </a>
  `;
}


function renderSidebar(active, subsection) {
  return NAV_GROUPS.map((group) => {
    const items = group.items.map((item) => {
      const isActive = item.section === active && (!item.slug || item.slug === subsection);
      const parent = renderNavItem(item, isActive, isActive && (item.slug || !subsection) ? 'page' : null);
      if (!isActive || !item.subsections || !item.subsections.length) {
        return parent;
      }
      const subs = item.subsections.map((sub) =>
        renderSubItem(item.section, sub, sub.slug === subsection)
      ).join('');
      return `${parent}<div class="nav-subgroup">${subs}</div>`;
    }).join('');
    if (group.collapsedByDefault) {
      return `<details class="nav-group"><summary class="nav-group-title nav-group-toggle" aria-label="${group.title}"><span class="nav-label">${group.title}</span></summary>${items}</details>`;
    }
    const title = group.title
      ? `<div class="nav-group-title">${group.title}</div>`
      : '';
    return `<div class="nav-group">${title}${items}</div>`;
  }).join('');
}


function buildTemplate(active, subsection) {
  return /* html */ `
<a class="skip-link" href="#admin-main-content">Bỏ qua điều hướng quản trị</a>
<div class="admin-header">
  <button class="hamburger" id="hamburger" type="button" aria-label="Mở menu quản trị"
          aria-controls="sidebar" aria-expanded="false">
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <line x1="3" y1="6"  x2="21" y2="6"/>
      <line x1="3" y1="12" x2="21" y2="12"/>
      <line x1="3" y1="18" x2="21" y2="18"/>
    </svg>
  </button>
  <a href="/home" class="back-link">
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
         stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M15 19l-7-7 7-7"/>
    </svg>
    <span class="back-label">Trang chủ</span>
  </a>
  <span class="brand-divider">|</span>
  <a href="/admin" class="brand">
    Aver<span class="mark">.</span>Learning
  </a>
  <span class="admin-badge">Quản trị</span>
  <div class="header-spacer"></div>
  <button class="quick-search" id="quick-search" type="button" aria-label="Tìm nhanh (Ctrl K)" aria-haspopup="dialog">
    <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"></circle><path d="M20 20l-3.5-3.5"></path></svg>
    <span class="quick-search-label">Tìm nhanh</span>
    <kbd class="quick-search-kbd">⌘K</kbd>
  </button>
  <button class="av-theme-toggle" id="theme-toggle" type="button" aria-label="Chuyển giao diện sáng/tối">
    <svg class="icon-sun" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="4"></circle>
      <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"></path>
    </svg>
    <svg class="icon-moon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"></path>
    </svg>
  </button>
  <span class="header-email" id="header-email"></span>
</div>

<div class="admin-body">
  <aside class="sidebar" id="sidebar" aria-label="Điều hướng quản trị">
    <button class="collapse-btn" id="collapse-btn" type="button"
            aria-label="Thu gọn thanh điều hướng" aria-expanded="true" title="Thu gọn">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <polyline points="15 18 9 12 15 6"/>
      </svg>
    </button>
    ${renderSidebar(active, subsection)}
  </aside>
  <main class="content" id="admin-main-content" tabindex="-1">
    <slot></slot>
  </main>
</div>

<div class="backdrop" id="backdrop"></div>
`;
}


// ── Custom element ─────────────────────────────────────────────────


/** G09-T08: true when the page runs inside the new React admin frame. */
export const ADMIN_FRAME_V2_BODY_CLASS = 'av-admin-frame-v2';
function isAdminFrameV2() {
  try {
    return typeof document !== 'undefined' && !!document.body
      && document.body.classList.contains(ADMIN_FRAME_V2_BODY_CLASS);
  } catch { return false; }
}

export class AverAdminChrome extends HTMLElement {
  static get observedAttributes() { return ['active', 'subsection']; }

  constructor() {
    super();
    this._toggleTeardown = null;
    this._abortController = null;
  }

  connectedCallback() {
    this._ensureSurfaceStyles();

    // A custom element can be detached and inserted again. The shadow tree is
    // mounted once, but listeners are rebound after disconnectedCallback()
    // aborts the previous controller.
    if (this._mounted) {
      if (!this._slotOnly) this._bindInteractiveChrome();
      return;
    }
    this._mounted = true;
    // ADMINIA-0074 G09-T08: under the new admin frame (layout sets
    // `av-admin-frame-v2` on <body> server-side) the React AdminFrame draws
    // the top bar and sidebar, so this element renders only its content, like
    // embed mode. NAV_GROUPS stays as the old frame's fallback.
    this._slotOnly = this.hasAttribute('embed') || isAdminFrameV2();

    // Sprint 12.3 — autoload the global error reporter so every page
    // that embeds <aver-admin-chrome> automatically captures uncaught
    // exceptions + Promise rejections. error-reporter.js is idempotent
    // (self-guarded against double-load) so re-injection is safe.
    try {
      if (typeof document !== 'undefined' && !document.querySelector('script[data-aver-error-reporter]')) {
        const s = document.createElement('script');
        s.src = '/js/error-reporter.js';
        s.setAttribute('data-aver-error-reporter', '1');
        s.async = true;
        document.head.appendChild(s);
      }
    } catch { /* swallow — never block chrome render on reporter load */ }

    // Apply persisted collapse state BEFORE first paint so the layout
    // doesn't flash an expanded sidebar then snap collapsed.
    try {
      if (localStorage.getItem(SIDEBAR_LS_KEY) === '1') {
        this.setAttribute('data-collapsed', '1');
      }
    } catch { /* swallow — private-browsing or storage disabled */ }

    const shadow = this.attachShadow({ mode: 'open' });

    // Embed mode: the page is hosted INSIDE another admin surface (the Mock Test
    // cockpit loads existing pages in iframes). Render only the slotted content —
    // no sidebar/header nav — so the outer cockpit provides the chrome once.
    if (this._slotOnly) {
      shadow.innerHTML = '<style>:host{display:block}</style><slot></slot>';
      return;
    }

    const active = this._normalizeActive(this.getAttribute('active'));
    const subsection = this._resolveSubsection(this.getAttribute('subsection'), active);
    shadow.innerHTML = `<style>${STYLE}</style>${buildTemplate(active, subsection)}`;

    this._bindInteractiveChrome();
  }

  disconnectedCallback() {
    // Always release body scroll on tear-down so a mid-state component
    // detach doesn't leave the page non-scrollable.
    this._setMobileOpen(false);
    if (this._toggleTeardown) {
      try { this._toggleTeardown(); } catch { /* swallow */ }
      this._toggleTeardown = null;
    }
    if (this._abortController) {
      this._abortController.abort();
      this._abortController = null;
    }
    this._unbindCuratedToggle();
    this._curatedAvailability = null;
  }

  attributeChangedCallback(name, _prev, next) {
    if (name !== 'active' && name !== 'subsection') return;
    if (!this.shadowRoot) return;
    const active = this._normalizeActive(this.getAttribute('active'));
    const subsection = this._resolveSubsection(this.getAttribute('subsection'), active);
    const sidebar = this.shadowRoot.getElementById('sidebar');
    if (!sidebar) {
      this._applyActive(active);
      return;
    }
    const collapseBtn = sidebar.querySelector('.collapse-btn');
    sidebar.innerHTML = (collapseBtn ? collapseBtn.outerHTML : '') + renderSidebar(active, subsection);
    if (!this.isConnected) return;
    this._bindCollapse();
    // Re-bind hamburger nav-item close handlers for the new DOM.
    this._rebindNavItemCloseHandlers();
    this._updateCuratedAvailability();
  }


  // ── Internal ───────────────────────────────────────────────────


  _normalizeActive(value) {
    return VALID_ACTIVE.includes(value) ? value : null;
  }

  _ensureSurfaceStyles() {
    if (typeof document === 'undefined') return;
    if (document.body) document.body.classList.add('av-admin-surface');
    if (!document.head || document.querySelector('link[data-aver-admin-surface]')) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = ADMIN_SURFACE_STYLES;
    link.setAttribute('data-aver-admin-surface', '1');
    document.head.appendChild(link);
  }

  _unbindCuratedToggle() {
    if (this._curatedDetails && this._curatedToggleHandler) {
      this._curatedDetails.removeEventListener('toggle', this._curatedToggleHandler);
    }
    this._curatedDetails = null;
    this._curatedToggleHandler = null;
  }

  _updateCuratedAvailability() {
    this._unbindCuratedToggle();
    const badge = this.shadowRoot?.querySelector('[data-curated-availability]');
    if (!badge) return;
    const signal = this._abortController?.signal;
    const details = badge.closest('details');
    const active = this._normalizeActive(this.getAttribute('active'));
    // Defer the availability probe on non-Vocab pages while "Thí điểm & QA" stays
    // collapsed so normal admin navigation never triggers unnecessary 503 probes.
    const needed = !details || details.open || active === 'vocab' || Boolean(this._curatedAvailability);
    if (!needed) {
      const onToggle = () => {
        if (details.open) this._updateCuratedAvailability();
      };
      this._curatedDetails = details;
      this._curatedToggleHandler = onToggle;
      details.addEventListener('toggle', onToggle);
      return;
    }
    let tries = 0;
    const tick = async () => {
      if (signal?.aborted || !this.isConnected || !badge.isConnected) return;
      if (!window.api?.getWith || !window.getSupabase?.()) {
        if (++tries < POLL_MAX_TRIES) setTimeout(tick, POLL_INTERVAL_MS);
        else badge.textContent = 'Không kiểm tra được khả dụng';
        return;
      }
      try {
        const { data } = await window.getSupabase().auth.getSession();
        if (signal?.aborted || !badge.isConnected) return;
        if (!data?.session) {
          if (++tries < POLL_MAX_TRIES) setTimeout(tick, POLL_INTERVAL_MS);
          return;
        }
        // Share the in-flight/result promise across sidebar redraws. Each
        // connected chrome makes at most one lookup, including on non-Vocab pages.
        this._curatedAvailability ||= readCuratedAvailability(() => window.api.getWith(
          '/admin/vocabulary/curated-availability', undefined, { signal },
        ));
        const state = await this._curatedAvailability;
        if (!signal?.aborted && badge.isConnected) {
          badge.textContent = state === 'unavailable' ? 'Chưa khả dụng' : '';
          badge.closest('a').setAttribute('aria-label', `Curated Editorial${state === 'unavailable' ? ' — Chưa khả dụng' : ''}`);
        }
      } catch {
        if (!signal?.aborted && badge.isConnected) badge.textContent = 'Không kiểm tra được khả dụng';
      }
    };
    void tick();
  }

  _bindInteractiveChrome() {
    this._bindToggle();
    this._bindQuickSearch();
    this._bindCollapse();
    this._bindHamburger();
    this._bindEscape();
    this._populateEmail();
    this._updateCuratedAvailability();
  }

  _normalizeSubsection(value, active) {
    if (!value || !active) return null;
    return NAV_GROUPS.flatMap((g) => g.items).some((item) =>
      item.section === active && (item.slug === value || item.subsections?.some((s) => s.slug === value))
    ) ? value : null;
  }

  // An explicit, valid subsection wins. Sets pages omit the attribute, so
  // the live pathname highlights "Bộ từ theo lớp" for /admin/vocab/sets/*.
  _resolveSubsection(value, active) {
    const explicit = this._normalizeSubsection(value, active);
    if (explicit) return explicit;
    if (active === 'vocab' && pathnameMatchesVocabSets(currentPathname())) return 'sets';
    return null;
  }

  _applyActive(active) {
    const links = this.shadowRoot.querySelectorAll('.nav-item[data-section]');
    links.forEach((a) => {
      if (active && a.dataset.section === active) {
        a.classList.add('active');
      } else {
        a.classList.remove('active');
      }
    });
  }

  _rebindNavItemCloseHandlers() {
    if (!this._abortController) return;
    const sig = this._abortController.signal;
    this.shadowRoot.querySelectorAll('.nav-item, .nav-subitem').forEach((a) => {
      a.addEventListener('click', () => {
        this._setMobileOpen(false);
      }, { signal: sig });
    });
  }

  _setBodyScrollLock(locked) {
    // Sprint 12.2 F3 — lock page scroll while the mobile sidebar
    // overlay is open so background content can't scroll behind it.
    if (typeof document === 'undefined' || !document.body) return;
    if (locked) {
      this._priorBodyOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
    } else if (this._priorBodyOverflow !== undefined) {
      document.body.style.overflow = this._priorBodyOverflow || '';
      this._priorBodyOverflow = undefined;
    }
  }

  _bindToggle() {
    const btn = this.shadowRoot.getElementById('theme-toggle');
    if (!btn) return;
    this._toggleTeardown = bindToggleButton(btn);
  }

  _bindQuickSearch() {
    const btn = this.shadowRoot.getElementById('quick-search');
    if (!btn) return;
    this._abortController = this._abortController || new AbortController();
    btn.addEventListener('click', () => {
      window.dispatchEvent(new CustomEvent('aver:quick-search-open'));
    }, { signal: this._abortController.signal });
  }

  _bindCollapse() {
    const btn = this.shadowRoot.getElementById('collapse-btn');
    if (!btn) return;
    this._abortController = this._abortController || new AbortController();
    const reflect = () => {
      const collapsed = this.getAttribute('data-collapsed') === '1';
      btn.setAttribute('aria-expanded', String(!collapsed));
      btn.setAttribute('aria-label', collapsed ? 'Mở rộng thanh điều hướng' : 'Thu gọn thanh điều hướng');
      btn.title = collapsed ? 'Mở rộng' : 'Thu gọn';
    };
    reflect();
    btn.addEventListener('click', () => {
      const collapsed = this.getAttribute('data-collapsed') === '1';
      if (collapsed) {
        this.removeAttribute('data-collapsed');
        try { localStorage.removeItem(SIDEBAR_LS_KEY); } catch { /* swallow */ }
      } else {
        this.setAttribute('data-collapsed', '1');
        try { localStorage.setItem(SIDEBAR_LS_KEY, '1'); } catch { /* swallow */ }
      }
      reflect();
    }, { signal: this._abortController.signal });
  }

  _setMobileOpen(open) {
    const ham = this.shadowRoot && this.shadowRoot.getElementById('hamburger');
    if (open) this.setAttribute('data-mobile-open', '1');
    else this.removeAttribute('data-mobile-open');
    if (ham) {
      ham.setAttribute('aria-expanded', String(open));
      ham.setAttribute('aria-label', open ? 'Đóng menu quản trị' : 'Mở menu quản trị');
    }
    this._setBodyScrollLock(open);
    if (open && typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (this.getAttribute('data-mobile-open') !== '1' || !this.shadowRoot) return;
        const target = this.shadowRoot.querySelector('.nav-item.active')
          || this.shadowRoot.querySelector('.nav-item');
        if (target) target.focus();
      });
    }
  }

  _bindHamburger() {
    const ham = this.shadowRoot.getElementById('hamburger');
    const backdrop = this.shadowRoot.getElementById('backdrop');
    if (!ham || !backdrop) return;
    this._abortController = this._abortController || new AbortController();
    const sig = this._abortController.signal;
    ham.addEventListener('click', () => {
      const open = this.getAttribute('data-mobile-open') === '1';
      this._setMobileOpen(!open);
    }, { signal: sig });
    backdrop.addEventListener('click', () => {
      this._setMobileOpen(false);
    }, { signal: sig });
    // Close mobile sidebar when a nav item is clicked.
    this._rebindNavItemCloseHandlers();
  }

  _bindEscape() {
    if (typeof document === 'undefined') return;
    this._abortController = this._abortController || new AbortController();
    document.addEventListener('keydown', (event) => {
      if (this.getAttribute('data-mobile-open') !== '1') return;
      const ham = this.shadowRoot && this.shadowRoot.getElementById('hamburger');
      if (event.key === 'Escape') {
        this._setMobileOpen(false);
        if (ham) ham.focus();
        return;
      }
      if (event.key !== 'Tab' || !this.shadowRoot) return;
      const sidebar = this.shadowRoot.getElementById('sidebar');
      if (!sidebar) return;
      const focusable = Array.from(sidebar.querySelectorAll('a[href], button:not([disabled]), summary'))
        // Closed details can retain layout rectangles in Chromium. Only the
        // summary participates in keyboard navigation until the group is open.
        .filter((node) => node.getClientRects().length > 0
          && (node.matches('summary') || !node.closest('details:not([open])')));
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && this.shadowRoot.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && this.shadowRoot.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }, { signal: this._abortController.signal });
  }

  _populateEmail() {
    const emailEl = this.shadowRoot.getElementById('header-email');
    if (!emailEl) return;
    const signal = this._abortController && this._abortController.signal;
    if (!signal) return;
    let tries = 0;
    const tick = async () => {
      if (signal.aborted || !this.isConnected) return;
      const sb = (typeof window !== 'undefined'
                  && typeof window.getSupabase === 'function')
                 ? window.getSupabase()
                 : null;
      if (!sb) {
        tries += 1;
        if (tries >= POLL_MAX_TRIES) return;
        setTimeout(tick, POLL_INTERVAL_MS);
        return;
      }
      try {
        const { data } = await sb.auth.getSession();
        if (signal.aborted || !this.isConnected) return;
        const session = data && data.session;
        if (session && session.user && session.user.email) {
          emailEl.textContent = session.user.email;
        }
      } catch { /* swallow */ }
    };
    setTimeout(tick, 0);
  }
}


if (typeof customElements !== 'undefined' && !customElements.get('aver-admin-chrome')) {
  customElements.define('aver-admin-chrome', AverAdminChrome);
}
