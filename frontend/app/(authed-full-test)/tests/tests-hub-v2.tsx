'use client';

// Thi thử `/tests` v2 (LEARNERCORE-0063 T16, FR-080…FR-084; sheet ThiThu).
// Drawn only when learner_v2 is on (`tests-tree-switch.tsx`).
//
// - `GET /api/student/tests` gives the assigned mock tests, the results and the
//   credit balance; each block reads its own `degraded` flag and fails alone.
// - `GET /api/mock-exams/my-sittings` is kept from the old page only for the
//   Speaking part a learner still owes, which the endpoint above cannot say.
// - The screen rule is PHONEGATE-0081: no way into a full test on a narrow
//   screen, but a sitting that already started always reopens (câu hỏi 28).
import { useCallback, useEffect, useRef, useState } from 'react';

import { LearnerPage, PageBlock as Block, RetryNotice } from '@/components/learner/learner-page';
import page from '@/components/learner/learner-page.module.css';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { CreditsEmptyNotice } from '@/components/ui/result/credits-empty-notice';
import { liveHref } from '@/components/ui/shell/learner-sections';
import { getBrowserJson } from '@/lib/browser-api';
import { formatFullTestCreditNotice } from '@/lib/full-test-credits';
import type { PendingMockSitting } from '@/lib/mock-pending-sittings-model.mjs';
import type { ApiGetJson } from '@/lib/openapi-contract';
import { DESKTOP_ZOOM_NOTE_VI, useFinePointer } from '@/lib/use-fine-pointer';
import { useFullTestCredits } from '@/lib/use-full-test-credits';
import { useFullTestGate, useReportFullTestPhoneBlocked, type FullTestGateDecision } from '@/lib/use-full-test-gate';
import { withDeadline } from '@/lib/request-with-timeout.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

import {
  appendResults,
  ASSIGNED_STATE_LABELS,
  assignedFacts,
  kindLabel,
  normalizeTests,
  resultDate,
  resultText,
  safeHref,
  speakingOwed,
  type AssignedExam,
  type TestsHub,
} from './tests-hub-v2-model';
import styles from './tests-hub-v2.module.css';

type Load<T> = { kind: 'loading' } | { kind: 'error' } | { kind: 'ready'; value: T };

const ACCOUNT = liveHref({ href: '/account', today: null });
const PRACTICE = liveHref({ href: '/practice', today: null });

// Writing has no full test of its own yet (G08), so it has no row (FR-080).
const FULL_TESTS = [
  { name: 'Listening', lead: '4 Part, nghe một lần', href: '/listening/tests', usesCredits: false },
  { name: 'Reading', lead: '3 Passage', href: '/reading/test', usesCredits: false },
  // `view=all`: the Speaking hub has no full-test panel of its own.
  { name: 'Speaking', lead: 'Part 1, 2, 3, ghi âm và AI chấm', href: '/speaking?view=all&tab=fulltest', usesCredits: true },
];
const MINI_TESTS = [
  { name: 'Listening', lead: 'Một phần ngắn, không quy ra band', href: '/listening/mini-test' },
  { name: 'Reading', lead: 'Một phần ngắn, không quy ra band', href: '/reading/mini-test' },
];

type HubPath = '/api/student/tests' | '/api/mock-exams/my-sittings';

async function read<Path extends HubPath>(path: Path, signal: AbortSignal, query?: URLSearchParams): Promise<ApiGetJson<Path>> {
  const ready = await whenGlobalReady(() => typeof window.api?.getWith === 'function', 'window.api (tests hub)', { signal });
  if (!ready) throw new Error('window.api is not available');
  return withDeadline(getBrowserJson(path, query, signal));
}

/** One read per mount and per retry; a withdrawn read never writes state. */
function useRead<T>(path: HubPath, parse: (raw: unknown) => T | null) {
  const [state, setState] = useState<Load<T>>({ kind: 'loading' });
  const [round, setRound] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    setState({ kind: 'loading' });
    read(path, abort.signal).then(
      (raw) => {
        if (abort.signal.aborted) return;
        const value = parse(raw);
        setState(value === null ? { kind: 'error' } : { kind: 'ready', value });
      },
      () => { if (!abort.signal.aborted) setState({ kind: 'error' }); },
    );
    return () => abort.abort();
  }, [path, parse, round]);
  const retry = useCallback(() => setRound((n) => n + 1), []);
  return { state, setState, retry };
}

function PhoneNotice({ minViewportPx }: { minViewportPx: number }) {
  const finePointer = useFinePointer();
  return (
    <Notice kind="warning" title="Không thể làm full test trên điện thoại." live="none"
      action={PRACTICE ? <a href={PRACTICE}>Luyện từng phần</a> : undefined}>
      Cần màn hình rộng từ {minViewportPx}px (máy tính hoặc máy tính bảng xoay ngang). Mini test và luyện
      từng phần vẫn làm được trên điện thoại.{finePointer ? ` ${DESKTOP_ZOOM_NOTE_VI}` : null}
    </Notice>
  );
}

const NeedsWiderScreen = () => <span className={page.meta}>Cần máy tính hoặc máy tính bảng</span>;

/** Started sittings and Speaking parts still owed: the first thing on the page. */
function Unfinished({ exams, owed }: { exams: AssignedExam[]; owed: PendingMockSitting[] }) {
  if (!exams.length && !owed.length) return null;
  return (
    <section className={styles.unfinished} aria-labelledby="tests-unfinished">
      <h2 id="tests-unfinished" className={styles.unfinishedTitle}>Bài thi chưa xong</h2>
      <ul className={page.plainList}>
        {exams.map((e) => (
          <li key={e.key} className={styles.unfinishedRow}>
            <div className={page.rowText}>
              <p className={page.itemTitle}>{e.title}</p>
              <p className={page.meta}>Bạn đã vào kỳ thi này và chưa nộp bài. Đồng hồ của phần đang mở vẫn chạy khi bạn rời trang.</p>
            </div>
            {e.href ? <Button href={e.href}>Làm tiếp</Button> : null}
          </li>
        ))}
        {owed.map((s) => (
          <li key={s.sittingId} className={styles.unfinishedRow}>
            <div className={page.rowText}>
              <p className={page.itemTitle}>{s.title}</p>
              <p className={page.meta}>Còn phần Speaking.</p>
            </div>
            <Button href={s.href} variant={s.canStartSpeaking ? 'primary' : 'secondary'}>
              {s.canStartSpeaking ? 'Làm phần Speaking' : 'Xem trạng thái Speaking'}
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function SelfChosen({ gate, minViewportPx }: { gate: FullTestGateDecision; minViewportPx: number }) {
  const credits = useFullTestCredits();
  const cost = credits ? formatFullTestCreditNotice(credits) : null;
  const lacking = credits?.metered && cost && !cost.enough ? credits : null;
  const [showCredits, setShowCredits] = useState(false);
  const full = FULL_TESTS.filter((t) => safeHref(t.href));
  const mini = MINI_TESTS.filter((t) => safeHref(t.href));
  return (
    <Block id="tests-self" title="Đề tự chọn" note="Làm lúc nào cũng được, làm lại được.">
      <h3 className={page.groupTitle}>Full test từng kỹ năng</h3>
      {gate === 'blocked' ? <PhoneNotice minViewportPx={minViewportPx} /> : null}
      <ul className={page.list}>
        {full.map((t) => {
          const short = t.usesCredits && lacking !== null;
          return (
            <li key={t.name} className={page.row}>
              <div className={page.rowText}>
                <p className={page.itemTitle}>Full test {t.name}</p>
                <p className={page.meta}>
                  {t.lead}
                  {t.usesCredits && credits?.metered ? ` · dùng ${credits.required} lượt chấm AI` : ''}
                </p>
                {short ? <p className={styles.warn}>Không đủ lượt</p> : null}
              </div>
              <div className={page.action}>
                {gate === 'blocked' ? <NeedsWiderScreen /> : null}
                {gate === 'allowed' && short ? (
                  <Button variant="secondary" aria-expanded={showCredits} aria-controls="tests-credits"
                    onClick={() => setShowCredits((v) => !v)}>
                    Xem cách thêm lượt
                  </Button>
                ) : null}
                {gate === 'allowed' && !short ? (
                  <Button href={t.href} variant="secondary" aria-label={`Chọn đề full test ${t.name}`}>Chọn đề</Button>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
      <div id="tests-credits">
        {showCredits && lacking?.balance === 0 ? (
          <CreditsEmptyNotice source={lacking.creditSource} accountHref={ACCOUNT} live="status"
            draftNote={`Full test Speaking cần ${lacking.required} lượt.`} />
        ) : null}
        {showCredits && lacking && lacking.balance > 0 && cost ? (
          <Notice kind="warning" title="Không đủ lượt chấm AI." live="status"
            action={cost.linkHref && ACCOUNT ? <a href={ACCOUNT}>{cost.linkLabel}</a> : undefined}>
            {[cost.text, cost.sourceNote].filter(Boolean).join(' ')}
          </Notice>
        ) : null}
      </div>
      <h3 className={page.groupTitle}>Mini test</h3>
      <ul className={page.list}>
        {mini.map((t) => (
          <li key={t.name} className={page.row}>
            <div className={page.rowText}>
              <p className={page.itemTitle}>Mini test {t.name}</p>
              <p className={page.meta}>{t.lead}</p>
            </div>
            <div className={page.action}>
              <Button href={t.href} variant="secondary" aria-label={`Chọn đề mini test ${t.name}`}>Chọn đề</Button>
            </div>
          </li>
        ))}
      </ul>
    </Block>
  );
}

function AssignedAction({ exam, gate, busyElsewhere }: {
  exam: AssignedExam; gate: FullTestGateDecision; busyElsewhere: boolean;
}) {
  if (exam.state === 'released') {
    return exam.href ? <Button href={exam.href} variant="secondary" aria-label={`Xem kết quả ${exam.title}`}>Xem kết quả</Button> : null;
  }
  if (exam.state !== 'open' || !exam.href) return null;
  if (exam.inProgress) return <Button href={exam.href} variant="secondary" aria-label={`Làm tiếp ${exam.title}`}>Làm tiếp</Button>;
  // One sitting at a time: the server refuses a second one.
  if (busyElsewhere) return <span className={page.meta}>Hoàn thành bài thi đang dở trước</span>;
  if (gate === 'blocked') return <NeedsWiderScreen />;
  return gate === 'allowed' ? <Button href={exam.href} aria-label={`Vào thi ${exam.title}`}>Vào thi</Button> : null;
}

function Assigned({ exams, gate, minViewportPx }: {
  exams: AssignedExam[]; gate: FullTestGateDecision; minViewportPx: number;
}) {
  const inProgress = exams.some((e) => e.inProgress);
  const entryBlocked = gate === 'blocked' && exams.some((e) => e.state === 'open' && !e.inProgress);
  return (
    <Block id="tests-assigned" title="Mock test được giao">
      {entryBlocked ? <PhoneNotice minViewportPx={minViewportPx} /> : null}
      <ul className={page.list}>
        {exams.map((e) => (
          <li key={e.key} className={page.row}>
            <div className={page.rowText}>
              <p className={page.itemTitle}>
                {e.title}{e.retake ? <> <span className={styles.retake}>Bài thi lại</span></> : null}
              </p>
              {assignedFacts(e).map((line) => <p key={line} className={page.meta}>{line}</p>)}
              <p><span className={styles.badge} data-state={e.state}>{ASSIGNED_STATE_LABELS[e.state]}</span></p>
            </div>
            <div className={page.action}>
              <AssignedAction exam={e} gate={gate} busyElsewhere={inProgress && !e.inProgress} />
            </div>
          </li>
        ))}
      </ul>
    </Block>
  );
}

function Results({ hub, onMore, more, onRetry }: {
  hub: TestsHub; onMore: () => void; more: 'idle' | 'loading' | 'error'; onRetry: () => void;
}) {
  if (hub.degraded.has('results')) {
    return (
      <RetryNotice title="Chưa tải được kết quả thi." onRetry={onRetry}>
        Bài thi và điểm của bạn không bị mất.
      </RetryNotice>
    );
  }
  if (!hub.results.length) return <p className={page.meta}>Bạn chưa nộp bài thi nào.</p>;
  return (
    <>
      <ul className={page.list}>
        {hub.results.map((r) => {
          const facts = [kindLabel(r.kind), resultDate(r) && `nộp ngày ${resultDate(r)}`].filter(Boolean).join(' · ');
          return (
            <li key={r.key} className={page.row}>
              <div className={page.rowText}>
                <p className={page.itemTitle}>
                  {r.href ? <a className={`${page.titleLink} ${styles.resultLink}`} href={r.href}>{r.title}</a> : r.title}
                </p>
                <p className={page.meta}>{facts}</p>
              </div>
              <p className={styles.score}>{resultText(r)}</p>
            </li>
          );
        })}
      </ul>
      {more === 'error' ? (
        <RetryNotice title="Chưa tải được thêm kết quả." onRetry={onMore} />
      ) : hub.nextCursor ? (
        <Button className={page.more} variant="secondary" loading={more === 'loading'} loadingLabel="Đang tải thêm…" onClick={onMore}>
          Xem thêm
        </Button>
      ) : null}
    </>
  );
}

export function TestsHubV2() {
  const gate = useFullTestGate();
  useReportFullTestPhoneBlocked(gate.decision === 'blocked', '/tests', gate.width);
  const { state, setState, retry } = useRead('/api/student/tests', normalizeTests);
  const { state: owed, retry: retryOwed } = useRead('/api/mock-exams/my-sittings', speakingOwed);

  const [more, setMore] = useState<'idle' | 'loading' | 'error'>('idle');
  const moreAbort = useRef<AbortController | null>(null);
  useEffect(() => () => moreAbort.current?.abort(), []);
  const reload = () => { moreAbort.current?.abort(); setMore('idle'); retry(); };

  const hub = state.kind === 'ready' ? state.value : null;
  const loadMore = async () => {
    const cursor = hub?.nextCursor;
    if (!cursor) return;
    moreAbort.current?.abort();
    const abort = new AbortController();
    moreAbort.current = abort;
    setMore('loading');
    try {
      const next = normalizeTests(await read('/api/student/tests', abort.signal, new URLSearchParams({ cursor })));
      if (abort.signal.aborted) return;
      if (!next || next.degraded.has('results')) { setMore('error'); return; }
      setState((now) => (now.kind === 'ready'
        ? { kind: 'ready', value: { ...now.value, results: appendResults(now.value.results, next.results), nextCursor: next.nextCursor } }
        : now));
      setMore('idle');
    } catch {
      if (!abort.signal.aborted) setMore('error');
    }
  };

  const assignedFailed = state.kind === 'error' || hub?.degraded.has('assigned_exams');
  const started = hub?.assigned.filter((e) => e.inProgress) ?? [];
  return (
    <LearnerPage
      title="Thi thử"
      lead="Đề tự chọn theo từng kỹ năng, mock test giáo viên giao và mọi kết quả thi của bạn ở một chỗ."
    >
      <Unfinished exams={started} owed={owed.kind === 'ready' ? owed.value : []} />
      {owed.kind === 'error' ? (
        <RetryNotice title="Chưa kiểm được bạn còn phần Speaking nào chưa thi." onRetry={retryOwed} />
      ) : null}
      <SelfChosen gate={gate.decision} minViewportPx={gate.minViewportPx} />
      {assignedFailed ? (
        <Block id="tests-assigned" title="Mock test được giao">
          <RetryNotice title="Chưa tải được mock test được giao." onRetry={reload} />
        </Block>
      ) : hub?.assigned.length ? (
        <Assigned exams={hub.assigned} gate={gate.decision} minViewportPx={gate.minViewportPx} />
      ) : null}
      <Block id="tests-results" title="Kết quả">
        {state.kind === 'loading' ? <PageState kind="loading" title="Đang tải mock test và kết quả" /> : null}
        {state.kind === 'error' ? (
          <RetryNotice title="Chưa tải được kết quả thi." onRetry={reload}>
            Bài thi và điểm của bạn không bị mất.
          </RetryNotice>
        ) : null}
        {hub ? <Results hub={hub} more={more} onMore={() => void loadMore()} onRetry={reload} /> : null}
      </Block>
    </LearnerPage>
  );
}
