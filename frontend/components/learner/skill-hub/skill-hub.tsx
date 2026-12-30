'use client';

// One skill hub (LEARNERCORE-0063 T25, tờ HubKyNang), used by /speaking,
// /writing/dashboard, /listening and /reading when learner_v2 is on.
//
// - One `GET /api/student/skill-hub?skill=` on entry (FR-118).
// - Four blocks in a fixed order: Làm tiếp, Gợi ý cho bạn, Kho bài luyện,
//   Lịch sử và kết quả gần đây. Each reads its own `degraded` flag: a broken
//   part fails only its block, with "Thử lại" (FR-118).
// - Speaking adds "Theo dõi bài nói" after them: its cards load on their own
//   and hold no space, so anything below would jump when they arrive.
// - "Hết lượt" only for `metering = metered` and `total = 0`; `not_metered`
//   says self-chosen practice does not use credits (no number); `unknown`
//   says nothing (FR-116, HOLD patch, `creditsLine`).
// - "Kỹ năng chưa có trong khoá của bạn" only when the server blocks the skill
//   (FR-117); today it never does.
// - Links come from the server (relative paths) or `liveHref`, never built here.
import '@/styles/av2/tokens.css';
import '@/styles/av2/base.css';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { resumeClassNote } from '@/components/learner/resume-class-due';
import { LearnerFrame } from '@/components/learner/learner-frame';
import { SpeakingProgress4wCard } from '@/components/learner/speaking-progress-4w-card';
import { SpeakingRepeatedPhrasesCard } from '@/components/learner/speaking-repeated-phrases-card';
import { SpeakingShortAnswersCard } from '@/components/learner/speaking-short-answers-card';
import { SpeakingWeakPhonemesCard } from '@/components/learner/speaking-weak-phonemes-card';
import { PendingSubmissions } from '@/components/learner/writing-essays/pending-submissions';
import { Breadcrumb } from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { liveHref } from '@/components/ui/shell/learner-sections';
import { CreditsEmptyNotice } from '@/components/ui/result/credits-empty-notice';
import { av2FontClass } from '@/styles/av2/fonts';
import { postBrowserJsonAt } from '@/lib/browser-api';
import { resolveCorePlayerAdmissionForNavigation } from '@/lib/core-player-affinity.mjs';
import { secureRandomUuid } from '@/lib/secure-uuid.mjs';
import {
  SKILLS,
  SKILL_HUB_HREFS,
  SKILL_LABELS,
  catalogMetaCopy,
  creditsLine,
  hrefPath,
  normalizeSkillHub,
  resultCopy,
  sourceCopy,
  vnDateCopy,
  type Skill,
  type SkillHub as Hub,
  type SkillHubBlock,
  type SkillHubStarter,
} from '@/lib/skill-hub-model.mjs';
import { learnerErrorMessage } from '@/lib/learner-error-message.mjs';
import { withDeadline } from '@/lib/request-with-timeout.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

import styles from './skill-hub.module.css';

type Phase = { kind: 'loading' } | { kind: 'error' } | { kind: 'ready'; hub: Hub };

const PRACTICE = liveHref({ href: '/practice', today: null });
const ACCOUNT = liveHref({ href: '/account', today: null });
// What the hub can truthfully say is kept (item 361 HOLD): Writing keeps a
// local draft; a Speaking take lives only in the open player and is cleared
// when the learner leaves it.
const CREDITS_EMPTY_NOTE: Partial<Record<Skill, string>> = {
  writing: 'Bài Writing đang viết được lưu nháp trên máy này và không trừ lượt.',
  speaking: 'Bạn vẫn xem kho bài và kết quả cũ. Bản ghi âm chưa chấm không được giữ khi rời trang luyện nói.',
};

type BlockName = 'resume' | 'suggestions' | 'catalog' | 'history';
type Retry = { run: (block: BlockName) => void; busy: boolean };

function Section({ id, block, title, children }: { id?: string; block: BlockName; title: string; children: React.ReactNode }) {
  return (
    <section id={id} className={styles.block} aria-label={title} data-hub-block={block}>
      <h2 className={styles.blockTitle} tabIndex={-1}>{title}</h2>
      {children}
    </section>
  );
}

function BlockError({ block, retry }: { block: BlockName; retry: Retry }) {
  return (
    <Notice
      kind="warning"
      title="Chưa tải được phần này."
      live="none"
      action={(
        <Button variant="secondary" loading={retry.busy} loadingLabel="Đang tải" onClick={() => retry.run(block)}>
          Thử lại
        </Button>
      )}
    >
      Các phần khác vẫn dùng được.
    </Notice>
  );
}

function SkillTabs({ skill }: { skill: Skill }) {
  return (
    <nav aria-label="Kỹ năng" className={styles.tabs}>
      {SKILLS.map((s) => {
        const href = SKILL_HUB_HREFS[s];
        if (!liveHref({ href: hrefPath(href), today: null })) return null;
        return (
          <a key={s} href={href} className={styles.tab} aria-current={s === skill ? 'page' : undefined}>
            {SKILL_LABELS[s]}
          </a>
        );
      })}
    </nav>
  );
}

// A Speaking starter opens its session here, the same way the class page
// does (POST /sessions, then the Speaking admission); the others follow href.
function StarterButton({ starter }: { starter: SkillHubStarter }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  // The ID of a session that may already exist although its answer was lost: pressing again asks
  // for that one, not a second one.
  const pending = useRef<{ key: string; id: string } | null>(null);
  const run = useRef(0);
  useEffect(() => {
    // The router keeps this page behind the player, and so may the browser: on the way back the
    // button is free. A start still running then no longer opens a page or reports.
    const release = () => { run.current += 1; setBusy(false); };
    const onShow = (event: PageTransitionEvent) => { if (event.persisted) release(); };
    window.addEventListener('pageshow', onShow);
    return () => { window.removeEventListener('pageshow', onShow); release(); };
  }, []);
  const params = starter.sessionParams;
  if (!params) return <Button href={starter.href} variant="primary">Bắt đầu</Button>;
  const start = async () => {
    if (busy) return;
    setBusy(true);
    const mine = ++run.current;
    const key = JSON.stringify(params);
    if (pending.current?.key !== key) pending.current = { key, id: secureRandomUuid() };
    const request = pending.current;
    try {
      const created = await postBrowserJsonAt('/sessions', '/sessions', { ...params, client_session_id: request.id });
      const session = created && typeof created === 'object' ? created as Record<string, unknown> : null;
      const id = typeof session?.id === 'string' && session.id.trim() ? session.id.trim()
        : typeof session?.session_id === 'string' && session.session_id.trim() ? session.session_id.trim() : '';
      if (!id) throw new Error('Máy chủ không trả về buổi học hợp lệ.');
      const destination = await resolveCorePlayerAdmissionForNavigation('speaking', { session_id: id });
      if (run.current !== mine) return;
      pending.current = null;
      if (destination.startsWith('/practice/session?')) router.push(destination);
      else window.location.assign(destination);
    } catch (caught) {
      // A refused ID stays refused; a lost, cancelled, 429 or 5xx answer may still have made the session.
      const status = Number((caught as { status?: unknown } | null)?.status);
      if (status >= 400 && status < 500 && status !== 429 && pending.current === request) pending.current = null;
      if (run.current !== mine) return;
      const message = learnerErrorMessage(caught);
      if (message) window.showToast?.(`Không mở được bài: ${message}`, 'error', { timeout: 6000 });
      setBusy(false);
    }
  };
  return (
    <Button variant="primary" onClick={() => { void start(); }} disabled={busy}>
      {busy ? 'Đang mở…' : 'Bắt đầu'}
    </Button>
  );
}

function Resume({ hub, retry }: { hub: Hub; retry: Retry }) {
  if (hub.degraded.has('resume')) return <Section block="resume" title="Làm tiếp"><BlockError block="resume" retry={retry} /></Section>;
  if (hub.resume.length) {
    return (
      <Section block="resume" title="Làm tiếp">
        <ul className={styles.list}>
          {hub.resume.map((item) => (
            <li key={item.href} className={styles.row}>
              <div className={styles.rowText}>
                <span className={styles.itemTitle}>{item.title}</span>
                <span className={styles.meta}>
                  {item.state === 'draft' ? 'Bản nháp chưa nộp' : 'Đang làm dở'}
                  {vnDateCopy(item.updatedAt) ? ` · ${vnDateCopy(item.updatedAt)}` : ''}
                </span>
                {resumeClassNote(item) ? <span className={styles.meta}>{resumeClassNote(item)}</span> : null}
              </div>
              <Button href={item.href} variant="secondary">Làm tiếp</Button>
            </li>
          ))}
        </ul>
      </Section>
    );
  }
  if (!hub.starter) return null;
  return (
    <Section block="resume" title="Bắt đầu với một bài">
      <div className={styles.row}>
        <div className={styles.rowText}>
          <span className={styles.itemTitle}>{hub.starter.title}</span>
          {hub.starter.meta ? <span className={styles.meta}>{hub.starter.meta}</span> : null}
          {hub.starter.usesCredit ? <span className={styles.meta}>Nộp bài để AI chấm sẽ dùng 1 lượt.</span> : null}
        </div>
        <StarterButton starter={hub.starter} />
      </div>
    </Section>
  );
}

function Suggestions({ hub, retry }: { hub: Hub; retry: Retry }) {
  if (hub.degraded.has('suggestions')) {
    return <Section block="suggestions" title="Gợi ý cho bạn"><BlockError block="suggestions" retry={retry} /></Section>;
  }
  if (!hub.suggestions.length) return null;
  return (
    <Section block="suggestions" title="Gợi ý cho bạn">
      <ul className={styles.list}>
        {hub.suggestions.map((s, index) => (
          <li key={`${s.kind}-${index}`} className={styles.row}>
            <div className={styles.rowText}>
              <span className={styles.itemTitle}>{s.title}</span>
              {s.why ? <span className={styles.meta}>{s.why}</span> : null}
            </div>
            <Button href={s.href} variant="secondary">Mở</Button>
          </li>
        ))}
      </ul>
    </Section>
  );
}

function SpeakingTracking() {
  return (
    <section className={`${styles.block} ${styles.speakingTracking}`} aria-label="Theo dõi bài nói">
      <h2 className={styles.blockTitle}>Theo dõi bài nói</h2>
      <div className={styles.speakingCards}>
        <SpeakingWeakPhonemesCard />
        <SpeakingRepeatedPhrasesCard />
        <SpeakingProgress4wCard />
        <SpeakingShortAnswersCard />
      </div>
    </section>
  );
}

// The outlines and sample essays have no page in the library yet, so the second
// link opens the old list on purpose (item 550).
const WRITING_READING = [
  { label: 'Kiến thức Writing', href: '/library/writing-guides' },
  { label: 'Dàn bài và bài mẫu', href: '/writing/dashboard?tab=tips' },
];

function Catalog({ hub, retry }: { hub: Hub; retry: Retry }) {
  const label = SKILL_LABELS[hub.skill];
  if (hub.degraded.has('catalog')) return <Section block="catalog" id="catalog" title="Kho bài luyện"><BlockError block="catalog" retry={retry} /></Section>;
  return (
    <Section block="catalog" id="catalog" title="Kho bài luyện">
      {hub.catalog.length ? (
        <ul className={styles.grid}>
          {hub.catalog.map((g) => (
            <li key={g.group}>
              <a href={g.href} className={styles.card}>
                <span className={styles.itemTitle}>{g.label}</span>
                {catalogMetaCopy(g) ? <span className={styles.meta}>{catalogMetaCopy(g)}</span> : null}
              </a>
            </li>
          ))}
        </ul>
      ) : null}
      {hub.catalogHref && (hub.skill !== 'writing' || hub.catalog.length) ? <a href={hub.catalogHref} className={styles.link}>Tất cả đề {label} ›</a> : null}
      {hub.skill === 'writing' ? WRITING_READING.map((link) => (
        <a key={link.href} href={link.href} className={styles.link}>{link.label} ›</a>
      )) : null}
    </Section>
  );
}

function History({ hub, retry }: { hub: Hub; retry: Retry }) {
  const label = SKILL_LABELS[hub.skill];
  const title = 'Lịch sử và kết quả gần đây';
  if (hub.degraded.has('history')) return <Section block="history" id="history" title={title}><BlockError block="history" retry={retry} /></Section>;
  if (!hub.history.length) {
    return (
      <Section block="history" id="history" title={title}>
        <p className={styles.meta}>
          Bạn chưa nộp bài {label} nào. Bài đầu tiên bạn nộp sẽ hiện ở đây cùng kết quả.
        </p>
      </Section>
    );
  }
  return (
    <Section block="history" id="history" title={title}>
      <ul className={styles.list}>
        {hub.history.map((h, index) => {
          const result = resultCopy(h.result);
          const facts = [vnDateCopy(h.submittedAt), h.kind, sourceCopy(h.source)].filter(Boolean);
          return (
            <li key={`${h.href ?? h.title}-${index}`} className={styles.row}>
              <div className={styles.rowText}>
                <span className={styles.itemTitle}>{h.title}</span>
                <span className={styles.meta}>{facts.join(' · ')}</span>
                {result ? <span className={styles.result}>{result}</span> : null}
              </div>
              {h.href ? <Button href={h.href} variant="text">Xem phiếu</Button> : null}
            </li>
          );
        })}
      </ul>
      {hub.historyHref ? <a href={hub.historyHref} className={styles.link}>Xem tất cả bài đã làm ›</a> : null}
    </Section>
  );
}

function CreditsLine({ hub }: { hub: Hub }) {
  const line = creditsLine(hub.credits, hub.skill);
  if (!line) return null;
  // The hub's credits carry no `credit_source`, so the source is not guessed:
  // the generic line with the account link (item 361, D-381).
  if (line.kind === 'empty') return (
    <CreditsEmptyNotice accountHref={ACCOUNT} live="status" draftNote={CREDITS_EMPTY_NOTE[hub.skill]} />
  );
  if (line.kind === 'not_metered') {
    // Prompt bank off: there is no self-chosen Writing work to speak of.
    if (hub.skill === 'writing' && !hub.catalog.length) return null;
    return <p className={styles.meta}>Bài luyện {SKILL_LABELS[hub.skill]} tự chọn hiện không trừ lượt chấm AI.</p>;
  }
  return <p className={styles.meta}>Lượt chấm AI còn lại: <strong className={styles.number}>{line.total}</strong></p>;
}

/** Remounts for another skill or account, so nobody sees the previous data even for one frame. */
export function SkillHub({ skill, accountId }: { skill: Skill; accountId: string }) {
  return <SkillHubPage key={`${skill}:${accountId}`} skill={skill} accountId={accountId} />;
}

function SkillHubPage({ skill, accountId }: { skill: Skill; accountId: string }) {
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const [reloading, setReloading] = useState(false);
  const pageRef = useRef<HTMLDivElement>(null);
  const hasHub = useRef(false);
  // Only the newest request may draw; leaving the page retires them all.
  const latest = useRef(0);
  // Where focus goes once a "Thử lại" has settled.
  const focusAfter = useRef<BlockName | 'page' | null>(null);
  const label = SKILL_LABELS[skill];

  const load = useCallback(async () => {
    const run = ++latest.current;
    if (hasHub.current) setReloading(true);
    else setPhase({ kind: 'loading' });
    let hub: Hub | null = null;
    try {
      const ok = await whenGlobalReady(() => typeof window.api?.get === 'function', 'window.api (skill hub)');
      if (run !== latest.current) return;
      if (ok) hub = normalizeSkillHub(await withDeadline(window.api.get<unknown>(`/api/student/skill-hub?skill=${encodeURIComponent(skill)}`)), skill);
    } catch { /* Drawn below: the error page, or the page as it was. */ }
    if (run !== latest.current) return;
    setReloading(false);
    if (hub) {
      hasHub.current = true;
      setPhase({ kind: 'ready', hub });
    } else if (!hasHub.current) {
      setPhase({ kind: 'error' });
    }
  }, [skill]);

  useEffect(() => {
    void load();
    return () => { latest.current += 1; };
  }, [load]);
  const retryPage = useCallback(() => { focusAfter.current = 'page'; void load(); }, [load]);
  const retry: Retry = {
    busy: reloading,
    run: (block) => { focusAfter.current = block; void load(); },
  };

  // Layout effect: a passive one left over from the previous draw could run after
  // the press and use up the target before the reload has settled.
  useLayoutEffect(() => {
    const target = focusAfter.current;
    if (!target || phase.kind === 'loading') return;
    focusAfter.current = null;
    // The pressed button is gone, so focus fell to the body. A learner who has
    // moved on keeps their place, and a block still broken keeps its button.
    if (document.activeElement && document.activeElement !== document.body) return;
    const page = pageRef.current;
    const heading = target === 'page' ? null : page?.querySelector<HTMLElement>(`[data-hub-block="${target}"] h2`);
    (heading ?? page?.querySelector<HTMLElement>('h1'))?.focus();
  }, [phase]);

  const scrolled = useRef(false);
  useEffect(() => {
    if (scrolled.current || phase.kind !== 'ready' || phase.hub.blocked) return;
    scrolled.current = true;
    if (window.location.hash === '#history') {
      document.getElementById('history')?.scrollIntoView?.();
    }
  }, [phase]);

  let body: React.ReactNode;
  if (phase.kind === 'loading') {
    body = <PageState kind="loading" title={`Đang tải ${label}`} />;
  } else if (phase.kind === 'error') {
    body = (
      <Notice
        kind="error"
        title={`Chưa tải được trang ${label}.`}
        live="alert"
        action={<Button variant="secondary" onClick={retryPage}>Thử lại</Button>}
      />
    );
  } else if (phase.hub.blocked) {
    body = (
      <PageState
        kind="locked"
        title="Kỹ năng chưa có trong khoá của bạn"
        body={`Khoá học hiện tại của bạn chưa gồm chấm bài ${label}.`}
      />
    );
  } else {
    const hub = phase.hub;
    body = (
      <>
        <Resume hub={hub} retry={retry} />
        <Suggestions hub={hub} retry={retry} />
        <Catalog hub={hub} retry={retry} />
        <History hub={hub} retry={retry} />
        {skill === 'speaking' ? <SpeakingTracking /> : null}
      </>
    );
  }

  const crumbs = PRACTICE
    ? [{ label: 'Luyện tập', href: PRACTICE }, { label }]
    : [];
  return (
    <div className={`av2-root ${av2FontClass}`}>
      <LearnerFrame>
        <div ref={pageRef} className={styles.page} data-skill-hub={skill}>
          <div className={styles.main}>
            <header className={styles.header}>
              {crumbs.length ? <Breadcrumb items={crumbs} /> : null}
              <h1 className={styles.heading} tabIndex={-1}>{label}</h1>
              <SkillTabs skill={skill} />
              {phase.kind === 'ready' ? <CreditsLine hub={phase.hub} /> : null}
            </header>
            {skill === 'writing' ? <PendingSubmissions accountId={accountId} onSettled={load} /> : null}
            {body}
          </div>
        </div>
      </LearnerFrame>
    </div>
  );
}

export type { SkillHubBlock };
