'use client';

// CourseBehavior — phần động của trang làm bài tập theo buổi.
//
// Toàn bộ QUYẾT ĐỊNH nằm ở `public/js/course-runner.js` (module thuần, không
// chạm DOM, có bộ test chạy thật). Tệp này chỉ VẼ và nối sự kiện. Tách như vậy
// vì phần dễ sai của tính năng là vòng đời phiên làm bài, và một bộ test khớp
// chuỗi trong tệp render không chứng minh được gì về nó.
//
// Auth đi qua useAuth() (ADR-011) thay vì tự gọi getSession(), và `window.api`
// được layout (authed) khởi tạo ở DOMContentLoaded — trang legacy trước đó gọi
// `initSupabase` bằng một thẻ script nội tuyến chạy TRƯỚC cả SDK `defer`, nên
// nó ném lỗi và mọi request đi không kèm token.
import { useContext, useEffect, useLayoutEffect, useRef } from 'react';

import { useAuth } from '@/lib/auth/auth-provider';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';
import { formatDeadlineDate } from '@/lib/writing-assignment-deadline.mjs';
import { leaveForParent } from '@/lib/redirect-notice-model.mjs';
import { fixLink } from '@/lib/fix-link-model.mjs';
import { learnerErrorMessage } from '@/lib/learner-error-message.mjs';
import {
  listeningOpenError,
  listeningRevealError,
  readingRevealError,
  readingReviewError,
  revisionSubmitError,
  writingSubmitError,
} from '@/lib/course-error-copy.mjs';

import { COURSE_TITLE, COURSE_TITLE_META, SAVE_NOTE_IDLE } from './course-copy';
import { LiveCourseAccount } from './live-account';

// Nút/link hành động của màn lỗi nằm NGOÀI `#cx-error` (PC-J328), nên ghi lại
// câu lỗi không còn tự xoá chúng: gỡ cùng lúc khi báo lỗi mới hay khi phiên
// chạy này bị huỷ, để lượt chạy sau không mang theo nút của lượt trước.
function clearErrorActions() {
  document.querySelectorAll('[data-cx-error-action]').forEach((node) => node.remove());
}

// Các khối nội dung bài mà một lượt chạy vẽ vào bằng innerHTML. Trong
// CourseShell chúng đều rỗng và ẩn sẵn, React không có node con nào bên trong.
const CONTENT_BLOCKS = [
  'cx-q', 'cx-next', 'cx-done', 'cx-reading', 'cx-listening', 'cx-pronunciation', 'cx-report',
];

// Đổi tài khoản chạy lại effect trên CÙNG khung CourseShell (không remount),
// nên lượt mới phải bắt đầu từ màn ban đầu của khung: huy hiệu lưu hiện lại ở
// trạng thái chờ, khung chặng ẩn và rỗng, "Đang mở bài tập…" hiện, `#cx-error`
// rỗng và không còn nút/link của lượt trước. Huy hiệu chỉ bị ẩn lại nếu chính
// lượt này cũng gặp 4xx/bank rỗng (PC-J330). Tiêu đề, câu hỏi, bài đọc, bài
// nghe, báo cáo… của tài khoản trước cũng phải đi, kể cả khi lượt mới chỉ tới
// màn lỗi — không thì bài của A hiện cạnh lỗi của B (PC-J339).
function resetCourseScreen() {
  clearErrorActions();
  const $ = (id: string) => document.getElementById(id);
  const error = $('cx-error'); if (error) { error.hidden = true; error.textContent = ''; }
  const loading = $('cx-loading'); if (loading) loading.hidden = false;
  const title = $('cx-title'); if (title) title.textContent = COURSE_TITLE;
  const titleMeta = $('cx-title-meta'); if (titleMeta) titleMeta.textContent = COURSE_TITLE_META;
  const stage = $('cx-stage'); if (stage) stage.hidden = true;
  const stageLabel = $('cx-stage-label'); if (stageLabel) stageLabel.textContent = '';
  const stageTicks = $('cx-stage-ticks'); if (stageTicks) stageTicks.textContent = '';
  const timer = $('cx-timer');
  if (timer) { timer.hidden = true; timer.textContent = ''; delete timer.dataset.urgent; }
  for (const id of CONTENT_BLOCKS) {
    const block = $(id); if (block) { block.hidden = true; block.textContent = ''; }
  }
  // Cờ "báo cáo đã dựng" của lượt trước không được cho lượt này bỏ qua tải lại.
  const report = $('cx-report'); if (report) delete report.dataset.crReady;
  const note = $('cx-save-note'); if (note) { note.hidden = false; note.dataset.state = 'idle'; }
  const label = $('cx-save-note-text'); if (label) label.textContent = SAVE_NOTE_IDLE;
}

export function CourseBehavior() {
  const { status, user } = useAuth();
  // Khoá theo ID người dùng, KHÔNG dùng cờ "đã chạy một lần": đổi tài khoản giữa
  // hai tab giữ nguyên status 'signed-in' và chỉ `user` đổi, nên một cờ một-lần
  // sẽ để nguyên tiến độ của người trước trên màn hình (review #742).
  const bootedFor = useRef<string | null>(null);
  // Cập nhật trước passive cleanup của lượt cũ: cùng tài khoản là rời trang,
  // còn đổi/mất tài khoản thì không được flush nháp bằng token hiện hành.
  const currentAccount = useRef<string | null>(null);
  // Đổi tài khoản có thể gỡ hẳn trang này, nên ref riêng ở trên không kịp đổi.
  const liveAccount = useContext(LiveCourseAccount);
  useLayoutEffect(() => {
    currentAccount.current = status === 'signed-in' ? user?.id || null : null;
  }, [status, user?.id]);

  // U-03: fail closed for signed-out visitors (ADR-011) — replace() like
  // /profile so Back cannot restore the private shell.
  useEffect(() => {
    if (status === 'signed-out') window.location.replace('/login');
  }, [status]);

  useEffect(() => {
    if (status !== 'signed-in' || !user?.id) return;
    if (bootedFor.current === user.id) return;
    bootedFor.current = user.id;
    resetCourseScreen();

    // Đổi tài khoản huỷ lượt này nhưng các request của nó vẫn bay tiếp và vẫn
    // trỏ vào CÙNG các node của khung. Mọi chỗ ghi DOM sau một `await` hay
    // trong callback của promise phải kiểm cờ này trước, không thì dữ liệu của
    // tài khoản trước hiện lại trên màn của người sau (PC-J340).
    let disposed = false;
    let runner: any = null;
    let pronunciation: any = null;
    let writing: any = null;
    let pronunciationVisible = false;
    let onClick: ((e: Event) => void) | null = null;
    let onLeave: (() => void) | null = null;
    let onInput: ((e: Event) => void) | null = null;
    let onHide: (() => void) | null = null;
    let onOnline: (() => void) | null = null;
    let timerInterval: number | null = null;
    let expiryRefreshTimeout: number | null = null;
    let pauseSectionTimers: () => void = () => {};

    (async () => {
      const [{ createRunner, splitStem, md, esc, formatCourseExplanation, KEYS, DANG }, CW, RD, LD, PD, rawCR, apiReady] = await Promise.all([
        import(/* webpackIgnore: true */ '/js/course-runner.js' as any),
        import(/* webpackIgnore: true */ '/js/course-writing.js' as any),
        import(/* webpackIgnore: true */ '/js/course-reading.js' as any),
        import(/* webpackIgnore: true */ '/js/course-listening.js' as any),
        import(/* webpackIgnore: true */ '/js/course-pronunciation.js' as any),
        // Bộ vẽ báo cáo — CHUNG với mặt đọc của giáo viên.
        import(/* webpackIgnore: true */ '/js/course-report.js' as any),
        whenGlobalReady(
          () => typeof window.api?.get === 'function',
          'window.api (course exercises)',
        ),
      ]);
      if (disposed) return;
      const CR = {
        ...rawCR,
        renderReport: (data: any, opts: Record<string, any> = {}) => rawCR.renderReport(data, {
          resolveAxisLink: (axis: string) => fixLink({ title: axis, code: axis }),
          ...opts,
        }),
      };
      const api = apiReady ? window.api : null;

      const $ = (id: string) => document.getElementById(id);
      function setSaveState(state: 'idle' | 'saving' | 'saved' | 'error', message?: string) {
        const note = $('cx-save-note');
        const label = $('cx-save-note-text');
        if (!note || !label) return;
        const copy = {
          idle: SAVE_NOTE_IDLE,
          saving: 'Đang lưu tiến độ…',
          saved: 'Đã lưu tiến độ',
          error: 'Chưa lưu được tiến độ',
        };
        note.dataset.state = state;
        label.textContent = message || copy[state];
      }

      function passingAttemptLabel(v: any) {
        if (v.phase === 'retake') {
          return ` · đạt ở revision lần ${Math.max(1, Number(v.retakes) || 1)}`;
        }
        return ' · đạt ở full session';
      }

      function timedVerdictTotal(v: any) {
        const fullTotal = Math.max(0, Number(runner.total) || 0);
        if (v?.phase !== 'retake') return fullTotal;
        let quizSection = null;
        for (const row of (Array.isArray(v.sections) ? v.sections : [])) {
          if (row?.key === 'quiz') { quizSection = row; break; }
        }
        const sectionTotal = Number(quizSection?.total);
        if (Number.isFinite(sectionTotal) && sectionTotal > 0) {
          return Math.min(fullTotal, Math.floor(sectionTotal));
        }
        return Math.min(fullTotal, Math.max(1, Number(v.retake_size) || fullTotal));
      }

      // Huy hiệu "Không thể kết nối để lưu" chỉ dành cho lỗi kết nối/lưu thật.
      // Đường dẫn thiếu bài hay máy chủ từ chối (4xx) thì chưa có gì để lưu —
      // huy hiệu đỏ ở đó đẩy học viên đi kiểm tra mạng vô ích (UIA-1030-01).
      // `badge` thay câu trên huy hiệu khi lỗi lưu không phải do mạng (PC-J315).
      const fail = (msg: string, opts: { connection?: boolean; badge?: string } = {}) => {
        const l = $('cx-loading'); if (l) l.hidden = true;
        clearErrorActions();
        const e = $('cx-error'); if (e) { e.hidden = false; e.textContent = msg; }
        if (opts.connection === false) {
          const note = $('cx-save-note'); if (note) note.hidden = true;
          return;
        }
        setSaveState('error', opts.badge || 'Không thể kết nối để lưu');
      };
      // Nút/link đặt NGAY SAU `#cx-error`, không nằm trong nó: vùng báo lỗi chỉ
      // chứa câu báo lỗi, trình đọc màn hình không đọc lẫn chữ của nút
      // (PC-J323/J328). Mỗi loại chỉ một cái; thứ tự: tải lại rồi Về Lớp học.
      const placeErrorAction = (action: HTMLElement, kind: 'retry' | 'back') => {
        const box = $('cx-error');
        if (!box) return;
        document.querySelector(`[data-cx-error-action="${kind}"]`)?.remove();
        action.classList.add('cx-error-action');
        action.dataset.cxErrorAction = kind;
        const retry = kind === 'back'
          ? document.querySelector('[data-cx-error-action="retry"]') : null;
        (retry || box).insertAdjacentElement('afterend', action);
      };
      const appendBackToClass = () => {
        const back = document.createElement('a');
        back.className = 'av-button av-button-primary';
        back.href = '/course/assigned';
        back.textContent = 'Về Lớp học';
        placeErrorAction(back, 'back');
      };
      const appendRetry = () => {
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'av-button av-button-primary';
        retry.textContent = 'Thử tải lại tiến độ';
        retry.onclick = () => window.location.reload();
        placeErrorAction(retry, 'retry');
      };
      // Bộ nhớ trình duyệt bị chặn/hỏng không phải lỗi mạng (PC-J315/J323).
      const STORAGE_BADGE = 'Không lưu được trên trình duyệt này';
      const STORAGE_MESSAGE = 'Không lưu được trên trình duyệt này. '
        + 'Hãy tắt chế độ ẩn danh hoặc thử trình duyệt khác.';

      if (!api) return fail('Không tải được thành phần kết nối. Hãy tải lại trang.');
      const courseApi = api;

      const bankId = new URLSearchParams(location.search).get('bank');
      const requestedView = new URLSearchParams(location.search).get('view');
      const requestedItem = new URLSearchParams(location.search).get('class_item');
      // G02-T11 (mục 5.3): a link that names no bank goes back to Lớp học,
      // which says so in one line (RedirectNotice).
      if (!bankId) {
        leaveForParent('/course/assigned');
        return;
      }

      // Chính getter `window.localStorage` có thể ném SecurityError (chặn dữ
      // liệu trang, một số chế độ ẩn danh). Ném ở đây mà không bắt thì trang
      // kẹt mãi ở "Đang mở bài tập…" (PC-J323).
      let storage: Storage;
      try {
        storage = window.localStorage;
      } catch {
        fail(STORAGE_MESSAGE, { badge: STORAGE_BADGE });
        appendRetry();
        return;
      }

      runner = createRunner({
        api: courseApi,
        storage,
        userId: user.id,
        onSuperseded() {
          if (disposed) return;
          setSaveState('saving', 'Lượt làm đã đổi · đang tải tiến độ mới nhất…');
          window.location.reload();
        },
      });
      try {
        await runner.load(bankId, {
          reviewOnly: requestedView === 'writing' && Boolean(requestedItem),
          assignmentItemId: requestedItem,
        });
      } catch (err: any) {
        if (disposed) return;
        // Bank chưa có câu hỏi: tải lại cũng không ra câu nào, chẳng có gì để lưu.
        if (err?.code === 'bank_empty') {
          fail('Bài tập này chưa có câu hỏi.', { connection: false });
          appendBackToClass();
          return;
        }
        // `api.js` gắn `.status` khi máy chủ ĐÃ trả lời; 4xx (không có bài,
        // không có quyền…) là từ chối, không phải mất kết nối. 408 (hết giờ chờ)
        // và 429 (gửi quá nhanh) là lỗi tạm thời: thử lại được, giữ huy hiệu.
        const status = Number(err?.status);
        const refused = status >= 400 && status < 500 && status !== 408 && status !== 429;
        const openError = learnerErrorMessage(err, 'Chưa mở được bài tập.');
        if (openError === null) return;
        fail('Không mở được bài tập: ' + openError, {
          connection: !refused,
          badge: err?.code === 'storage_unavailable' ? STORAGE_BADGE : undefined,
        });
        appendRetry();
        return;
      }
      if (disposed) return;
      const title = $('cx-title');
      if (title) title.textContent = runner.bank.title || COURSE_TITLE;
      const titleMeta = $('cx-title-meta');
      const shortReading = runner.bank?.meta?.short_reading;
      const shortListening = runner.bank?.meta?.short_listening;
      const liveReadingCount = Array.isArray(shortReading?.question_groups)
        ? shortReading.question_groups.reduce((total: number, group: any) => (
          total + (Array.isArray(group?.questions) ? group.questions.length : 0)
        ), 0) : 0;
      const liveListeningCount = Array.isArray(shortListening?.sections)
        ? shortListening.sections.reduce((total: number, section: any) => (
          total + (Array.isArray(section?.questions) ? section.questions.length : 0)
        ), 0) : 0;
      const assignedSectionCounts = runner.mastery?.section_counts;
      const hasSectionSnapshot = assignedSectionCounts
        && typeof assignedSectionCounts === 'object'
        && Object.keys(assignedSectionCounts).length > 0;
      function assignedSectionCount(name: string, liveCount: number) {
        if (!hasSectionSnapshot) return liveCount;
        const amount = Number(assignedSectionCounts[name]);
        return Number.isInteger(amount) && amount > 0 ? amount : 0;
      }
      const quizCount = assignedSectionCount('quiz', runner.total);
      const writingCount = assignedSectionCount(
        'writing', runner.hasWriting ? runner.writing.length : 0,
      );
      const readingCount = assignedSectionCount('reading', liveReadingCount);
      const listeningCount = assignedSectionCount('listening', liveListeningCount);
      const initialPronunciationCount = assignedSectionCount('pronunciation', 0);
      function renderTitleMeta(pronunciationCount = 0) {
        if (!titleMeta) return;
        const totalCount = quizCount + writingCount + readingCount
          + listeningCount + pronunciationCount;
        const parts = [`${quizCount} câu trắc nghiệm`];
        if (writingCount) parts.push(`${writingCount} câu tự luận`);
        if (readingCount) parts.push(`${readingCount} câu đọc hiểu`);
        if (listeningCount) parts.push(`${listeningCount} câu nghe hiểu`);
        if (pronunciationCount) parts.push(`${pronunciationCount} câu phát âm`);
        titleMeta.textContent = `${totalCount} câu tất cả · ${parts.join(' · ')}`
          + '. Trắc nghiệm hiện giải thích ngay sau mỗi câu.';
      }
      renderTitleMeta(initialPronunciationCount);

      // Một bank có thể được giao nhiều lần. Draft và mọi review phải bám đúng
      // item canonical mà server vừa trả, không dùng chung theo bank.
      const sectionAssignmentItem = requestedItem || runner.mastery?.item_id || null;

      const reading = RD.createReading({
        api: courseApi, storage, userId: user.id,
        assignmentItemId: sectionAssignmentItem,
      });
      reading.load(runner.bank);
      const listening = LD.createListening({
        api: courseApi, storage, userId: user.id,
        assignmentItemId: sectionAssignmentItem,
      });
      listening.load(runner.bank);
      pronunciation = PD.createPronunciation({
        api: courseApi, userId: user.id, assignmentItemId: sectionAssignmentItem,
      });
      let pronunciationReady = false;
      const pronunciationLoaded = pronunciation.load(bankId)
        .then(() => {
          pronunciationReady = true;
          if (disposed) return;
          if (pronunciation.exists) {
            renderTitleMeta(assignedSectionCount(
              'pronunciation', pronunciation.count,
            ));
          }
        })
        .catch(() => { pronunciationReady = false; });

      // Phần tự luận nạp RIÊNG và không chặn phần trắc nghiệm: nó chỉ cần thiết
      // khi học viên đã đi hết các chặng, còn một lỗi ở đây không được làm cả
      // bài tập không mở được.
      writing = CW.createWriting({
        api: courseApi, storage,
        // localStorage là bộ nhớ CHUNG của trình duyệt: hai học viên dùng chung
        // một máy mà khoá nháp chỉ theo bank sẽ mở ra bài của nhau.
        userId: user.id,
        // Đọc lại nháp trên máy chủ giữa chừng: vẽ lại đúng câu vừa đổi, và
        // không bao giờ ghi vào ô đang có con trỏ.
        focusedQid: () => (document.activeElement as HTMLElement | null)
          ?.closest?.<HTMLElement>('.cw-write')?.dataset.qid ?? null,
        onMerge: (changed: string[]) => { if (!disposed) redrawWritingCards(changed); },
        onStale: (reason: string, { unsent }: { unsent: boolean }) => {
          if (!disposed) void reloadStaleWriting(reason, unsent);
        },
        onChecking: ({ grading }: { grading: boolean }) => {
          if (disposed) return;
          const note = $('cw-revise-note') || $('cw-note');
          if (!note) return;
          note.setAttribute('role', 'status');
          note.textContent = grading
            ? 'Bài đã tới máy chủ, đang chấm…'
            : 'Mất kết nối. Đang kiểm tra bài đã tới máy chủ chưa…';
        },
      });
      // Chỉ tự kiểm tra lại một lần cho mỗi lượt rơi vào trạng thái "chưa rõ".
      let autoRechecked = false;
      let writingReady = false;
      // Giữ LỜI HỨA, không chỉ một cờ. Màn kết luận có thể vẽ TRƯỚC khi lượt
      // nạp này xong (khôi phục từ localStorage, hoặc mạng chậm) — lúc ấy một
      // cờ `false` làm nút "Làm phần tự luận" biến mất vĩnh viễn cho tới khi
      // học viên tự tải lại trang và thắng cuộc đua (codex #935).
      // Phần tự luận bám đúng item như ba phần kia. Nạp không kèm item thì
      // server tự chọn bài mới nhất chưa xong, và khi cùng bank được giao hai
      // lần, bài làm sẽ đổ sang lần giao khác với lần học viên đã mở.
      const writingLoaded = writing.load(bankId, runner.reviewOnly ? requestedItem : sectionAssignmentItem)
        .then(() => { writingReady = true; })
        .catch(() => { writingReady = false; });

      type CourseSection = 'reading' | 'listening' | 'writing' | 'pronunciation';
      let activeSection: CourseSection | null = null;
      pauseSectionTimers = () => {
        reading.setActive(false);
        listening.setActive(false);
        writing.setActive(false);
        pronunciation.setActive(false);
      };
      function syncSectionTimers() {
        pauseSectionTimers();
        if (document.visibilityState === 'hidden' || !activeSection) return;
        if (activeSection === 'reading') reading.setActive(true);
        if (activeSection === 'listening') listening.setActive(true);
        if (activeSection === 'writing') writing.setActive(true);
        if (activeSection === 'pronunciation') pronunciation.setActive(true);
      }
      const setActiveSection = (section: CourseSection | null) => {
        activeSection = section;
        syncSectionTimers();
      };

      // ── Vẽ ──────────────────────────────────────────────────────────────
      const dots = (n: number) => {
        let out = '';
        for (let i = 1; i <= 3; i++) out += `<i${i <= (n || 1) ? ' data-on' : ''}></i>`;
        return `<span class="cx-level" aria-label="Mức ${n || 1} trên 3">${out}</span>`;
      };

      function renderStage() {
        const qs = runner.stageQuestions();
        const marks = runner.marks;
        const el = $('cx-stage'); if (el) el.hidden = false;
        // Bài kiểm tra lại KHÔNG phải "chặng 11": gọi tên nó ra để học viên
        // biết mình đang ở đâu và vì sao chỉ có một chặng.
        const dueAt = formatDeadlineDate(runner.mastery?.due_at);
        const due = dueAt ? ` · hạn ${dueAt}` : '';
        $('cx-stage-label')!.innerHTML = (runner.mode === 'retake'
          ? `<strong>Revision · lần ${runner.retakeNo}</strong>`
          : `Chặng <strong>${runner.stage + 1}/${runner.stageCount}</strong>`
            + (runner.mastery && runner.mastery.passed_at
              ? ' <span class="cx-passbadge">✓ đã đạt</span>' : '')) + esc(due);
        $('cx-stage-ticks')!.innerHTML = qs.map((_q: any, i: number) => {
          const s = marks[i] || (i === runner.at ? 'now' : '');
          return `<i${s ? ` data-s="${s}"` : ''}></i>`;
        }).join('');
      }

      function renderQuestion() {
        setActiveSection(null);
        const readingBox = $('cx-reading'); if (readingBox) readingBox.hidden = true;
        const listeningBox = $('cx-listening'); if (listeningBox) listeningBox.hidden = true;
        const pronunciationBox = $('cx-pronunciation'); if (pronunciationBox) pronunciationBox.hidden = true;
        const q = runner.current();
        if (!q) return renderDone();
        setSaveState(runner.sessionFailed ? 'error'
          : runner.pendingCount ? 'saving' : 'idle');
        runner.show();
        const { ask, spec } = splitStem(q.prompt);
        const isWrite = q.type === 'writing';

        let body = '<div class="cx-q__head">'
          + `<span class="cx-question-no">Câu ${runner.at + 1}/${runner.stageQuestions().length}</span>`
          + `<span class="cx-tag"><b>${esc(q.subtype || '')}</b>${esc(DANG[q.subtype] || '')}</span>`
          + dots(q.points) + '</div>'
          + `<p class="cx-q__ask">${md(ask)}</p>`
          + (spec ? `<div class="cx-spec">${md(spec)}</div>` : '')
          + (q.audio_url && !isWrite
            ? '<audio class="cx-question-audio" id="cx-question-audio" controls preload="none" '
              + 'aria-label="Nghe phần tiếng Anh của câu hỏi"></audio>'
            : '');

        if (isWrite) {
          body += '<textarea class="cx-write" id="cx-write" '
            + 'placeholder="Viết câu trả lời của bạn…" aria-label="Câu trả lời"></textarea>'
            + '<div id="cx-selfcheck"></div>';
        } else {
          body += '<div class="cx-opts" id="cx-opts" role="group">'
            + (q.options || []).map((o: string, i: number) =>
              `<button type="button" class="cx-opt" data-i="${i}">`
              + `<span class="cx-opt__key">${KEYS[i]}</span>`
              + `<span class="cx-opt__body"><span class="cx-opt__text">${md(o)}</span></span>`
              + '</button>').join('')
            + '</div>';
        }
        body += '<div id="cx-why" role="status" aria-live="polite" aria-atomic="true"></div>';

        $('cx-q')!.innerHTML = body;
        const questionAudio = $('cx-question-audio') as HTMLAudioElement | null;
        if (questionAudio) questionAudio.src = String(q.audio_url);
        $('cx-q')!.hidden = false;
        $('cx-done')!.hidden = true;
        $('cx-next')!.hidden = false;
        $('cx-next')!.innerHTML = isWrite
          ? '<button class="av-button av-button-primary" id="cx-reveal" type="button">Xem đáp án mẫu</button>'
          : '';
        renderStage();
        window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
      }

      // The click waiting for a server verdict owns the question until it
      // resolves; a second click must not record a second answer.
      let answering = false;
      let lastPicked = -1;

      function markPicked(picked: number) {
        document.querySelectorAll('.cx-opt').forEach((node) => {
          const el = node as HTMLButtonElement;
          el.disabled = true;
          const selected = Number(el.dataset.i) === picked;
          el.dataset.r = selected ? 'selected' : 'off';
          if (selected && !el.querySelector('.cx-opt__state')) {
            el.insertAdjacentHTML('beforeend', '<span class="cx-opt__state">Đã chọn</span>');
          }
        });
      }

      /** Bank course không mang đáp án: chờ máy chủ chấm câu vừa ghi. */
      function renderChecking() {
        $('cx-why')!.innerHTML = '<div class="cx-answer-summary is-sealed" aria-busy="true">'
          + '<div><strong>Đang chấm…</strong>'
          + '<span>Đáp án đã được ghi nhận, đang chờ kết quả từ hệ thống.</span></div></div>';
        $('cx-next')!.innerHTML = '';
        setSaveState('saving', 'Đang gửi đáp án để chấm…');
      }

      async function onAnswered(picked: number) {
        if (answering) return;
        const q = runner.current();
        const serverChecked = runner.answersWithheld && !runner.answersSealed;
        answering = true;
        lastPicked = picked;
        if (serverChecked) {
          markPicked(picked);
          renderChecking();
        }
        let res;
        try { res = await runner.answer(picked); } catch (err: any) {
          answering = false;
          if (disposed) return;
          // Nothing was recorded: draw the question again so it can be chosen.
          const answerError = learnerErrorMessage(err, 'Chưa lưu được đáp án. Hãy chọn lại.');
          if (answerError === null) return;
          renderQuestion();
          setSaveState('error', err?.code === 'storage_unavailable'
            ? STORAGE_MESSAGE
            : answerError);
          return;
        }
        answering = false;
        if (disposed || !res) return;
        renderAnswer(q, picked, res);
      }

      async function retryCheck() {
        if (answering) return;
        const q = runner.current();
        answering = true;
        renderChecking();
        const res = await runner.retryFeedback();
        answering = false;
        if (disposed || !res) return;
        renderAnswer(q, lastPicked, res);
      }

      function renderAnswer(q: any, picked: number, res: any) {
        if (res.pending) {
          // Không chấm khi chưa có kết quả máy chủ; đáp án vẫn nằm trong hàng
          // đợi trên máy nên "Thử lại" gửi lại đúng lượt ấy, không tạo lượt mới.
          markPicked(picked);
          $('cx-why')!.innerHTML = '<div class="cx-answer-summary" data-ok="pending" role="alert">'
            + '<div><strong>Chưa nhận được kết quả chấm</strong>'
            + `<span>${esc(res.error || 'Kiểm tra kết nối rồi thử lại.')}</span></div></div>`;
          $('cx-next')!.innerHTML =
            '<button class="av-button av-button-primary" id="cx-check-retry" type="button">Thử lại</button>';
          setSaveState('error', 'Đáp án vẫn lưu trên máy · chưa chấm được');
          renderStage();
          return;
        }
        if (res.sealed) {
          setSaveState('saving', 'Đã lưu trên máy · đang đồng bộ với máy chủ…');
          markPicked(picked);
          $('cx-why')!.innerHTML = '<div class="cx-answer-summary is-sealed">'
            + '<div><strong>Đã ghi nhận lựa chọn</strong>'
            + '<span>Đáp án và giải thích sẽ mở sau khi bạn nộp toàn bộ bài.</span></div></div>';
          $('cx-next')!.innerHTML =
            '<button class="av-button av-button-primary" id="cx-go" type="button">Câu tiếp</button>';
          renderStage();
          return;
        }
        setSaveState(runner.answersWithheld ? 'saved' : 'saving',
          runner.answersWithheld ? 'Đã lưu và chấm trên hệ thống'
            : 'Đã lưu trên máy · đang đồng bộ với máy chủ…');
        // The key comes from the result (server verdict for Course banks).
        const key = Number.isInteger(res.answer) ? res.answer : -1;
        document.querySelectorAll('.cx-opt').forEach((node) => {
          const el = node as HTMLButtonElement;
          el.disabled = true;
          el.querySelectorAll('.cx-opt__state').forEach((badge) => badge.remove());
          const idx = Number(el.dataset.i);
          const role = idx === key
            ? (idx === picked ? 'hit' : 'key')
            : (idx === picked ? 'miss' : 'off');
          el.dataset.r = role;
          // Chỉ ô ĐÃ CHỌN mới nở bẫy. Bung cả bốn dòng là trả bài về đúng chỗ nó
          // bắt đầu: một đống chữ mà học viên phải tự tìm phần nói về mình.
          if (role === 'miss' && res.trap) {
            el.querySelector('.cx-opt__body')!.insertAdjacentHTML('beforeend',
              `<span class="cx-trap"><b>Vì sao lựa chọn này dễ nhầm</b>${esc(res.trap)}</span>`);
          }
          if (role === 'hit' || role === 'key' || role === 'miss') {
            const label = role === 'hit' ? 'Bạn chọn · Đúng'
              : role === 'key' ? 'Đáp án đúng' : 'Bạn chọn';
            el.insertAdjacentHTML('beforeend', `<span class="cx-opt__state">${label}</span>`);
          }
        });
        const answerText = (key >= 0 && q.options && q.options[key]) || '';
        $('cx-why')!.innerHTML = `<div class="cx-answer-summary" data-ok="${res.correct}">`
          + `<div><strong>${res.correct ? 'Chính xác' : 'Chưa đúng'}</strong>`
          + (key >= 0
            ? `<span>Đáp án đúng: ${esc(KEYS[key])}${answerText ? ` · ${md(answerText)}` : ''}</span>`
            : '')
          + '</div></div>'
          + `<div class="cx-why"><h2 class="cx-why__label">Giải thích</h2>`
          + `<div class="course-explain">${formatCourseExplanation(res.explain)}</div>`
          + (q.item_key ? `<span class="cx-why__axis">Trục: ${esc(q.item_key)}</span>` : '')
          + '</div>';
        $('cx-next')!.innerHTML =
          '<button class="av-button av-button-primary" id="cx-go" type="button">Câu tiếp</button>';
        renderStage();
      }

      function onSelfCheck() {
        const res = runner.selfCheck();
        if (!res) return;
        const ta = $('cx-write') as HTMLTextAreaElement | null;
        if (ta) ta.readOnly = true;
        $('cx-selfcheck')!.innerHTML = '<div class="cx-selfcheck">'
          + '<p><strong>Tự đối chiếu.</strong> Câu này không chấm máy — so bài của bạn '
          + 'với đáp án mẫu bên dưới.</p>'
          + `<div class="course-explain">${formatCourseExplanation(res.explain)}</div>`
          + '</div>';
        $('cx-next')!.innerHTML =
          '<button class="av-button av-button-primary" id="cx-go" type="button">Câu tiếp</button>';
        renderStage();
      }

      async function renderDone() {
        setActiveSection(null);
        const readingBox = $('cx-reading'); if (readingBox) readingBox.hidden = true;
        const listeningBox = $('cx-listening'); if (listeningBox) listeningBox.hidden = true;
        const pronunciationBox = $('cx-pronunciation'); if (pronunciationBox) pronunciationBox.hidden = true;
        setSaveState('saving');
        const res = await runner.finishStage();
        if (disposed) return;
        setSaveState(res.persisted ? 'saved' : 'error');
        const deadlineClosed = !res.persisted
          && /(?:quá|hết) hạn nộp/i.test(String(res.error || ''));
        $('cx-q')!.hidden = true;
        $('cx-next')!.hidden = true;
        $('cx-done')!.hidden = false;
        const accuracy = res.graded ? Math.round((res.right / res.graded) * 100) : 0;
        const sessionName = runner.mode === 'retake'
          ? `Revision · lần ${runner.retakeNo}`
          : res.stageUnknown ? 'Chặng gần nhất' : `Chặng ${runner.stage + 1}`;
        // Không có danh sách trục mà vẫn thiếu câu đúng: mở lại trên máy khác,
        // câu sai không gắn trục, hoặc chưa nhận đủ kết quả chấm. Chỉ nói số câu
        // sai khi số ấy đã chốt.
        const [focusTitle, focusNote] = res.axes.length
          ? ['Trục cần xem lại trong session này', '']
          : res.right >= res.graded
            ? ['Session này không có trục sai', 'Bạn đã trả lời đúng toàn bộ câu trong session.']
            : res.persisted && !res.ungraded
              ? ['Session này còn câu cần xem lại',
                `Bạn chưa đúng ${res.graded - res.right} câu. Trang này chưa hiện được các câu đó thuộc trục nào.`]
              : ['Chưa có đủ kết quả chấm',
                res.persisted || deadlineClosed ? ''
                  : 'Bạn gửi lại kết quả chặng để xem câu nào cần xem lại.'];
        $('cx-done')!.innerHTML = res.sealed
          ? '<section class="cx-session-summary is-sealed">'
            + '<header class="cx-session-summary__head"><div>'
            + '<p class="cx-eyebrow">Đã lưu tiến độ</p>'
            + `<h2>${esc(sessionName)} đã hoàn thành</h2>`
            + `<p>${res.persisted ? 'Các lựa chọn đã được lưu. Kết quả chỉ mở sau khi bạn nộp toàn bộ bài.' : 'Các lựa chọn chưa được lưu lên hệ thống.'}</p>`
            + `</div><div class="cx-done__score">${res.graded}<small> câu</small></div></header></section>`
            + (res.persisted ? ''
              : '<p class="cx-empty">Chưa gửi được kết quả chặng này lên hệ thống — bài làm vẫn còn nguyên ở đây. '
                + esc(res.error || 'Kiểm tra kết nối rồi gửi lại.') + '</p>'
                + '<div class="cx-next cx-next--inline"><button class="av-button av-button-primary" id="cx-resend" type="button">Gửi lại kết quả chặng</button></div>')
            + (!res.persisted ? '' : res.hasMore
              ? '<div class="cx-next cx-next--inline">'
                + `<button class="av-button av-button-primary" id="cx-more" type="button">Làm chặng ${runner.stage + 2}</button></div>`
              : '<div id="cx-verdict"></div>')
          : res.scoreUnknown ? '<div id="cx-verdict"></div>'
          : '<section class="cx-session-summary">'
          + '<header class="cx-session-summary__head"><div>'
          + '<p class="cx-eyebrow">Tổng kết session</p>'
          + `<h2>${esc(sessionName)} đã hoàn thành</h2>`
          + `<p>${res.persisted ? 'Kết quả đã được lưu vào tiến độ của bạn.' : 'Kết quả chưa được lưu lên hệ thống.'}</p>`
          + `</div><div class="cx-done__score">${res.right}<small>/ ${res.graded}</small></div></header>`
          + '<ul class="cx-session-grid">'
          + `<li><span>Độ chính xác</span><b>${accuracy}%</b></li>`
          + `<li><span>Số câu sai</span><b>${Math.max(0, res.graded - res.right)}</b></li>`
          + `<li><span>Trạng thái</span><b>${res.persisted ? 'Đã lưu' : 'Chờ gửi lại'}</b></li>`
          + '</ul>'
          + '<div class="cx-session-focus"><h3>'
          + focusTitle
          + '</h3>'
          + (res.axes.length
            ? '<ul class="cx-axes">' + res.axes.map((a: any) =>
                `<li class="cx-axis"><span>${esc(a.axis)}</span>`
                + `<span class="cx-axis__n">${a.n} câu</span></li>`).join('') + '</ul>'
            : focusNote ? `<p class="cx-verdict__sub">${focusNote}</p>` : '')
          + '</div></section>'
          // Chặng chưa tới máy chủ thì KHÔNG cho đi tiếp: đi tiếp là mang theo
          // một lỗ không vá được và verdict phủ-đủ-đề sẽ bác cả lượt ở phút
          // chót. Bài làm còn nguyên trong bộ nhớ — gửi lại là một lần thật.
          + (res.persisted ? ''
            : deadlineClosed
              ? '<p class="cx-empty">Bài này đã hết hạn nộp nên chặng chưa được chốt. '
                + 'Kết quả vẫn còn trên màn hình; hãy liên hệ giáo viên nếu cần gia hạn.</p>'
              : '<p class="cx-empty">Chưa gửi được kết quả chặng này lên hệ thống — '
                + 'bài làm vẫn còn nguyên ở đây. '
                + esc(res.error || 'Kiểm tra kết nối rồi gửi lại.') + '</p>'
                + '<div class="cx-next cx-next--inline">'
                + '<button class="av-button av-button-primary" id="cx-resend" type="button">'
                + 'Gửi lại kết quả chặng</button></div>')
          + (!res.persisted ? ''
            : res.hasMore
              ? '<div class="cx-next cx-next--inline">'
                + `<button class="av-button av-button-primary" id="cx-more" type="button">Làm chặng ${runner.stage + 2}</button></div>`
              : '<div id="cx-verdict"></div>');
        renderStage();
        // Hết lượt (chặng cuối, hoặc xong bài kiểm tra lại) → xét đạt. Sau khi
        // markup ở trên đã vào DOM, vì kết quả vẽ vào #cx-verdict. Chỉ xét khi
        // chặng đã THẬT SỰ tới máy chủ.
        if (res.persisted && !res.hasMore) renderVerdict();
      }

      let lastVerdict: any = null;

      const completedReviewSections = new Set<string>(
        Array.isArray(runner.mastery?.completed_sections)
          ? runner.mastery.completed_sections : [],
      );
      const reviewSectionCompleted = (key: CourseSection) => completedReviewSections.has(key);

      /**
       * Màn kết luận. Ba trạng thái, không trạng thái nào im lặng:
       * đang xét → ĐẠT (chốt bài) → hoặc CHƯA ĐẠT kèm đúng một việc phải làm.
       */
      async function renderVerdict() {
        setActiveSection(null);
        const box = $('cx-verdict'); if (!box) return;
        box.innerHTML = '<p class="cx-empty">Đang xét kết quả…</p>';
        // Chờ phần tự luận biết mình có gì trước khi vẽ — nút của nó nằm trong
        // chính khối này. Hỏng thì `catch` ở trên đã nuốt, nên không treo.
        await writingLoaded;
        await pronunciationLoaded;
        if (disposed) return;
        let v: any = null;
        try {
          v = await runner.verdict();
        } catch (err: any) {
          if (disposed) return;
          // Xét hỏng KHÔNG được đọc thành "chưa đạt" — đó là hai câu khác nhau.
          const verdictError = learnerErrorMessage(err, 'Không xét được kết quả.');
          if (verdictError === null) return;
          const message = String(err?.message || '');
          const needsFullRetryOpen = message.includes('Hãy mở lượt làm lại mới');
          box.innerHTML = '<div class="cx-verdict" data-v="wait">'
            + `<p class="cx-verdict__sub">Chưa xét được kết quả: ${esc(verdictError)}</p>`
            + (needsFullRetryOpen
              ? '<button class="av-button av-button-primary" id="cx-retry-full" type="button">Mở lượt mới</button>'
              : '<button class="av-button" id="cx-verdict-retry" type="button">Xét lại</button>')
            + '</div>';
          return;
        }
        if (disposed) return;
        lastVerdict = v;
        if (v?.state === 'awaiting_release') {
          const answered = typeof v.answered_count === 'number' ? v.answered_count : null;
          const blank = typeof v.blank_count === 'number' ? v.blank_count : null;
          const detail = answered !== null
            ? `Đã trả lời ${answered} câu${blank ? ` · ${blank} câu bỏ trống` : ''}.`
            : '';
          box.innerHTML = '<div class="cx-verdict" data-v="wait">'
            + '<p class="cx-verdict__title">Đã nộp bài · chờ giáo viên công bố</p>'
            + `<p class="cx-verdict__sub">${esc(detail || 'Kết quả sẽ hiện sau khi giáo viên công bố.')}</p>`
            + '<a class="av-button av-button-secondary" href="/course/assigned">Quay lại Lớp học</a>'
            + '</div>';
          return;
        }
        const sectionRows = Array.isArray(v.sections) ? v.sections : [];
        const sectionOf = (key: string) => sectionRows.find((row: any) => row.key === key);
        const writingSection = sectionOf('writing');
        const readingSection = sectionOf('reading');
        const listeningSection = sectionOf('listening');
        const pronunciationSection = sectionOf('pronunciation');
        const writingDone = writingSection?.completed === true;
        const readingDone = readingSection?.completed === true;
        const listeningDone = listeningSection?.completed === true;
        const pronunciationDone = pronunciationSection?.completed === true;
        // Còn phần tự luận thì nói ra — dù đạt hay chưa. Học viên đi hết mười
        // chặng rồi dừng ở đây sẽ không bao giờ biết còn mười câu nữa.
        // `sectionRows` là shape ĐÃ CHỤP lúc giao. Bank live có thể được thêm
        // một phần sau đó; phần mới không thuộc bài này và không được mọc nút.
        const more = (writingSection && writingReady && runner.hasWriting
          && !writingDone && !writing.submitted)
          ? '<button class="av-button av-button-primary" id="cx-writing" type="button">'
            + `Làm phần tự luận (${runner.writing.length} câu)</button>`
          : (writingSection && writingReady && writing.submitted
              ? '<button class="av-button av-button-secondary" id="cx-writing" type="button">Xem phần tự luận đã chấm</button>'
              : '');
        const readMore = readingSection && reading.exists
          ? '<button class="av-button av-button-secondary" id="cx-reading-open" type="button">'
            + (readingDone ? 'Xem lại bài đọc đã nộp'
              : `Làm bài đọc ngắn (${reading.count} câu)`)
            + '</button>' : '';
        const listenMore = listeningSection && listening.exists
          ? '<button class="av-button av-button-secondary" id="cx-listening-open" type="button">'
            + (listeningDone ? 'Xem lại bài nghe đã nộp'
              : `Làm bài nghe (${listening.count} câu)`)
            + '</button>' : '';
        const pronunciationMore = pronunciationSection && pronunciationReady
          && pronunciation.exists
          ? '<button class="av-button av-button-secondary" id="cx-pronunciation-open" type="button">'
            + (pronunciation.completed ? 'Xem kết quả phát âm'
              : pronunciationDone ? `Tiếp tục luyện phát âm (${pronunciation.count} câu)`
                : `Luyện phát âm (${pronunciation.count} câu)`)
            + '</button>' : '';
        // XEM LẠI BÀI CHỈ MỞ SAU KHI ĐÃ ĐẠT.
        //
        // Màn này phát ra đáp án đúng của từng câu kèm lời giải, mà kỳ kiểm tra
        // lại bốc mẫu từ chính bộ câu ấy. Mở trước khi đạt là đưa trọn bộ đáp án
        // cho một em sắp phải làm lại — và "đạt" sau đó không còn nghĩa gì.
        //
        // Đây là ĐỔI so với trước: bản cũ mở báo cáo ở cả hai kết luận, kể cả
        // khi chưa đạt. Máy chủ cũng chặn (`locked`), nên nút này chỉ là lớp
        // ngoài — bỏ nút đi vẫn không đọc được.
        // HAI MỨC, nên nút mở ở CẢ HAI kết luận — chỉ khác nó dẫn tới đâu.
        //
        // Chưa đạt: máy chủ cắt phần lộ đáp án và chỉ trả trục. Em chưa đạt
        // mới là em cần biết mình yếu chỗ nào nhất; khoá cả hai mức là sai
        // chiều (bản #964 khoá cả hai).
        const seeReport = runner.total
          ? '<button class="av-button av-button-secondary" id="cx-see-report" type="button">'
            + (v.passed || v.result_only ? 'Tự review từng câu' : 'Xem mình yếu trục nào')
            + '</button>'
          : '';
        const history = CR.renderAttemptHistory(v.history || []);
        const writingOnly = !runner.total && runner.hasWriting;
        const sectionCeiling = v.retry_reason === 'section_ceiling';
        if (v.timed_out) {
          const timedTotal = timedVerdictTotal(v);
          box.innerHTML = '<div class="cx-verdict" data-v="timed-out">'
            + '<div class="cx-verdict__hero"><div>'
            + '<p class="cx-verdict__eyebrow">Đã hết thời gian</p>'
            + '<p class="cx-verdict__title">Hệ thống đã thu bài theo phần bạn kịp hoàn thành</p>'
            + `<p class="cx-verdict__sub">Điểm được tính trên toàn bộ ${timedTotal} câu của lượt này.</p>`
            + `</div><div class="cx-verdict__score">${v.pct}%</div></div>`
            + '<div class="cx-verdict__body"><div class="cx-verdict__actions">'
            + seeReport + '</div>' + history + '</div></div>';
          return;
        }
        if (v.completed === false) {
          const finished = sectionRows.filter((row: any) => row.completed).length;
          const total = sectionRows.length;
          box.innerHTML = '<div class="cx-verdict" data-v="progress">'
            + '<div class="cx-verdict__hero"><div>'
            + '<p class="cx-verdict__eyebrow">Đang hoàn thành bài tập</p>'
            + `<p class="cx-verdict__title">Đã xong ${finished}/${total} phần</p>`
            + '<p class="cx-verdict__sub">Bài đang được lưu nhẹ. Hệ thống chỉ kết luận đạt hoặc chưa đạt sau khi đủ tất cả các phần.</p>'
            + `</div><div class="cx-verdict__score">${finished}<small>/ ${total}</small></div></div>`
            + '<div class="cx-verdict__body">'
            + `<progress class="cx-completion-progress" max="${total}" value="${finished}" aria-label="Tiến độ hoàn thành ${finished} trên ${total} phần">${finished}/${total}</progress>`
            + '<ol class="cx-section-checklist">'
            + sectionRows.map((row: any) => `<li data-complete="${row.completed}"><span>${row.completed ? '✓' : '○'}</span><div><strong>${esc(row.label)}</strong><small>${row.completed ? `${row.pct == null ? 'Đã lưu' : `${Math.round(row.pct)}%`} · ${row.carried ? 'giữ từ lượt trước' : `${Math.round((row.duration_sec || 0) / 60)} phút`}` : `Chưa hoàn thành · trọng số ${Math.round(row.weight || 0)}%`}</small></div></li>`).join('')
            + '</ol><div class="cx-verdict__actions">' + more + readMore + listenMore + pronunciationMore
            + '</div>' + history + '</div></div>';
          return;
        }
        if (v.result_only && v.next_action === 'completed') {
          box.innerHTML = '<div class="cx-verdict" data-v="completed">'
            + '<div class="cx-verdict__hero"><div>'
            + '<p class="cx-verdict__eyebrow">Đã hoàn thành</p>'
            + '<p class="cx-verdict__title">Kết quả một lượt của bạn đã được ghi nhận</p>'
            + '<p class="cx-verdict__sub">Bài này không có lượt làm lại. Bạn có thể xem đáp án và giải thích ngay bên dưới.</p>'
            + `</div><div class="cx-verdict__score">${v.pct}%</div></div>`
            + '<div class="cx-verdict__body"><div class="cx-verdict__actions">'
            + seeReport + more + readMore + listenMore + pronunciationMore
            + '</div>' + history + '</div></div>';
          void showReport({ scroll: false });
        } else if (v.passed) {
          box.innerHTML = '<div class="cx-verdict" data-v="pass">'
            + '<div class="cx-verdict__hero"><div>'
            + '<p class="cx-verdict__eyebrow">Kết quả cuối</p>'
            + '<p class="cx-verdict__title">Bạn đã đạt bài tập buổi này</p>'
            + `<p class="cx-verdict__sub">Ngưỡng của lớp: ${v.threshold}%`
            + passingAttemptLabel(v)
            + '</p></div>'
            + `<div class="cx-verdict__score">${v.pct}%</div></div>`
            + '<div class="cx-verdict__body"><h3>Bước tiếp theo</h3>'
            + '<ul class="cx-verdict__steps">'
            + '<li data-step="1">Review từng câu để đối chiếu lựa chọn, đáp án đúng và lời giải.</li>'
            + '<li data-step="2">Lịch sử full session và revision được giữ nguyên bên dưới.</li>'
            + '</ul><div class="cx-verdict__actions">' + seeReport + more + readMore + listenMore + pronunciationMore + '</div>'
            + history + '</div></div>';
          // Đã đạt thì phần chữa bài là bước học tiếp theo, không đứng sau một
          // cú bấm. Nạp sẵn bên dưới nhưng giữ kết luận đạt trong khung nhìn.
          void showReport({ scroll: false });
        } else if (v.next_action === 'review') {
          box.innerHTML = '<div class="cx-verdict" data-v="closed">'
            + '<div class="cx-verdict__hero"><div>'
            + '<p class="cx-verdict__eyebrow">Đã hết thời gian</p>'
            + '<p class="cx-verdict__title">Kết quả đã được chốt ở chế độ chỉ xem</p>'
            + `<p class="cx-verdict__sub">Điểm hiện tại ${v.pct}% · ngưỡng đạt ${v.threshold}%. Không thể mở thêm revision hoặc lượt làm lại sau thời hạn.</p>`
            + `</div><div class="cx-verdict__score">${v.pct}%</div></div>`
            + '<div class="cx-verdict__body"><div class="cx-verdict__actions">'
            + seeReport + more + readMore + listenMore + pronunciationMore
            + '</div>' + history + '</div></div>';
        } else if (v.next_action === 'retry_full') {
          box.innerHTML = '<div class="cx-verdict" data-v="fail-full">'
            + '<div class="cx-verdict__hero"><div>'
            + `<p class="cx-verdict__eyebrow">${writingOnly ? 'Chưa đạt · cần làm lại lượt mới' : 'Chưa đạt · cần làm lại full session'}</p>`
            + `<p class="cx-verdict__title">${writingOnly
              ? 'Chưa đạt ngưỡng — cần làm lại lượt mới'
              : sectionCeiling
                ? 'Revision Quiz không thể đưa tổng điểm tới ngưỡng'
                : 'Điểm hiện tại chưa vào vùng gần đạt'}</p>`
            + `<p class="cx-verdict__sub">${writingOnly
              ? `Điểm hiện tại ${v.pct}% · cần ${v.threshold}% để đạt.`
              : sectionCeiling
                ? `Quiz revision chỉ thay điểm Quiz; các phần còn lại giữ nguyên. Điểm hiện tại ${v.pct}% · cần ${v.threshold}%.`
                : `Gần đạt bắt đầu từ ${v.near_threshold}% · ngưỡng đạt ${v.threshold}%.`}</p>`
            + `</div><div class="cx-verdict__score">${v.pct}%</div></div>`
            + '<div class="cx-verdict__body"><h3>Bạn cần làm gì?</h3>'
            + '<ul class="cx-verdict__steps">'
            + (writingOnly
              ? '<li data-step="1">Đọc kỹ phản hồi và câu mẫu từ lượt cũ trước khi viết lại.</li>'
                + '<li data-step="2">Bắt đầu lượt mới để viết và nộp lại toàn bộ các câu.</li>'
              : sectionCeiling
                ? '<li data-step="1">Xem điểm từng phần để biết phần ngoài Quiz nào đang giới hạn điểm tổng.</li>'
                  + `<li data-step="2">Bắt đầu lại toàn bộ ${runner.stageCount} chặng và nộp lại các phần của lượt mới.</li>`
                : `<li data-step="1">Xem bảng trục yếu để biết phần nào cần ôn trước.</li>`
                  + `<li data-step="2">Bắt đầu lại toàn bộ ${runner.stageCount} chặng; revision ${v.retake_size} câu chưa mở ở mức điểm này.</li>`)
            + '</ul>'
            + '<p class="cx-retry-warning"><strong>Lưu ý khi làm lại:</strong> '
            + 'lượt mới không cộng dồn đáp án từ lượt cũ. Tiến độ cũ vẫn nằm trong lịch sử, '
            + (writingOnly
              ? 'và bạn sẽ làm lại toàn bộ các câu của bài tập.'
              : 'nhưng bạn cần hoàn thành lại toàn bộ câu của full session.')
            + '</p><div class="cx-verdict__actions">'
            + '<button class="av-button av-button-primary" id="cx-retry-full" type="button">'
            + `${writingOnly ? 'Bắt đầu lượt mới' : 'Bắt đầu full session mới'}</button>` + seeReport + more + readMore + listenMore + pronunciationMore + '</div>'
            + history + '</div></div>';
        } else {
          box.innerHTML = '<div class="cx-verdict" data-v="fail">'
            + '<div class="cx-verdict__hero"><div>'
            + '<p class="cx-verdict__eyebrow">Gần đạt · đã mở revision</p>'
            + `<p class="cx-verdict__title">Bạn đủ điều kiện làm revision ${v.retake_size} câu</p>`
            + `<p class="cx-verdict__sub">Điểm hiện tại ${v.pct}% · cần ${v.threshold}% để đạt.</p>`
            + `</div><div class="cx-verdict__score">${v.pct}%</div></div>`
            + '<div class="cx-verdict__body"><h3>Revision hoạt động như thế nào?</h3>'
            + '<ul class="cx-verdict__steps">'
            + `<li data-step="1">Hệ thống chọn ngẫu nhiên ${v.retake_size} câu từ bộ đề.</li>`
            + '<li data-step="2">Thứ tự câu và đáp án được trộn lại; kết quả revision được chấm như một lượt riêng.</li>'
            + '</ul>'
            + '<p class="cx-retry-warning"><strong>Trước khi bắt đầu:</strong> '
            + `hãy hoàn thành đủ ${v.retake_size} câu trong revision. Đáp án của full session cũ `
            + 'không được cộng vào lượt này.</p>'
            + '<div class="cx-verdict__actions">'
            + '<button class="av-button av-button-primary" id="cx-retake" type="button">'
            + `Bắt đầu revision (${v.retake_size} câu)</button>` + seeReport + more + readMore + listenMore + pronunciationMore + '</div>'
            + history + '</div></div>';
        }
      }

      /**
       * Báo cáo: yếu trục nào, sai câu nào, chọn nhầm phương án nào.
       *
       * Nạp LÚC CẦN, không nạp sẵn: phần lớn lượt mở bài tập là để LÀM bài, và
       * một lượt gọi mạng lúc mở trang làm chậm đúng thứ học viên đang chờ.
       */
      let reportLoad: Promise<void> | null = null;
      let reportSeq = 0;

      async function showReport(options: { scroll?: boolean } = {}) {
        setActiveSection(null);
        const box = $('cx-report');
        if (!box) return;
        box.hidden = false;
        if (box.dataset.crReady !== '1' && !reportLoad) {
          const seq = ++reportSeq;
          box.innerHTML = '<p class="cx-empty">Đang dựng phần tự review…</p>';
          reportLoad = (async () => {
            try {
              const d = await courseApi.get<{ stale?: boolean }>('/api/quiz/course/report?bank_id='
                + encodeURIComponent(bankId!)
                + (runner.reviewOnly && requestedItem
                  ? '&class_item=' + encodeURIComponent(requestedItem) : ''));
              // Nếu người học bắt đầu lượt mới khi request còn đang bay, phần
              // review của lượt cũ không được sống lại sau khi đã bị dọn.
              // Đổi tài khoản thì lượt này đã bị huỷ và khối đã về rỗng; báo
              // cáo của tài khoản trước không được vẽ lên màn của người sau.
              if (disposed || seq !== reportSeq) return;
              box.innerHTML = CR.renderReport(d, { learner: true, verdict: lastVerdict });
              // `stale` là báo cáo đọc thiếu. Không cache để cú bấm kế tiếp
              // gọi lại API và có thể thay bản một phần bằng dữ liệu đầy đủ.
              if (d.stale !== true) box.dataset.crReady = '1';
              else delete box.dataset.crReady;
              CR.bindReport(box);
            } catch (err: any) {
              if (disposed || seq !== reportSeq) return;
              const reportError = learnerErrorMessage(err, 'Không tải được báo cáo.');
              if (reportError === null) return;
              const sep = reportError.endsWith('.') ? ' ' : '. ';
              box.innerHTML = '<p class="cx-empty">Chưa đọc được phần tự review: '
                + esc(reportError) + `${sep}Bấm lại để thử lại.</p>`;
            } finally {
              if (seq === reportSeq) reportLoad = null;
            }
          })();
        }
        if (reportLoad) await reportLoad;
        if (disposed) return;
        if (options.scroll !== false) {
          box.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      }

      /** Màn TỰ LUẬN — cả cụm một lần, nộp một lần. */
      function renderWriting() {
        setActiveSection(writing.submitted ? null : 'writing');
        const readingBox = $('cx-reading'); if (readingBox) readingBox.hidden = true;
        const listeningBox = $('cx-listening'); if (listeningBox) listeningBox.hidden = true;
        const pronunciationBox = $('cx-pronunciation'); if (pronunciationBox) pronunciationBox.hidden = true;
        $('cx-q')!.hidden = true;
        $('cx-next')!.hidden = true;
        const done = $('cx-done')!;
        done.hidden = false;
        // Mở lại màn viết thì về BƯỚC MỘT. "Đã đọc lại rồi" là chuyện của lượt
        // ngồi trước màn hình vừa xong; quay lại sau khi đi xem chỗ khác mà vẫn
        // thấy nút "Nộp luôn" chờ sẵn là dựng lại đúng cú bấm-một-nhát.
        writing.disarm();
        const writingAction = writing.course?.next_action ?? runner.mastery?.course_action;
        const canRetryWritingOnly = !runner.total && runner.hasWriting
          && writing.submitted && !runner.reviewOnly && writingAction === 'retry_full';
        const retryPrimary = !writing.lab || writing.lab.revision_done === true;
        const retryBtn = canRetryWritingOnly
          ? `<button class="av-button ${retryPrimary ? 'av-button-primary' : 'av-button-secondary'}" id="cx-retry-full" type="button">Bắt đầu lượt làm lại mới</button>`
          : '';
        const retryNote = canRetryWritingOnly && retryPrimary
          ? '<p class="cw-unknown">Chưa đạt ngưỡng — bạn có thể bắt đầu lượt làm lại mới để nộp lại từ đầu.</p>'
          : '';
        done.innerHTML = (writing.submitted ? writing.renderUnsentNotice() : '')
          + (writing.submitted ? writing.renderResult() : writing.renderForm())
          + (writing.submitted
            ? runner.reviewOnly
              ? '<div class="cx-next cx-next--inline"><button class="av-button av-button-secondary" id="cx-review-home" type="button">Quay lại tổng kết</button></div>'
              : `${retryNote}<div class="cx-next cx-next--inline">${retryBtn}<button class="av-button av-button-secondary" id="cx-section-home" type="button">Quay lại tổng kết</button></div>`
            : '');
        if (!writing.submitted) syncWritingNote();
        const st = $('cx-stage'); if (st) st.hidden = true;
        window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
      }

      /** Landing chỉ-đọc: giữ cả báo cáo MCQ lẫn phần viết trong tầm tay. */
      function renderReviewHub() {
        setActiveSection(null);
        const q = $('cx-q'); if (q) q.hidden = true;
        const next = $('cx-next'); if (next) next.hidden = true;
        const stageBox = $('cx-stage'); if (stageBox) stageBox.hidden = true;
        const report = $('cx-report'); if (report) report.hidden = true;
        const done = $('cx-done');
        if (!done) return;
        done.hidden = false;
        done.innerHTML = '<div class="cx-verdict" data-v="review">'
          + '<div class="cx-verdict__hero"><div>'
          + '<p class="cx-verdict__eyebrow">Bài đã nộp</p>'
          + '<p class="cx-verdict__title">Kết quả của bạn đã được lưu</p>'
          + '<p class="cx-verdict__sub">Bạn đang ở chế độ chỉ xem; hệ thống sẽ không tạo lượt làm mới.</p>'
          + '</div></div><div class="cx-verdict__body"><div class="cx-verdict__actions">'
          + (runner.total
            ? '<button class="av-button av-button-secondary" id="cx-see-report" type="button">Xem lại bài trắc nghiệm</button>'
            : '')
          + (reviewSectionCompleted('reading')
            ? '<button class="av-button av-button-secondary" id="cx-reading-open" type="button">Xem lại bài đọc đã nộp</button>'
            : '')
          + (reviewSectionCompleted('listening')
            ? '<button class="av-button av-button-secondary" id="cx-listening-open" type="button">Xem lại bài nghe đã nộp</button>'
            : '')
          + (writingReady && writing.submitted
            ? '<button class="av-button av-button-primary" id="cx-writing" type="button">Xem phần tự luận đã chấm</button>'
            : '')
          + '</div></div></div>';
        window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
      }

      function renderExpiryPending(answersOmitted = false) {
        setActiveSection(null);
        const q = $('cx-q'); if (q) q.hidden = true;
        const next = $('cx-next'); if (next) next.hidden = true;
        const stageBox = $('cx-stage'); if (stageBox) stageBox.hidden = true;
        const report = $('cx-report'); if (report) report.hidden = true;
        const done = $('cx-done');
        if (!done) return;
        done.hidden = false;
        done.innerHTML = '<div class="cx-verdict" data-v="expiry-pending">'
          + '<div class="cx-verdict__hero"><div>'
          + '<p class="cx-verdict__eyebrow">Đã hết thời gian</p>'
          + '<p class="cx-verdict__title">Hệ thống đang thu và chốt bài</p>'
          + `<p class="cx-verdict__sub">${answersOmitted
            ? 'Một số câu trả lời chưa kịp được máy chủ nhận trước khi hết giờ nên sẽ không được tính. '
              + 'Trang sẽ tự làm mới để hiển thị kết quả chính thức.'
            : 'Kết quả chưa được ghi xong. Trang sẽ tự làm mới để hiển thị trạng thái chính thức.'}</p>`
          + '</div></div></div>';
        expiryRefreshTimeout = window.setTimeout(() => {
          if (!disposed) window.location.reload();
        }, 5000);
      }

      function renderReading() {
        setActiveSection(reading.revealed ? null : 'reading');
        const listeningBox = $('cx-listening'); if (listeningBox) listeningBox.hidden = true;
        const pronunciationBox = $('cx-pronunciation'); if (pronunciationBox) pronunciationBox.hidden = true;
        $('cx-q')!.hidden = true;
        $('cx-next')!.hidden = true;
        $('cx-done')!.hidden = true;
        $('cx-report')!.hidden = true;
        const box = $('cx-reading')!;
        box.hidden = false;
        box.innerHTML = reading.render();
        const st = $('cx-stage'); if (st) st.hidden = true;
        window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
      }

      async function openReading() {
        const completed = runner.reviewOnly
          ? reviewSectionCompleted('reading')
          : (lastVerdict?.sections || [])
            .some((row: any) => row.key === 'reading' && row.completed === true);
        if (!completed || reading.revealed) return renderReading();
        const box = $('cx-reading')!;
        box.hidden = false;
        box.innerHTML = '<p class="cx-empty">Đang tải bài đọc đã nộp…</p>';
        try {
          await reading.review();
          if (disposed) return;
          renderReading();
        } catch (err: any) {
          if (disposed) return;
          box.innerHTML = '<p class="cx-empty">' + esc(readingReviewError(err)) + '</p>'
            + '<button class="av-button av-button-secondary" id="cr-back" type="button">Quay lại tổng kết</button>';
        }
      }

      async function revealReading() {
        const btn = $('cr-check') as HTMLButtonElement | null;
        if (reading.missing.length) return;
        if (btn) { btn.disabled = true; btn.textContent = 'Đang mở lời giải…'; }
        try {
          await reading.reveal();
          if (disposed) return;
          renderReading();
        } catch (err: any) {
          if (disposed) return;
          if (btn) { btn.disabled = false; btn.textContent = 'Thử mở lời giải lại'; }
          const bar = $('cr-bar');
          if (bar) bar.insertAdjacentHTML('afterbegin',
            `<p class="cr-error">${esc(readingRevealError(err))}</p>`);
        }
      }

      function renderListening() {
        setActiveSection(listening.revealed ? null : 'listening');
        const readingBox = $('cx-reading'); if (readingBox) readingBox.hidden = true;
        const pronunciationBox = $('cx-pronunciation'); if (pronunciationBox) pronunciationBox.hidden = true;
        $('cx-q')!.hidden = true;
        $('cx-next')!.hidden = true;
        $('cx-done')!.hidden = true;
        $('cx-report')!.hidden = true;
        const box = $('cx-listening')!;
        box.hidden = false;
        box.innerHTML = listening.render();
        const st = $('cx-stage'); if (st) st.hidden = true;
        window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
      }

      async function openListening() {
        setActiveSection('listening');
        const readingBox = $('cx-reading'); if (readingBox) readingBox.hidden = true;
        const pronunciationBox = $('cx-pronunciation'); if (pronunciationBox) pronunciationBox.hidden = true;
        $('cx-q')!.hidden = true;
        $('cx-next')!.hidden = true;
        $('cx-done')!.hidden = true;
        $('cx-report')!.hidden = true;
        const box = $('cx-listening')!;
        box.hidden = false;
        box.innerHTML = '<p class="cx-empty">Đang làm mới audio bài nghe…</p>';
        const st = $('cx-stage'); if (st) st.hidden = true;
        window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
        try {
          await listening.refreshAudio();
          if (disposed) return;
          const completed = runner.reviewOnly
            ? reviewSectionCompleted('listening')
            : (lastVerdict?.sections || [])
              .some((row: any) => row.key === 'listening' && row.completed === true);
          if (completed && !listening.revealed) await listening.review();
          if (disposed) return;
          renderListening();
        } catch (err: any) {
          if (disposed) return;
          box.innerHTML = '<p class="cx-empty">' + esc(listeningOpenError(err)) + '</p>'
            + '<button class="av-button av-button-secondary" id="cl-back" type="button">Quay lại tổng kết</button>';
        }
      }

      async function revealListening() {
        const btn = $('cl-check') as HTMLButtonElement | null;
        if (listening.missing.length) return;
        if (btn) { btn.disabled = true; btn.textContent = 'Đang mở đáp án…'; }
        try {
          await listening.reveal();
          if (disposed) return;
          renderListening();
        } catch (err: any) {
          if (disposed) return;
          if (btn) { btn.disabled = false; btn.textContent = 'Thử mở đáp án lại'; }
          const bar = $('cl-bar');
          if (bar) bar.insertAdjacentHTML('afterbegin',
            `<p class="cl-error">${esc(listeningRevealError(err))}</p>`);
        }
      }

      function renderPronunciation() {
        if (!pronunciationVisible) return;
        setActiveSection(pronunciation.completed ? null : 'pronunciation');
        const readingBox = $('cx-reading'); if (readingBox) readingBox.hidden = true;
        const listeningBox = $('cx-listening'); if (listeningBox) listeningBox.hidden = true;
        $('cx-q')!.hidden = true;
        $('cx-next')!.hidden = true;
        $('cx-done')!.hidden = true;
        $('cx-report')!.hidden = true;
        const box = $('cx-pronunciation')!;
        box.hidden = false;
        box.innerHTML = pronunciation.render();
        pronunciation.applySpeed();
        const st = $('cx-stage'); if (st) st.hidden = true;
        window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
      }

      async function openPronunciation() {
        pronunciationVisible = true;
        await pronunciationLoaded;
        if (disposed) return;
        if (!pronunciationReady || !pronunciation.exists) {
          pronunciationVisible = false;
          return;
        }
        renderPronunciation();
      }

      async function togglePronunciationRecording() {
        await pronunciation.toggleRecording();
        if (disposed) return;
        renderPronunciation();
      }

      async function closePronunciation() {
        // Hide ownership before awaiting stop/getUserMedia cancellation. Any
        // older async click handler may finish, but must not reopen this screen.
        pronunciationVisible = false;
        setActiveSection(null);
        await pronunciation.stopRecording();
        if (disposed) return;
        $('cx-pronunciation')!.hidden = true;
        $('cx-done')!.hidden = false;
        await renderVerdict();
        if (disposed) return;
        window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
      }

      async function selectPronunciation(index: number) {
        await pronunciation.stopRecording();
        if (disposed) return;
        pronunciation.select(index);
        renderPronunciation();
      }

      async function movePronunciation(delta: number) {
        await pronunciation.stopRecording();
        if (disposed) return;
        pronunciation.move(delta);
        renderPronunciation();
      }

      async function submitPronunciation() {
        const pending = pronunciation.submit();
        renderPronunciation();
        await pending;
        if (disposed) return;
        renderPronunciation();
      }

      async function startNewPronunciationAttempt() {
        await pronunciation.newAttempt();
        if (disposed) return;
        renderPronunciation();
      }

      // Vẽ lại CẢ thanh nộp, không chỉ dòng chữ: nút và trạng thái tắt/bật nằm
      // trong cùng một khối do module dựng, nên hai bên không thể lệch nhau.
      function syncWritingNote() {
        const bar = $('cw-bar');
        if (bar) bar.innerHTML = writing.renderBar();
      }

      function syncReviseBar() {
        const bar = $('cw-revise-bar');
        if (bar) bar.innerHTML = writing.renderReviseBar();
      }

      const writingNotReceivedCopy = (outcome: any) => (
        outcome?.gradingFailed
          ? 'Bài chưa được chấm xong. Bấm Nộp lại nhé.'
          : 'Bài chưa tới máy chủ. Bấm Nộp lại nhé.'
      );

      function applyWritingOutcome(outcome: any, kind: 'submit' | 'revise') {
        const syncBar = kind === 'revise' ? syncReviseBar : syncWritingNote;
        const noteId = kind === 'revise' ? 'cw-revise-note' : 'cw-note';
        if (outcome?.stale) {
          autoRechecked = false;
          syncBar();
          return true;
        }
        if (outcome?.unsure) {
          syncBar();
          ($('cw-recheck') as HTMLButtonElement | null)?.focus();
          return true;
        }
        if (outcome?.notReceived) {
          autoRechecked = false;
          syncBar();
          const note = $(noteId) || $('cw-note');
          if (note) {
            note.setAttribute('role', 'status');
            note.textContent = writingNotReceivedCopy(outcome);
          }
          return true;
        }
        if (outcome?.already && (kind === 'revise' || !writing.submitted)) return true;
        return false;
      }

      /** Vẽ lại vài thẻ câu, lời báo hai bản và thanh nộp; câu khác giữ nguyên. */
      function redrawWritingCards(changed: string[]) {
        if (writing.submitted) return;
        changed.forEach((qid) => {
          const card = document.getElementById('cw-' + qid);
          if (card) card.outerHTML = writing.renderCard(qid);
        });
        const notice = $('cw-clash');
        if (notice) notice.innerHTML = writing.renderConflictNotice();
        syncWritingNote();
      }

      /** Phần tự luận đã nộp, hoặc đã sang lượt khác, ở nơi khác: báo và tải lại phần này. */
      async function reloadStaleWriting(reason: string, unsent: boolean) {
        const said = reason === 'submitted'
          ? 'Phần tự luận này đã được nộp ở nơi khác.'
          : 'Bài này đã chuyển sang lượt làm mới ở nơi khác.';
        const onScreen = () => Boolean($('cw-bar') || $('cw-revise-bar'));
        const tell = (text: string) => {
          $('cw-stale')?.remove();
          const box = $('cx-done');
          if (!box) return;
          box.insertAdjacentHTML('afterbegin',
            `<p class="cw-clash" id="cw-stale" role="alert" tabindex="-1">${esc(text)}</p>`);
          $('cw-stale')?.focus();
        };
        try {
          await writing.load(bankId, sectionAssignmentItem);
        } catch {
          if (!disposed && onScreen()) {
            if ($('cw-revise-bar')) syncReviseBar();
            else syncWritingNote();
            tell(`${said} Hãy tải lại trang để xem.`);
          }
          return;
        }
        if (disposed || !onScreen()) return;
        renderWriting();
        tell(reason === 'submitted' ? `${said} Đây là kết quả của lượt nộp đó.${
          unsent ? ' Chữ viết thêm trên máy này không nằm trong bài đã nộp.' : ''}` : `${said} Đây là lượt hiện tại.${
          unsent ? ' Chữ vừa viết trên máy này thuộc lượt cũ.' : ''}`);
      }

      /** Giữ một trong hai bản của một câu, rồi đưa con trỏ về ô vừa trở lại. */
      function onWritingChoose(qid: string, side: string) {
        if (!writing.choose(qid, side)) return;
        redrawWritingCards([qid]);
        document.getElementById('cw-' + qid)?.querySelector<HTMLTextAreaElement>('.cw-write')?.focus();
      }

      /** Bấm Nộp lần đầu: chỉ tay chỗ còn thiếu, hoặc sang bước xác nhận. */
      function onWritingArm() {
        const miss = writing.missing;
        if (miss.length) {
          // Đánh dấu ĐÚNG những ô còn trống rồi nhảy tới ô đầu tiên.
          miss.forEach((qid: string) => {
            const el = document.getElementById('cw-' + qid);
            if (el) el.dataset.missing = 'true';
          });
          document.getElementById('cw-' + miss[0])?.scrollIntoView({ block: 'center' });
          syncWritingNote();
          return;
        }
        writing.arm();
        syncWritingNote();
        // Con trỏ về nút AN TOÀN, không về nút nộp: bàn phím Enter hai lần liên
        // tiếp không được biến bước xác nhận thành một thủ tục bấm cho xong.
        ($('cw-cancel') as HTMLButtonElement | null)?.focus();
      }

      async function onWritingSubmit() {
        const btn = $('cw-confirm') as HTMLButtonElement | null;
        if (!writing.armed) return onWritingArm();
        if (btn) { btn.disabled = true; btn.textContent = 'Đang chấm…'; }
        autoRechecked = false;
        try {
          const outcome = await writing.submit();
          if (disposed) return;
          if (applyWritingOutcome(outcome, 'submit')) return;
          if (outcome?.changed || outcome?.conflicts || outcome?.needsConfirm) {
            // Máy khác vừa viết tiếp: thẻ câu đã vẽ lại, trả thanh nộp về bước một.
            syncWritingNote();
            if (outcome.changed) {
              $('cw-note')?.insertAdjacentHTML('afterbegin',
                '<strong role="alert">Bài vừa được cập nhật từ máy khác. Đọc lại rồi nộp.</strong> ');
            }
            return;
          }
        } catch (err: any) {
          if (disposed) return;
          syncWritingNote();
          const note = $('cw-note');
          if (note) {
            // 422 của server mang `message` nói rõ chuyện gì (thiếu câu / câu
            // quá dài). Hiện nguyên câu ấy, đừng đắp một câu chung chung lên
            // trên — học viên cần biết PHẢI SỬA GÌ.
            note.textContent = writingSubmitError(err);
          }
          return;
        }
        if (disposed) return;
        autoRechecked = false;
        const nextAction = writing.course?.next_action;
        if (nextAction && runner.mastery) {
          runner.mastery.course_action = nextAction === 'passed' ? 'review' : nextAction;
        }
        renderWriting();
      }

      /** Kho viết câu Course 5: gửi lượt tự viết lại (một lần). */
      async function onRevisionSubmit() {
        const btn = $('cw-revise-submit') as HTMLButtonElement | null;
        if (btn) { btn.disabled = true; btn.textContent = 'Đang chấm…'; }
        autoRechecked = false;
        try {
          const outcome = await writing.submitRevision();
          if (disposed) return;
          if (applyWritingOutcome(outcome, 'revise')) return;
          if (outcome?.closed) {
            renderWriting();
            (($('cw-stale') || $('cw-revise-submit')) as HTMLElement | null)?.focus();
            return;
          }
        } catch (err: any) {
          if (disposed) return;
          syncReviseBar();
          const note = $('cw-revise-note');
          if (note) {
            note.textContent = revisionSubmitError(err);
          }
          return;
        }
        if (disposed) return;
        autoRechecked = false;
        const nextAction = writing.course?.next_action;
        if (nextAction && runner.mastery) {
          runner.mastery.course_action = nextAction === 'passed' ? 'review' : nextAction;
        }
        renderWriting();
      }

      /** Kiểm tra lại lượt nộp / viết lại khi trước đó bị "chưa rõ". */
      async function onWritingRecheck() {
        if (!writing?.unsure || writing.submitting) return;
        const kind: 'submit' | 'revise' = writing.unsureKind === 'revise' ? 'revise' : 'submit';
        const syncBar = kind === 'revise' ? syncReviseBar : syncWritingNote;
        const promise = writing.recheck();
        syncBar();
        try {
          const outcome = await promise;
          if (disposed) return;
          if (applyWritingOutcome(outcome, kind)) return;
        } catch (err: any) {
          if (disposed) return;
          syncBar();
          const note = $(kind === 'revise' ? 'cw-revise-note' : 'cw-note') || $('cw-note');
          if (note) {
            note.textContent = kind === 'revise' ? revisionSubmitError(err) : writingSubmitError(err);
          }
          return;
        }
        if (disposed) return;
        autoRechecked = false;
        const nextAction = writing.course?.next_action;
        if (nextAction && runner.mastery) {
          runner.mastery.course_action = nextAction === 'passed' ? 'review' : nextAction;
        }
        renderWriting();
      }

      function maybeAutoRecheck() {
        if (!writing?.unsure || writing.submitting || autoRechecked) return;
        autoRechecked = true;
        void onWritingRecheck();
      }

      function onCopyUnsent(btn: HTMLElement) {
        const text = (writing?.unsentItems || []).map((it: any) => String(it.text || '')).join('\n');
        const mark = (label: string) => { btn.textContent = label; };
        if (navigator.clipboard?.writeText) {
          navigator.clipboard.writeText(text).then(() => {
            if (!disposed) mark('Đã sao chép');
          }).catch(() => {
            if (!disposed) mark('Không sao chép được');
          });
        } else {
          mark('Không sao chép được');
        }
      }

      // Nút nằm lại trên màn hình trong lúc runner đang hỏi server chặng kế
      // tiếp. Khoá ngay từ lần kích hoạt đầu để double-tap trên thiết bị cảm
      // ứng không xếp thêm một lượt chuyển chặng trước khi DOM được vẽ lại.
      let stageAdvance: Promise<void> | null = null;
      function advanceStageFlow(): Promise<void> {
        if (stageAdvance) return stageAdvance;
        const button = $('cx-more');
        if (button) {
          button.setAttribute('disabled', '');
          button.setAttribute('aria-busy', 'true');
        }
        stageAdvance = Promise.resolve()
          .then(() => runner.nextStage())
          .then(() => { if (!disposed) renderQuestion(); })
          .catch((err) => {
            if (disposed) return;
            // Giữ nguyên màn kết quả và mở lại nút để học viên thử tiếp. Hiện
            // lý do thật từ API/runner thay vì biến 409 thành một cú bấm im lặng.
            if (button?.isConnected) {
              button.removeAttribute('disabled');
              button.removeAttribute('aria-busy');
            }
            const reason = runner.persistError || err?.message;
            setSaveState('error', reason
              ? `Chưa chuyển được chặng: ${reason}`
              : 'Chưa chuyển được chặng — hãy thử lại');
          })
          .finally(() => { stageAdvance = null; });
        return stageAdvance;
      }

      async function startRetakeFlow() {
        // DỌN báo cáo cũ trước khi làm lại.
        //
        // Nó nói "chi tiết từng câu còn khoá". Làm kiểm tra lại rồi ĐẠT thì
        // dòng ấy sai, nhưng nó nằm ở một khung khác nên không ai vẽ lại — màn
        // hình vừa nói "Đã ĐẠT" vừa nói "còn khoá" (codex #968). Dọn ở ĐÂY chứ
        // không đợi lúc đạt: lượt làm lại có thể lại chưa đạt, và giữ một bảng
        // trục của lượt TRƯỚC cũng là nói sai.
        const rep = $('cx-report');
        if (rep) {
          rep.hidden = true;
          rep.innerHTML = '';
          delete rep.dataset.crReady;
        }
        reportSeq += 1;
        reportLoad = null;
        const size = (lastVerdict && lastVerdict.retake_size)
          || (runner.mastery && runner.mastery.retake_size) || 20;
        await runner.startRetake(size);
        if (disposed) return;
        if (runner.sessionFailed) {
          setSaveState('error');
          const box = $('cx-verdict');
          if (box) box.innerHTML = '<div class="cx-verdict" data-v="wait">'
            + `<p class="cx-verdict__sub">Không thể mở bài kiểm tra lại: ${esc(
              runner.persistError || 'vui lòng tải lại trang và thử lại.')}</p></div>`;
          return;
        }
        setSaveState('idle');
        renderQuestion();
      }

      let fullRestart: Promise<void> | null = null;
      function restartFullFlow(): Promise<void> {
        if (fullRestart) return fullRestart;
        const button = $('cx-retry-full') as HTMLButtonElement | null;
        if (button) {
          button.disabled = true;
          button.setAttribute('aria-busy', 'true');
          button.textContent = 'Đang mở lượt mới…';
        }
        fullRestart = (async () => {
          const rep = $('cx-report');
          if (rep) {
            rep.hidden = true;
            rep.innerHTML = '';
            delete rep.dataset.crReady;
          }
          reportSeq += 1;
          reportLoad = null;
          let opened: any;
          try {
            opened = await courseApi.post('/api/quiz/course/full-retry', {
              bank_id: bankId,
              ...(sectionAssignmentItem ? { class_item: sectionAssignmentItem } : {}),
            });
            if (disposed) return;
            const attemptNo = Math.max(1, Number(opened?.attempt_no) || 1);
            reading.beginAttempt(attemptNo);
            listening.beginAttempt(attemptNo);
            await Promise.all([
              writing.load(bankId, opened?.item_id || sectionAssignmentItem),
              pronunciation.load(bankId),
            ]);
            if (disposed) return;
            writingReady = true;
            pronunciationReady = true;
          } catch (err: any) {
            if (disposed) return;
            setSaveState('error', 'Chưa mở được lượt làm lại: ' + (err?.message || err));
            const box = $('cx-verdict');
            if (box) box.innerHTML = '<div class="cx-verdict" data-v="wait">'
              + `<p class="cx-verdict__sub">Chưa mở được lượt làm lại: ${esc(
                err?.message || err)}</p>`
              + '<button class="av-button av-button-primary" id="cx-retry-full" type="button">Thử mở lại</button></div>';
            else if (button) {
              button.disabled = false;
              button.removeAttribute('aria-busy');
              button.textContent = 'Bắt đầu lượt làm lại mới';
            }
            return;
          }
          if (!runner.total && runner.hasWriting) {
            if (runner.mastery) runner.mastery.course_action = 'continue';
            setSaveState('idle');
            renderWriting();
            return;
          }
          await runner.restartFull();
          if (disposed) return;
          if (runner.sessionFailed) {
            setSaveState('error');
            const box = $('cx-verdict');
            if (box) box.innerHTML = '<div class="cx-verdict" data-v="wait">'
              + '<p class="cx-verdict__sub">Chưa tạo được lượt làm mới. Tải lại trang để thử lại.</p></div>';
            return;
          }
          setSaveState('idle');
          renderQuestion();
        })().finally(() => { fullRestart = null; });
        return fullRestart;
      }

      let timeoutFlow: Promise<void> | null = null;
      let timerSubmitted = false;
      function formatRemaining(seconds: number) {
        const safe = Math.max(0, Math.floor(seconds));
        const hours = Math.floor(safe / 3600);
        const minutes = Math.floor((safe % 3600) / 60);
        const secs = safe % 60;
        return hours
          ? `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
          : `${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
      }

      function submitAtTimeLimit(): Promise<void> {
        if (timeoutFlow) return timeoutFlow;
        timeoutFlow = (async () => {
          document.querySelectorAll('.cx-opt').forEach((node) => {
            (node as HTMLButtonElement).disabled = true;
          });
          setSaveState('saving', 'Hết giờ · đang thu bài…');
          // A result screen has already closed its session.  The session id is
          // still needed for the verdict, but sending a second time-cap PATCH
          // can race that verdict and must never rewrite the on-time ending.
          // With no open session, refresh the canonical verdict/action only.
          if (runner.hasOpenSession) {
            const result = await runner.finishStage({ endedBy: 'time_cap' });
            if (disposed) return;
            if (!result.persisted) {
              if (result.expiryPending) {
                timerSubmitted = true;
                setSaveState(
                  'error',
                  result.answersOmitted
                    ? 'Hết giờ · có câu chưa được máy chủ ghi nhận'
                    : 'Hết giờ · đang chờ kết quả chính thức',
                );
                $('cx-q')!.hidden = true;
                $('cx-next')!.hidden = true;
                renderExpiryPending(Boolean(result.answersOmitted));
                return;
              }
              setSaveState('error', 'Hết giờ · chưa thu được bài');
              const error = $('cx-error');
              if (error) { error.hidden = false; error.textContent = result.error || 'Chưa thu được bài hết giờ. Hãy thử lại.'; }
              return;
            }
          }
          setSaveState('saved', 'Đã thu bài khi hết giờ');
          timerSubmitted = true;
          $('cx-q')!.hidden = true;
          $('cx-next')!.hidden = true;
          $('cx-done')!.hidden = false;
          $('cx-done')!.innerHTML = '<div id="cx-verdict"></div>';
          await renderVerdict();
        })().finally(() => { timeoutFlow = null; });
        return timeoutFlow;
      }

      function updateTimer() {
        const timer = $('cx-timer');
        if (!timer || !runner.isTimed || runner.reviewOnly) {
          if (timer) timer.hidden = true;
          return;
        }
        const remaining = Number(runner.timeRemainingSeconds() || 0);
        timer.hidden = false;
        timer.textContent = `⏱ ${formatRemaining(remaining)}`;
        timer.dataset.urgent = String(remaining <= 5 * 60);
        if (remaining <= 0 && !timerSubmitted) void submitAtTimeLimit();
      }

      const l = $('cx-loading'); if (l) l.hidden = true;
      if (runner.sessionFailed) {
        setSaveState('error');
        const e = $('cx-error');
        if (e) {
          e.hidden = false;
          e.textContent = 'Không kết nối được để lưu bài. Bạn vẫn làm được, nhưng kết '
            + 'quả sẽ KHÔNG tới giáo viên — tải lại trang để thử lại.';
        }
      }
      // Bank CHỈ có câu tự luận: không có chặng nào để chạy, và một phiên quiz
      // rỗng sẽ bị cổng xét đạt bác vì bộ đề không có câu trắc nghiệm nào
      // (codex #935). Vào thẳng màn tự luận.
      if (runner.expiryPending) {
        renderExpiryPending();
      } else if (runner.reviewOnly) {
        // `/start` only emits this destination for a canonically submitted
        // course item. Open the persisted marking directly and never enter the
        // quiz mutation flow again.
        await writingLoaded;
        if (disposed) return;
        renderReviewHub();
      } else if (!runner.total && runner.hasWriting) {
        await writingLoaded;
        if (disposed) return;
        const nextAction = writing.course?.next_action;
        if (nextAction && runner.mastery) {
          runner.mastery.course_action = nextAction === 'passed' ? 'review' : nextAction;
        }
        renderWriting();
      } else if (runner.isStageDone()) renderDone(); else renderQuestion();
      updateTimer();
      if (runner.isTimed && !runner.reviewOnly) {
        timerInterval = window.setInterval(updateTimer, 1000);
      }

      // Uỷ quyền: nội dung được vẽ lại sau mỗi câu, nên gắn tay từng nút sẽ mất
      // ngay ở lần vẽ kế tiếp.
      onClick = (e: Event) => {
        const t = e.target as HTMLElement;
        const opt = t.closest?.('.cx-opt') as HTMLButtonElement | null;
        if (opt && !opt.disabled) return void onAnswered(Number(opt.dataset.i));
        if (t.id === 'cx-check-retry') return void retryCheck();
        if (t.id === 'cx-go') { runner.next(); return renderQuestion(); }
        if (t.id === 'cx-reveal') return onSelfCheck();
        if (t.id === 'cx-more') return void advanceStageFlow();
        if (t.id === 'cx-retake') return void startRetakeFlow();
        if (t.id === 'cx-retry-full') return void restartFullFlow();
        if (t.id === 'cx-verdict-retry') return void renderVerdict();
        // Gửi lại = chạy lại đúng finishStage: sessionId + hàng đợi còn nguyên,
        // nên đây là một lần đẩy thật chứ không phải vẽ lại màn hình.
        if (t.id === 'cx-resend') return void renderDone();
        if (t.id === 'cx-see-report') return void showReport();
        if (t.id === 'cx-writing') return renderWriting();
        if (t.id === 'cx-review-home') return renderReviewHub();
        if (t.id === 'cx-section-home') {
          const done = $('cx-done');
          if (done) done.innerHTML = '<div id="cx-verdict"></div>';
          return void renderVerdict();
        }
        if (t.id === 'cx-reading-open') return void openReading();
        if (t.id === 'cx-listening-open') return void openListening();
        if (t.id === 'cx-pronunciation-open') return void openPronunciation();
        if (t.id === 'cr-back') {
          $('cx-reading')!.hidden = true;
          $('cx-done')!.hidden = false;
          void renderVerdict();
          window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
          return;
        }
        if (t.id === 'cr-check') return void revealReading();
        if (t.id === 'cl-back') {
          $('cx-listening')!.hidden = true;
          $('cx-done')!.hidden = false;
          void renderVerdict();
          window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
          return;
        }
        if (t.id === 'cl-check') return void revealListening();
        if (t.id === 'cp-back') {
          return void closePronunciation();
        }
        const pronunciationIndex = t.closest?.('[data-cp-index]') as HTMLElement | null;
        if (pronunciationIndex) {
          return void selectPronunciation(Number(pronunciationIndex.dataset.cpIndex));
        }
        const speedButton = t.closest?.('[data-cp-rate]') as HTMLElement | null;
        if (speedButton) {
          pronunciation.setSpeed(Number(speedButton.dataset.cpRate));
          pronunciation.applySpeed();
          document.querySelectorAll('[data-cp-rate]').forEach((button) => {
            button.setAttribute('aria-pressed', String(button === speedButton));
          });
          return;
        }
        if (t.id === 'cp-prev') return void movePronunciation(-1);
        if (t.id === 'cp-next') return void movePronunciation(1);
        if (t.closest?.('#cp-record')) return void togglePronunciationRecording();
        if (t.id === 'cp-submit') return void submitPronunciation();
        if (t.id === 'cp-new') return void startNewPronunciationAttempt();
        // Hai nút, hai việc: `cw-submit` mở bước xác nhận, `cw-confirm` mới nộp
        // thật. Dùng chung một id cho cả hai là dựng lại đúng cú bấm-một-nhát.
        if (t.id === 'cw-submit') return onWritingArm();
        if (t.classList?.contains('cw-keep')) return onWritingChoose(t.dataset.qid!, t.dataset.side!);
        if (t.id === 'cw-cancel') { writing.disarm(); return syncWritingNote(); }
        if (t.id === 'cw-confirm') return void onWritingSubmit();
        if (t.id === 'cw-revise-submit') return void onRevisionSubmit();
        if (t.id === 'cw-recheck') return void onWritingRecheck();
        if (t.id === 'cw-unsent-copy') return onCopyUnsent(t);
        if (t.id === 'cw-unsent-dismiss') {
          writing.dismissUnsent();
          $('cw-unsent-wrap')?.remove();
          // Nút vừa bấm biến mất: đưa tiêu điểm về dòng kết quả, không rơi về đầu trang.
          const next = $('cx-done')?.querySelector<HTMLElement>('.cw-done') || $('cx-done');
          if (next) { next.tabIndex = -1; next.focus({ preventScroll: true }); }
          return;
        }
      };
      document.addEventListener('click', onClick);

      // Lưu nháp NGAY khi gõ: mười ô nhập là một buổi ngồi viết, và mất nó vì
      // một lần lỡ tay đóng tab thì học viên sẽ không viết lại lần hai.
      onInput = (e: Event) => {
        const el = e.target as HTMLInputElement;
        if (el?.classList?.contains('cl-input')) {
          listening.write(el.dataset.qid, el.value);
          const bar = $('cl-bar');
          if (bar) {
            const shell = document.createElement('div');
            shell.innerHTML = listening.render();
            const fresh = shell.querySelector('#cl-bar');
            if (fresh) bar.replaceWith(fresh);
          }
          return;
        }
        if (el?.classList?.contains('cr-input')) {
          reading.write(el.dataset.qid, el.value);
          // Vẽ lại footer để số câu thiếu và trạng thái nút luôn đúng, nhưng
          // không dựng lại toàn bài (dựng lại sẽ giật focus khỏi ô đang gõ).
          const bar = $('cr-bar');
          if (bar) {
            const shell = document.createElement('div');
            shell.innerHTML = reading.render();
            const fresh = shell.querySelector('#cr-bar');
            if (fresh) bar.replaceWith(fresh);
          }
          return;
        }
        if (el?.classList?.contains('cw-revise')) {
          // Kho viết câu Course 5: lượt tự viết lại sau khi chấm.
          writing.writeRevision(el.dataset.qid, el.value);
          const reviseBar = $('cw-revise-bar');
          if (reviseBar) reviseBar.innerHTML = writing.renderReviseBar();
          return;
        }
        if (!el || !el.classList || !el.classList.contains('cw-write')) return;
        writing.write(el.dataset.qid, el.value);
        const card = el.closest('.cw-item') as HTMLElement | null;
        if (card && el.value.trim()) card.dataset.missing = 'false';
        syncWritingNote();
      };
      document.addEventListener('input', onInput);

      // Đẩy nốt lượt làm khi rời trang. `pagehide` KHÔNG đủ trên điện thoại —
      // chuyển sang app khác hay khoá màn hình thường chỉ bắn `visibilitychange`,
      // và học viên ở đây chủ yếu dùng điện thoại. Bỏ lỡ mốc ấy là bỏ lỡ đúng
      // lúc cần đẩy: những câu chưa tới máy chủ thì mở lại KHÔNG khôi phục được.
      // Rời trang: đẩy nốt CẢ lượt làm trắc nghiệm LẪN nháp tự luận. Bỏ sót vế
      // thứ hai thì đoạn học viên vừa gõ chỉ còn trong trình duyệt này.
      onLeave = () => { pauseSectionTimers(); runner.leave(); writing.flushDraft(); };
      onHide = () => {
        syncSectionTimers();
        if (document.visibilityState === 'hidden') { runner.leave(); writing.flushDraft(); }
        else if (document.visibilityState === 'visible') { maybeAutoRecheck(); }
      };
      window.addEventListener('pagehide', onLeave);
      document.addEventListener('visibilitychange', onHide);
      onOnline = () => {
        maybeAutoRecheck();
        if (runner.reviewOnly || runner.isTimedOut()) return;
        runner.sync().then(() => {
          if (!disposed) setSaveState('saved');
        }).catch(() => {
          if (!disposed) setSaveState('error', 'Đáp án vẫn lưu trên máy · chưa đồng bộ được với máy chủ');
        });
      };
      window.addEventListener('online', onOnline);
    })();

    return () => {
      disposed = true;
      if (bootedFor.current === user.id) bootedFor.current = null;
      clearErrorActions();
      pronunciationVisible = false;
      pauseSectionTimers();
      // Đổi/mất tài khoản: token hiện hành (kể cả `_lastToken` mà keepalive
      // của api.js dùng) không còn là của A, nên KHÔNG flush gì của A. Câu trắc
      // nghiệm và nháp chưa gửi vẫn nằm trong khoá lưu của A (PC-J353/PC-J362).
      const accountChanged = (liveAccount ?? currentAccount).current !== user.id;
      if (accountChanged) {
        if (runner) runner.dispose();
        if (writing) writing.dispose();
      }
      // A Next soft navigation unmounts this client island without firing
      // pagehide. Flush through the same path so queued quiz answers and the
      // writing draft are not stranded until a later browser lifecycle event.
      try {
        if (accountChanged) { /* nothing of A may leave with B's token */ }
        else if (onLeave) onLeave();
        else if (runner?.leave) runner.leave();
      } catch { /* lifecycle teardown must continue removing listeners */ }
      if (pronunciation) pronunciation.destroy();
      // Sau lượt flush ở trên: một lượt nạp tự luận trả về muộn, một flush xếp
      // sau batch đang treo hay một hẹn giờ retry không được gửi dữ liệu của
      // tài khoản trước bằng token của tài khoản sau (PC-J352/PC-J362).
      if (runner) runner.dispose();
      if (writing) writing.dispose();
      if (onClick) document.removeEventListener('click', onClick);
      if (onInput) document.removeEventListener('input', onInput);
      if (onLeave) window.removeEventListener('pagehide', onLeave);
      if (onHide) document.removeEventListener('visibilitychange', onHide);
      if (onOnline) window.removeEventListener('online', onOnline);
      if (timerInterval != null) window.clearInterval(timerInterval);
      if (expiryRefreshTimeout != null) window.clearTimeout(expiryRefreshTimeout);
    };
  }, [status, user?.id, liveAccount]);

  return null;
}
