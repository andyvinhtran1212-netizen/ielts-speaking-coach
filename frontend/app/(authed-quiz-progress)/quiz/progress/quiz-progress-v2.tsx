'use client';

// `/quiz/progress` v2 (sheet NguPhapHocVien, màn 5). Same two reads, same
// numbers and same "practise again" rules as the old page: they come from
// `quiz-progress-behavior.tsx`. Drawn only when learner_v2 is on.
import type { ReactNode } from 'react';

import { LearnerPage, PageBlock, RetryNotice } from '@/components/learner/learner-page';
import page from '@/components/learner/learner-page.module.css';
import { Button } from '@/components/ui/button';
import { PageState } from '@/components/ui/page-state';
import { ProgressBar } from '@/components/ui/progress-bar';
import { liveHref } from '@/components/ui/shell/learner-sections';
import { Tabs } from '@/components/ui/tabs';
import { formatVnDate } from '@/lib/account-model.mjs';
import { quizHistoryBankDisplay } from '@/lib/quiz-history-display-model.mjs';
import { quizProgressMasteredPrefix, type quizProgressCopy } from '@/lib/quiz-progress-copy.mjs';

import {
  bankTitlesByCode,
  ExplanationBlocks,
  FormattedText,
  formatPercent,
  mistakeHeading,
  practiceDestination,
  retryTargetForItem,
  safeArticleUrl,
  useQuizProgress,
  type MistakeItem,
  type MistakeQuestion,
  type MistakesPayload,
  type ProgressBank,
  type QuizProgressPayload,
} from './quiz-progress-behavior';
import styles from './quiz-progress-v2.module.css';

type Copy = ReturnType<typeof quizProgressCopy>;

const PRACTICE = liveHref({ href: '/practice', today: null });

const FILTERS = [
  { id: '', label: 'Tất cả', href: '/quiz/progress' },
  { id: 'grammar', label: 'Ngữ pháp', href: '/quiz/progress?skill_area=grammar' },
  { id: 'vocab', label: 'Từ vựng', href: '/quiz/progress?skill_area=vocab' },
  { id: 'course', label: 'Bài của lớp', href: '/quiz/progress?skill_area=course' },
];

export function durationWords(value?: number | null): string {
  const seconds = Math.max(0, Math.round(value || 0));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours) return `${hours} giờ${minutes ? ` ${minutes} phút` : ''}`;
  return minutes ? `${minutes} phút` : `${seconds} giây`;
}

function Stat({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className={styles.stat}>
      <dt className={page.meta}>{label}</dt>
      <dd className={styles.statValue}>{children}</dd>
    </div>
  );
}

function Overview({ progress, copy }: { progress: QuizProgressPayload; copy: Copy }) {
  const totals = progress.totals || {};
  const banks = progress.banks || [];
  return (
    <PageBlock id="tong-quan" title="Tổng quan" note="Tính từ bài đầu tiên của bạn">
      <dl className={styles.stats}>
        <Stat label="Tổng thời gian">{durationWords(totals.time_sec)}</Stat>
        <Stat label="Số phiên">{totals.sessions || 0}</Stat>
        <Stat label={copy.masteredLabel}>{totals.words_mastered || 0} {copy.masteredUnit}</Stat>
        <Stat label="Độ chính xác trung bình">
          {totals.avg_accuracy == null ? 'Chưa có' : formatPercent(totals.avg_accuracy)}
        </Stat>
      </dl>
      <h3 className={page.groupTitle}>Tiến độ theo bộ</h3>
      {banks.length ? (
        <ul className={styles.banks}>
          {banks.map((bank) => {
            const label = quizHistoryBankDisplay(bank.code, bank.title, bank.skill_area).label || 'Bộ câu hỏi';
            if (bank.withheld_until_released || bank.mastered == null) {
              return (
                <li key={bank.bank_id} className={page.row}>
                  <div className={page.rowText}>
                    <p className={page.itemTitle}>{label}</p>
                    <p className={page.meta}>Chờ giáo viên công bố</p>
                  </div>
                </li>
              );
            }
            const mastered = bank.mastered ?? 0;
            const inProgress = bank.in_progress ?? 0;
            return (
              <li key={bank.bank_id}>
                <ProgressBar
                  label={label}
                  value={mastered}
                  total={bank.words_count || mastered + inProgress || 0}
                  note={quizProgressMasteredPrefix(bank.skill_area, copy)}
                />
              </li>
            );
          })}
        </ul>
      ) : (
        <PageState
          kind="empty"
          title="Bạn chưa làm bộ nào."
          body="Làm một bài luyện nhanh để bắt đầu."
          action={<Button href={copy.practiceHref}>{copy.practiceLabel}</Button>}
        />
      )}
    </PageBlock>
  );
}

function Question({ question }: { question: MistakeQuestion }) {
  const article = safeArticleUrl(question.article_url);
  return (
    <li className={styles.question}>
      <p className={styles.prompt}><FormattedText value={question.prompt} /></p>
      {question.hint ? <p className={page.meta}>Gợi ý: <FormattedText value={question.hint} /></p> : null}
      <p>
        Bạn trả lời: <strong className={styles.wrong}><FormattedText value={question.your_answer} /></strong> · chưa đúng
        {(question.wrong_times || 0) > 1 ? ` · sai ${question.wrong_times} lần` : ''}
      </p>
      {question.correct_answer ? (
        <p>Đáp án đúng: <strong className={styles.right}><FormattedText value={question.correct_answer} /></strong></p>
      ) : null}
      {question.explain ? <div className={styles.explain}><ExplanationBlocks value={question.explain} /></div> : null}
      {article ? <p><a className={`${page.titleLink} ${styles.article}`} href={article} target="_blank" rel="noopener noreferrer">Đọc bài liên quan</a></p> : null}
    </li>
  );
}

function Mistake({ item, copy }: { item: MistakeItem; copy: Copy }) {
  const target = retryTargetForItem(item);
  const facts = [
    quizHistoryBankDisplay(item.code, item.title, item.skill_area).label,
    item.status === 'mastered' ? quizProgressMasteredPrefix(item.skill_area, copy) : '',
    `${item.questions.length} câu sai`,
  ].filter(Boolean).join(' · ');
  return (
    <details className={styles.mistake}>
      <summary className={styles.summary}>
        <span className={page.itemTitle}>{mistakeHeading(item)}</span>
        <span className={page.meta}>{facts}</span>
      </summary>
      <ul className={page.plainList}>
        {item.questions.map((q) => <Question key={q.qid} question={q} />)}
      </ul>
      {target ? <Button href={target.href} variant="secondary">{target.label}</Button> : null}
    </details>
  );
}

function Mistakes({ data, failed, skill, banks, copy, onRetry }: {
  data: MistakesPayload | null; failed: boolean; skill: string; banks?: ProgressBank[]; copy: Copy; onRetry: () => void;
}) {
  if (failed) {
    return (
      <RetryNotice title="Chưa tải được câu cần ôn." onRetry={onRetry}>Phần tổng quan vẫn dùng được.</RetryNotice>
    );
  }
  if (!data) return <PageState kind="loading" title="Đang tải câu cần ôn" />;
  const items = data.items || [];
  const practice = practiceDestination(skill, items, banks);
  // Newest first from the server; class homework reopens from its own page.
  const latest = items.map(retryTargetForItem).find((t) => t && !t.isCourse);
  if (!items.length) {
    return (
      <PageState
        kind="empty"
        title="Chưa có câu nào cần ôn."
        body="Câu bạn trả lời sai khi luyện sẽ hiện ở đây."
        action={<Button href={practice.href} variant="secondary">{practice.label}</Button>}
      />
    );
  }
  return (
    <>
      <div className={styles.mistakes}>
        {items.map((item) => <Mistake key={`${item.bank_id}:${item.item_key}`} item={item} copy={copy} />)}
      </div>
      {data.capped ? <p className={page.meta}>Chỉ hiện {data.attempts_scanned || 0} câu sai gần nhất.</p> : null}
      <div className={styles.practice}>
        {latest ? <Button href={latest.href}>Luyện lại bài gần nhất</Button> : null}
        <Button href={practice.href} variant="secondary">{practice.label}</Button>
      </div>
    </>
  );
}

function Sessions({ progress, skill, copy }: { progress: QuizProgressPayload; skill: string; copy: Copy }) {
  const sessions = progress.recent_sessions || [];
  const titles = bankTitlesByCode(progress.banks || [], skill);
  if (!sessions.length) return <p className={page.meta}>Chưa có phiên nào.</p>;
  return (
    <ul className={page.list}>
      {sessions.map((s, index) => {
        const name = quizHistoryBankDisplay(s.code, (s.code && titles.get(s.code)) || undefined, skill || undefined).label;
        const date = formatVnDate(s.ended_at);
        const facts = [
          date && `Kết thúc ${date}`,
          s.duration_sec ? durationWords(s.duration_sec) : '',
          s.ended_by === 'paused' ? 'Tạm dừng, chưa xong' : '',
        ].filter(Boolean).join(' · ');
        return (
          <li key={`${s.ended_at || 'session'}:${index}`} className={page.row}>
            <div className={page.rowText}>
              <p className={page.itemTitle}>{name || 'Bộ câu hỏi'}</p>
              <p className={page.meta}>{facts}</p>
            </div>
            <p className={styles.sessionScore}>
              {s.withheld_until_released
                ? 'Chờ giáo viên công bố'
                : `${s.accuracy == null ? '' : `Chính xác ${formatPercent(s.accuracy)} · `}${copy.masteredColumn} ${s.words_mastered || 0}`}
            </p>
          </li>
        );
      })}
    </ul>
  );
}

export function QuizProgressV2() {
  const {
    skill, copy, progress, progressError, setReloadVersion, mistakes, mistakesError, setMistakesReloadVersion,
  } = useQuizProgress();
  const parent = { label: copy.area === 'grammar' ? 'Ngữ pháp' : copy.area === 'vocab' ? 'Từ vựng' : copy.backLabel, href: copy.backHref };
  const crumbs = [
    ...(PRACTICE && copy.area !== 'course' ? [{ label: 'Luyện tập', href: PRACTICE }] : []),
    ...(copy.area === 'mixed' ? [] : [parent]),
    { label: 'Tiến độ luyện tập' },
  ];
  return (
    <LearnerPage title="Tiến độ luyện tập" lead={copy.heroSub} crumbs={crumbs}>
      <Tabs label="Phần luyện" items={FILTERS} active={FILTERS.some((f) => f.id === skill) ? skill : ''} />
      {progressError ? (
        <RetryNotice title="Chưa tải được tiến độ." onRetry={() => setReloadVersion((v) => v + 1)}>
          Kết quả luyện của bạn không bị mất.
        </RetryNotice>
      ) : !progress ? <PageState kind="loading" title="Đang tải tiến độ" /> : (
        <>
          <Overview progress={progress} copy={copy} />
          <PageBlock id="can-on" title="Câu cần ôn" note={mistakes?.items?.length ? copy.mistakesHint : undefined}>
            <Mistakes
              data={mistakes}
              failed={Boolean(mistakesError)}
              skill={skill}
              banks={progress.banks}
              copy={copy}
              onRetry={() => setMistakesReloadVersion((v) => v + 1)}
            />
          </PageBlock>
          <PageBlock id="lich-su" title="Phiên gần đây">
            <Sessions progress={progress} skill={skill} copy={copy} />
          </PageBlock>
        </>
      )}
    </LearnerPage>
  );
}
