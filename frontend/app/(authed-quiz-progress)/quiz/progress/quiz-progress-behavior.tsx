'use client';

// React behavior cho `/quiz/progress`.
//
// Khác với compatibility shell trước đây, component này sở hữu state và vòng
// đời request. Không sửa DOM bằng innerHTML, không chờ DOMContentLoaded và mọi
// request đều bị abort khi logout, đổi tài khoản hoặc rời route.
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'next/navigation';

import { useAuth } from '@/lib/auth/auth-provider';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';
import { quizHistoryBankDisplay } from '@/lib/quiz-history-display-model.mjs';
import { formatVnDate } from '@/lib/account-model.mjs';
import {
  quizProgressCopy,
  quizProgressMasteredPrefix,
  resolveQuizProgressSkillArea,
} from '@/lib/quiz-progress-copy.mjs';
import { parseCourseExplanation } from '../../../../public/js/course-explanation-format.js';

interface ProgressTotals {
  sessions?: number;
  time_sec?: number;
  words_mastered?: number;
  avg_accuracy?: number | null;
}

export interface ProgressBank {
  bank_id: string;
  code?: string | null;
  title?: string | null;
  skill_area?: string | null;
  words_count?: number | null;
  mastered: number | null;
  in_progress: number | null;
  withheld_until_released?: boolean;
}

export interface ProgressSession {
  code?: string | null;
  accuracy?: number | null;
  words_mastered?: number | null;
  withheld_until_released?: boolean;
  duration_sec?: number | null;
  ended_at?: string | null;
  ended_by?: string | null;
}

export interface QuizProgressPayload {
  totals?: ProgressTotals;
  banks?: ProgressBank[];
  recent_sessions?: ProgressSession[];
}

export interface MistakeQuestion {
  qid: string;
  prompt?: string | null;
  hint?: string | null;
  your_answer?: string | null;
  correct_answer?: string | null;
  explain?: string | null;
  article_url?: string | null;
  wrong_times?: number | null;
}

export interface MistakeItem {
  bank_id: string;
  item_key: string;
  item_label?: string | null;
  code?: string | null;
  title?: string | null;
  skill_area?: string | null;
  retry_href?: string | null;
  status?: string | null;
  questions: MistakeQuestion[];
}

export interface MistakesPayload {
  items?: MistakeItem[];
  attempts_scanned?: number;
  capped?: boolean;
}

function queryFor(skill: string) {
  return skill ? `?skill_area=${encodeURIComponent(skill)}` : '';
}

export function formatPercent(value?: number | null) {
  return value == null ? '—' : `${Math.round(value * 100)}%`;
}

function formatDuration(value?: number | null) {
  const seconds = Math.max(0, Math.round(value || 0));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours) return `${hours}h${minutes ? ` ${minutes}m` : ''}`;
  if (minutes) return `${minutes}m`;
  return `${seconds}s`;
}

export function mistakeHeading(item: MistakeItem): string {
  const label = (item.item_label || '').trim();
  if (label) return label;
  // Per-item skill_area check so unfiltered mixed lists never expose internal Grammar keys.
  if (item.skill_area === 'grammar') {
    const prompt = String(item.questions?.[0]?.prompt ?? '')
      .replace(/\*\*/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (prompt) {
      return prompt.length <= 40 ? prompt : `${prompt.slice(0, 39).trimEnd()}…`;
    }
    return 'Câu ngữ pháp';
  }
  return item.item_key;
}

// Chỉ hỗ trợ đúng hai quy ước mà player dùng: **đậm** và _____. React tự
// escape mọi chuỗi còn lại nên prompt từ kho nội dung không thể chèn HTML.
export function FormattedText({ value }: { value?: string | null }) {
  const parts = String(value ?? '').split(/(\*\*.+?\*\*|_{2,})/g);
  return parts.map((part, index): ReactNode => {
    if (part.startsWith('**') && part.endsWith('**')) {
      return <strong key={index}>{part.slice(2, -2)}</strong>;
    }
    if (/^_{2,}$/.test(part)) {
      return <u key={index} aria-label="chỗ trống">&nbsp;&nbsp;&nbsp;</u>;
    }
    return <Fragment key={index}>{part}</Fragment>;
  });
}

type ExplanationBlock =
  | { kind: 'paragraph'; text: string }
  | { kind: 'lead'; text: string }
  | { kind: 'unordered-list'; items: string[]; legacy?: boolean }
  | { kind: 'ordered-list'; items: string[] };

// Explanation và prompt có contract khác nhau: prompt hỗ trợ chỗ trống,
// explanation hỗ trợ block/list nhưng không nhận HTML. React escape toàn bộ
// text; parser chung chỉ quyết định cấu trúc và giữ **nhãn** dưới dạng data.
function ExplanationInline({ value }: { value: string }) {
  return value.split(/(\*\*[^*]+\*\*)/g).map((part, index): ReactNode => {
    if (part.startsWith('**') && part.endsWith('**')) {
      return <strong className="course-explain__emphasis" key={index}>{part.slice(2, -2)}</strong>;
    }
    return <Fragment key={index}>{part}</Fragment>;
  });
}

export function ExplanationBlocks({ value }: { value: string }) {
  const blocks = parseCourseExplanation(value) as ExplanationBlock[];
  return (
    <div className="course-explain">
      {blocks.map((block, index) => {
        if (block.kind === 'ordered-list') {
          return (
            <ol className="course-explain__list" key={index}>
              {block.items.map((item, itemIndex) => (
                <li key={itemIndex}><ExplanationInline value={item} /></li>
              ))}
            </ol>
          );
        }
        if (block.kind === 'unordered-list') {
          const className = `course-explain__list${block.legacy ? ' course-explain__list--legacy' : ''}`;
          return (
            <ul className={className} key={index}>
              {block.items.map((item, itemIndex) => (
                <li key={itemIndex}><ExplanationInline value={item} /></li>
              ))}
            </ul>
          );
        }
        const className = block.kind === 'lead'
          ? 'course-explain__lead' : 'course-explain__paragraph';
        return (
          <p className={className} key={index}><ExplanationInline value={block.text} /></p>
        );
      })}
    </div>
  );
}

function StatCard({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="av-card pg-stat">
      <div className="pg-stat__label">{label}</div>
      <div className="pg-stat__val">{children}</div>
    </div>
  );
}

export function safeArticleUrl(value?: string | null) {
  if (!value) return null;
  if (value.startsWith('/') && !value.startsWith('//')) return value;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null;
  } catch {
    return null;
  }
}

function MistakeQuestionView({ question }: { question: MistakeQuestion }) {
  const articleUrl = safeArticleUrl(question.article_url);
  return (
    <div className="pg-mk__q">
      <div className="pg-mk__prompt"><FormattedText value={question.prompt} /></div>
      {question.hint ? (
        <div className="pg-mk__hint"><strong>Gợi ý</strong><span><FormattedText value={question.hint} /></span></div>
      ) : null}
      <div className="pg-mk__row">
        Bạn trả lời:{' '}
        <span className="pg-mk__ans is-wrong">
          <FormattedText value={question.your_answer} />
        </span>{' '}<span className="pg-mk__wrong-label">Chưa đúng</span>
        {(question.wrong_times || 0) > 1 ? (
          <span className="pg-mk__meta"> (sai {question.wrong_times} lần)</span>
        ) : null}
      </div>
      {question.correct_answer ? (
        <div className="pg-mk__row">
          Đáp án đúng:{' '}
          <span className="pg-mk__ans is-right">
            <FormattedText value={question.correct_answer} />
          </span>
        </div>
      ) : null}
      {question.explain ? (
        <div className="pg-mk__explain"><ExplanationBlocks value={question.explain} /></div>
      ) : null}
      {articleUrl ? (
        <div className="pg-mk__row">
          <a href={articleUrl} target="_blank" rel="noopener noreferrer">Ôn lại bài <span aria-hidden="true">→</span></a>
        </div>
      ) : null}
    </div>
  );
}

interface RetryTarget {
  href: string;
  label: string;
  isCourse: boolean;
}

export function practiceDestination(skill: string, items?: MistakeItem[], banks?: ProgressBank[]) {
  const copy = quizProgressCopy(resolveQuizProgressSkillArea(skill, banks, items));
  return { href: copy.practiceHref, label: copy.practiceLabel };
}

function safeQuizRetryHref(value?: string | null) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith('/quiz?')) return null;
  try {
    const parsed = new URL(trimmed, 'https://quiz-retry.invalid');
    if (parsed.origin !== 'https://quiz-retry.invalid' || parsed.pathname !== '/quiz') return null;
    if (!parsed.searchParams.get('bank')?.trim()) return null;
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

export function retryTargetForItem(item: MistakeItem): RetryTarget | null {
  if (item.skill_area === 'course') {
    return { href: '/course/assigned', label: 'Mở bài trong Lớp học', isCourse: true };
  }
  const verifiedHref = safeQuizRetryHref(item.retry_href);
  if (!verifiedHref) return null;
  return { href: verifiedHref, label: 'Làm bài này lại', isCourse: false };
}

function MistakesSection({ data, error, skill, banks, onRetry }: {
  data: MistakesPayload | null;
  error: string | null;
  skill: string;
  banks?: ProgressBank[];
  onRetry: () => void;
}) {
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set());

  if (error) return (
    <div className="pg-state is-error" role="alert">
      <div><strong>Chưa tải được câu cần ôn</strong><p>Phần tổng quan vẫn dùng được. Hãy thử tải riêng danh sách này.</p></div>
      <button type="button" onClick={onRetry}>Thử lại</button>
    </div>
  );
  if (!data) return <p className="pg-empty">Đang tải câu trả lời sai…</p>;

  const items = data.items || [];
  const copy = quizProgressCopy(resolveQuizProgressSkillArea(skill, banks, items));
  const practice = practiceDestination(skill, items, banks);
  if (!items.length) {
    return (
      <div className="pg-state">
        <div>
          <strong>Chưa có câu nào cần ôn</strong>
          <p>Làm một bài luyện để bắt đầu xây lịch sử học tập.</p>
        </div>
        <a className="av-button av-button-secondary" href={practice.href}>{practice.label}</a>
      </div>
    );
  }

  const openRetries: RetryTarget[] = [];
  const seenOpen = new Set<string>();
  let hasCourseTarget = false;
  for (const item of items) {
    const target = retryTargetForItem(item);
    if (!target) continue;
    if (target.isCourse) {
      hasCourseTarget = true;
      continue;
    }
    if (!seenOpen.has(target.href)) {
      seenOpen.add(target.href);
      openRetries.push(target);
    }
  }
  const allCourse = hasCourseTarget && items.every((item) => item.skill_area === 'course');

  return (
    <>
      <div className="pg-mk-toolbar">
        {openRetries.length ? (
          <>
            <a className="av-button av-button-primary" href={openRetries[0].href}>
              {openRetries.length > 1 ? 'Luyện lại bài gần nhất' : 'Luyện lại bài có câu sai'}{' '}
              <span aria-hidden="true">→</span>
            </a>
            {openRetries.length > 1 || openRetries.length < items.length ? (
              <a className="av-button av-button-secondary" href={practice.href}>{practice.label}</a>
            ) : null}
          </>
        ) : allCourse ? (
          <a className="av-button av-button-primary" href="/course/assigned">
            Mở bài trong Lớp học <span aria-hidden="true">→</span>
          </a>
        ) : (
          <a className="av-button av-button-secondary" href={practice.href}>{practice.label}</a>
        )}
      </div>
      {items.map((item, index) => {
        const isOpen = expanded.has(index);
        const fixed = item.status === 'mastered';
        const bodyId = `pg-mistake-${index}`;
        const bankDisplay = quizHistoryBankDisplay(item.code, item.title, item.skill_area);
        const retryTarget = retryTargetForItem(item);
        return (
          <div className="av-card pg-mk" key={`${item.bank_id}:${item.item_key}`}>
            <button
              type="button"
              className="pg-mk__head"
              aria-expanded={isOpen}
              aria-controls={bodyId}
              onClick={() => {
                setExpanded((current) => {
                  const next = new Set(current);
                  if (next.has(index)) next.delete(index);
                  else next.add(index);
                  return next;
                });
              }}
            >
              <span className="pg-mk__word">
                {mistakeHeading(item)}{' '}
                <span className="pg-mk__meta" style={{ fontWeight: 400 }}>{bankDisplay.label}</span>
              </span>
              <span className="pg-mk__meta">
                {fixed ? `${quizProgressMasteredPrefix(item.skill_area, copy)} · ` : ''}{item.questions.length} câu sai · {isOpen ? 'Thu gọn' : 'Mở'}
              </span>
            </button>
            <div id={bodyId} className={`pg-mk__body${isOpen ? '' : ' hidden'}`}>
              {item.questions.map((question) => (
                <MistakeQuestionView key={question.qid} question={question} />
              ))}
              {retryTarget ? (
                <div className="pg-mk__actions">
                  <a className="av-button av-button-secondary" href={retryTarget.href}>
                    {retryTarget.label} <span aria-hidden="true">→</span>
                  </a>
                </div>
              ) : null}
            </div>
          </div>
        );
      })}
      {data.capped ? (
        <p className="pg-cap">Chỉ hiển thị {data.attempts_scanned || 0} câu sai gần nhất.</p>
      ) : null}
    </>
  );
}

// G02-T08: session rows carry only the bank code; name them from the same
// response's banks (same skill) instead of showing the internal code.
export function bankTitlesByCode(banks: ProgressBank[], skill: string): Map<string, string> {
  const titles = new Map<string, string>();
  for (const bank of banks) {
    if (bank.code && bank.title && (!skill || bank.skill_area === skill) && !titles.has(bank.code)) {
      titles.set(bank.code, bank.title);
    }
  }
  return titles;
}

function ProgressContent({ progress, children, skill, copy }: {
  progress: QuizProgressPayload;
  children: ReactNode;
  skill: string;
  copy: ReturnType<typeof quizProgressCopy>;
}) {
  const totals = progress.totals || {};
  const banks = progress.banks || [];
  const sessions = progress.recent_sessions || [];
  const bankTitles = bankTitlesByCode(banks, skill);

  return (
    <>
      <nav className="pg-jump" aria-label="Nội dung thống kê">
        <a href="#tong-quan">Tổng quan</a>
        <a href="#can-on">Cần ôn</a>
        <a href="#lich-su">Lịch sử</a>
      </nav>

      <section className="pg-section" id="tong-quan">
        <div className="pg-section__head">
          <div><p>Tổng quan</p><h2>Nhịp học của bạn</h2></div>
          <span>Dữ liệu toàn thời gian</span>
        </div>
        <div className="pg-stats">
          <StatCard label="Tổng thời gian">{formatDuration(totals.time_sec)}</StatCard>
          <StatCard label="Số phiên">{totals.sessions || 0}</StatCard>
          <StatCard label={copy.masteredLabel}>{totals.words_mastered || 0}<small>{copy.masteredUnit}</small></StatCard>
          <StatCard label="Độ chính xác TB">{formatPercent(totals.avg_accuracy)}</StatCard>
        </div>

        <h3 className="pg-h3">Tiến độ theo bộ</h3>
        <div className="pg-bank-list">
          {banks.length ? banks.map((bank) => {
            const withheld = Boolean(bank.withheld_until_released) || bank.mastered == null;
            const bankDisplay = quizHistoryBankDisplay(bank.code, bank.title, bank.skill_area);
            if (withheld) {
              return (
                <div className="pg-bank" key={bank.bank_id}>
                  <div className="pg-bank__row">
                    <span className="pg-bank__name">
                      {bankDisplay.label}{' '}
                      <span className="pg-bank__meta">{bankDisplay.subtitle}</span>
                    </span>
                    <span className="pg-bank__meta">Chờ giáo viên công bố</span>
                  </div>
                </div>
              );
            }
            const mastered = bank.mastered ?? 0;
            const inProgress = bank.in_progress ?? 0;
            const total = bank.words_count || mastered + inProgress || 0;
            const width = total ? Math.round(mastered / total * 100) : 0;
            return (
              <div className="pg-bank" key={bank.bank_id}>
                <div className="pg-bank__row">
                  <span className="pg-bank__name">
                    {bankDisplay.label}{' '}
                    <span className="pg-bank__meta">{bankDisplay.subtitle}</span>
                  </span>
                  <span className="pg-bank__meta">{quizProgressMasteredPrefix(bank.skill_area, copy)} {mastered}/{total}</span>
                </div>
                <div className="pg-track" role="progressbar" aria-label={`Tiến độ ${bankDisplay.label || bankDisplay.subtitle || 'bộ bài'}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={width}>
                  <div className="pg-bar" style={{ width: `${width}%` }} />
                </div>
              </div>
            );
          }) : (
            <div className="pg-state">
              <div>
                <strong>Chưa có dữ liệu</strong>
                <p>Hãy làm một bài luyện nhanh để bắt đầu.</p>
              </div>
              <a className="av-button av-button-primary" href={copy.practiceHref}>
                {copy.practiceLabel}
              </a>
            </div>
          )}
        </div>
      </section>

      {children}

      <section className="pg-section" id="lich-su">
        <div className="pg-section__head">
          <div><p>Lịch sử</p><h2>Phiên gần đây</h2></div>
          <span>{sessions.length} phiên hiển thị</span>
        </div>
        {sessions.length ? (
          <div className="pg-sess-wrap">
            <table className="pg-sess">
              <thead><tr><th>Bộ</th><th>Chính xác</th><th>{copy.masteredColumn}</th><th>Thời gian</th><th>Kết thúc</th></tr></thead>
              <tbody>
                {sessions.map((session, index) => (
                  <tr key={`${session.ended_at || 'session'}:${index}`}>
                    <td data-label="Bộ">{quizHistoryBankDisplay(session.code, (session.code && bankTitles.get(session.code)) || undefined, skill || undefined).label || '—'}</td>
                    <td data-label="Chính xác">{session.withheld_until_released ? 'Chờ giáo viên công bố' : formatPercent(session.accuracy)}</td>
                    <td data-label={copy.masteredColumn}>{session.withheld_until_released ? '—' : (session.words_mastered || 0)}</td>
                    <td data-label="Thời gian">{session.duration_sec ? formatDuration(session.duration_sec) : '—'}</td>
                    <td data-label="Kết thúc">
                      {formatVnDate(session.ended_at) ?? '—'}
                      {session.ended_by === 'paused' ? <>{' '}<span className="av-badge av-badge-warning">tạm dừng</span></> : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className="pg-empty">Chưa có phiên nào.</p>}
      </section>
    </>
  );
}

function PageFrame({ children, copy }: {
  children: ReactNode;
  copy: ReturnType<typeof quizProgressCopy>;
}) {
  return (
    <main className="shell pg-shell">
      <header className="subpage-header">
        <div className="subpage-header__lhs">
          <a className="subpage-header__back" href={copy.backHref}>
            <span aria-hidden="true">←</span><span>{copy.backLabel}</span>
          </a>
        </div>
      </header>
      <section className="pg-hero">
        <p className="pg-eyebrow">Tiến độ cá nhân</p>
        <h1 className="pg-title">{copy.heroTitle}</h1>
        <p className="pg-sub">{copy.heroSub}</p>
      </section>
      {children}
    </main>
  );
}

export function QuizProgressLoading() {
  return <PageFrame copy={quizProgressCopy('mixed')}><p className="pg-empty">Đang tải…</p></PageFrame>;
}

/** Both reads of the page, their retries and the account guard; shared with `quiz-progress-v2.tsx`. */
export function useQuizProgress() {
  const { status, user } = useAuth();
  const searchParams = useSearchParams();
  const skill = (searchParams?.get('skill_area') || '').trim().toLowerCase();
  const requestKey = status === 'signed-in' && user?.id ? `${user.id}:${skill}` : null;
  // A committed owner change is visible before effect cleanup; abort alone
  // cannot retract a response promise that has already fulfilled.
  const requestKeyRef = useRef(requestKey);
  requestKeyRef.current = requestKey;
  const [progressState, setProgressState] = useState<{
    key: string; value: QuizProgressPayload;
  } | null>(null);
  const [progressErrorState, setProgressErrorState] = useState<{
    key: string; value: string;
  } | null>(null);
  const [mistakesState, setMistakesState] = useState<{
    key: string; value: MistakesPayload;
  } | null>(null);
  const [mistakesErrorState, setMistakesErrorState] = useState<{
    key: string; value: string;
  } | null>(null);
  const [reloadVersion, setReloadVersion] = useState(0);
  const [mistakesReloadVersion, setMistakesReloadVersion] = useState(0);

  // State cũ không được render trong frame giữa lúc account/search param đã
  // đổi nhưng effect mới chưa kịp chạy.
  const progress = progressState?.key === requestKey ? progressState.value : null;
  const progressError = progressErrorState?.key === requestKey
    ? progressErrorState.value : null;
  const mistakes = mistakesState?.key === requestKey ? mistakesState.value : null;
  const mistakesError = mistakesErrorState?.key === requestKey
    ? mistakesErrorState.value : null;

  useEffect(() => {
    if (status === 'signed-out') {
      setProgressState(null);
      setProgressErrorState(null);
      setMistakesState(null);
      setMistakesErrorState(null);
      window.location.replace('/login');
    }
  }, [status]);

  useEffect(() => {
    if (!requestKey) return;

    const controller = new AbortController();
    let disposed = false;
    const isCurrent = () => !disposed && !controller.signal.aborted
      && requestKeyRef.current === requestKey;
    setProgressState(null);
    setProgressErrorState(null);

    (async () => {
      const ready = await whenGlobalReady(
        () => !!window.api?.getWith,
        'window.api (quiz progress)',
      );
      if (!ready || !isCurrent()) {
        if (isCurrent()) setProgressErrorState({
          key: requestKey,
          value: 'Không tải được thành phần kết nối. Hãy tải lại trang.',
        });
        return;
      }

      try {
        const payload = await window.api.getWith<QuizProgressPayload>(
          `/api/quiz/progress${queryFor(skill)}`,
          undefined,
          { signal: controller.signal, noRedirect: true },
        );
        if (!isCurrent() || payload == null) return;
        setProgressState({ key: requestKey, value: payload });
      } catch (error: any) {
        if (error?.name !== 'AbortError' && isCurrent()) {
          if (error?.status === 401) {
            window.location.href = '/login';
            return;
          }
          setProgressErrorState({
            key: requestKey,
            value: 'Không tải được thống kê. Vui lòng thử lại.',
          });
        }
      }
    })();

    return () => {
      disposed = true;
      controller.abort();
    };
  }, [requestKey, skill, reloadVersion]);

  useEffect(() => {
    if (!requestKey) return;

    const controller = new AbortController();
    let disposed = false;
    const isCurrent = () => !disposed && !controller.signal.aborted
      && requestKeyRef.current === requestKey;
    setMistakesState(null);
    setMistakesErrorState(null);

    (async () => {
      const ready = await whenGlobalReady(
        () => !!window.api?.getWith,
        'window.api (quiz mistakes)',
      );
      if (!ready || !isCurrent()) {
        if (isCurrent()) setMistakesErrorState({ key: requestKey, value: 'load-failed' });
        return;
      }

      // Mistakes là enrichment độc lập: lỗi và retry ở endpoint này không được
      // xoá hoặc refetch phần tổng hợp đã tải thành công.
      try {
        const payload = await window.api.getWith<MistakesPayload>(
          `/api/quiz/mistakes${queryFor(skill)}`,
          undefined,
          { signal: controller.signal, noRedirect: true },
        );
        if (isCurrent() && payload != null) setMistakesState({ key: requestKey, value: payload });
      } catch (error: any) {
        if (error?.name !== 'AbortError' && isCurrent()) {
          if (error?.status === 401) {
            window.location.href = '/login';
            return;
          }
          setMistakesErrorState({ key: requestKey, value: 'load-failed' });
        }
      }
    })();

    return () => {
      disposed = true;
      controller.abort();
    };
  }, [requestKey, skill, mistakesReloadVersion]);

  const copy = quizProgressCopy(resolveQuizProgressSkillArea(skill, progress?.banks, mistakes?.items));

  return {
    status, skill, requestKey, copy,
    progress, progressError, setReloadVersion,
    mistakes, mistakesError, mistakesReloadVersion, setMistakesReloadVersion,
  };
}

export function QuizProgressBehavior() {
  const {
    status, skill, requestKey, copy,
    progress, progressError, setReloadVersion,
    mistakes, mistakesError, mistakesReloadVersion, setMistakesReloadVersion,
  } = useQuizProgress();

  useEffect(() => {
    const chrome = document.querySelector('aver-chrome');
    if (chrome) chrome.setAttribute('active', copy.chromeActive);
  }, [copy.chromeActive]);

  return (
    <PageFrame copy={copy}>
      {status === 'initial-loading' || (status === 'signed-in' && !progress && !progressError) ? (
        <p className="pg-empty">Đang tải…</p>
      ) : null}
      {progressError ? (
        <div className="pg-state is-error" role="alert">
          <div><strong>Chưa tải được thống kê</strong><p>{progressError}</p></div>
          <button type="button" onClick={() => setReloadVersion((value) => value + 1)}>Thử lại</button>
        </div>
      ) : null}
      {progress ? (
        <ProgressContent progress={progress} skill={skill} copy={copy}>
          <section className="pg-section" id="can-on">
            <div className="pg-section__head">
              <div><p>Cần ôn</p><h2>Câu bạn từng trả lời sai</h2></div>
              <span>{copy.mistakesHint}</span>
            </div>
            <MistakesSection
              key={`${requestKey}:${mistakesReloadVersion}`}
              data={mistakes}
              error={mistakesError}
              skill={skill}
              banks={progress.banks}
              onRetry={() => setMistakesReloadVersion((value) => value + 1)}
            />
          </section>
        </ProgressContent>
      ) : null}
    </PageFrame>
  );
}
