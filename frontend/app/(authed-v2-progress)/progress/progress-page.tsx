'use client';

// /progress (LEARNERCORE-0063 FR-061, FR-077, FR-087; sheet TienDo).
//
// - One row per skill: work done, latest result under FR-077, and a link to the
//   history page that already exists. Only existing APIs are read (see
//   `lib/progress-model.mjs`); each source is read on its own, so one failure
//   marks only that row, and "Thử lại" there reads that row again. Listening and Reading read `GET /api/student/skill-hub`.
// - Goal band and exam date are edited here and saved through
//   `PATCH /auth/profile`, the same place "Lần đầu vào" and Today use. When the
//   `profile_update` kill switch answers 503 `feature_disabled`, the two fields
//   turn read-only with a sentence saying editing is paused.
// - FR-087: when G04's `GET /api/me/courses` sends `content_visible_until`,
//   the cut-off line is shown; a 410 `content_expired` on a row says "Bài này
//   đã hết thời hạn xem." without an error code.
import { useCallback, useEffect, useId, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { Select } from '@/components/ui/select';
import { liveHref } from '@/components/ui/shell/learner-sections';
import { useLearnerMe } from '@/components/learner/learner-frame';
import { useAuth } from '@/lib/auth/auth-provider';
import { getCurrentProfile } from '@/lib/auth-api';
import { getBrowserJson, patchBrowserJsonAt } from '@/lib/browser-api';
import { contentVisibleLine, formatVnDate, normalizeMyCourses } from '@/lib/account-model.mjs';
import {
  goalFromMe,
  grammarRow,
  isContentExpired,
  isFeatureDisabled,
  listeningRow,
  mockOverallLine,
  readingRow,
  speakingRow,
  vocabRow,
  writingRow,
  type SkillFacts,
} from '@/lib/progress-model.mjs';
import { SKILL_HUB_HREFS } from '@/lib/skill-hub-model.mjs';
import { START_BANDS } from '@/lib/start-flow-model.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';
import { isWritingUnassignedProfileError } from '@/lib/writing-empty-profile.mjs';

import styles from './progress.module.css';

type SkillId = 'speaking' | 'writing' | 'listening' | 'reading' | 'vocab' | 'grammar';
type RowState =
  | { kind: 'loading' }
  | { kind: 'ready'; facts: SkillFacts }
  | { kind: 'error'; expired: boolean; retrying?: boolean };

type SkillPath =
  | '/sessions/stats'
  | '/api/writing/my-essays'
  | '/api/student/skill-hub'
  | '/api/quiz/progress';
type Skill = {
  id: SkillId; name: string; path: SkillPath; query: Record<string, string> | null;
  build: (raw: unknown) => SkillFacts | null; href: string | null; linkLabel: string;
};

const SKILLS: readonly Skill[] = [
  { id: 'speaking', name: 'Speaking', path: '/sessions/stats', query: { limit: '1' }, build: speakingRow, href: liveHref({ href: '/speaking#history', today: null }), linkLabel: 'Lịch sử buổi luyện' },
  { id: 'writing', name: 'Writing', path: '/api/writing/my-essays', query: null, build: writingRow, href: liveHref({ href: '/writing/dashboard', today: null }), linkLabel: 'Xem bài Writing' },
  { id: 'listening', name: 'Listening', path: '/api/student/skill-hub', query: { skill: 'listening' }, build: listeningRow, href: liveHref({ href: '/listening', today: null }), linkLabel: 'Xem Listening' },
  { id: 'reading', name: 'Reading', path: '/api/student/skill-hub', query: { skill: 'reading' }, build: readingRow, href: liveHref({ href: SKILL_HUB_HREFS.reading, today: '/reading/test' }), linkLabel: 'Mở Reading' },
  { id: 'vocab', name: 'Từ vựng', path: '/api/quiz/progress', query: { skill_area: 'vocab' }, build: vocabRow, href: liveHref({ href: '/vocabulary/hub', today: null }), linkLabel: 'Xem Từ vựng' },
  { id: 'grammar', name: 'Grammar', path: '/api/quiz/progress', query: { skill_area: 'grammar' }, build: grammarRow, href: liveHref({ href: '/quiz/progress?skill_area=grammar', today: '/grammar/exercises' }), linkLabel: 'Xem Grammar' },
];

const TARGET_BAND_HINT = 'Band mục tiêu giúp cá nhân hoá nhận xét bài Speaking và gợi ý luyện tập hằng ngày; thang chấm điểm IELTS không thay đổi theo mục này.';
/**
 * The choices of "Band muốn đạt". A goal saved elsewhere (a teacher can set any band up to 9)
 * joins them, so it is shown and can be chosen again; it is never sent back from here.
 */
function bandOptions(savedBand: string) {
  const saved = Number(savedBand);
  const extra = saved > 0 && saved <= 9 && !START_BANDS.includes(savedBand) ? [savedBand] : [];
  const bands = [...START_BANDS, ...extra].sort((a, b) => Number(a) - Number(b));
  return [{ value: '', label: 'Chưa đặt' }, ...bands.map((b) => ({ value: b, label: b }))];
}
const INITIAL_ROWS: Record<SkillId, RowState> = {
  speaking: { kind: 'loading' }, writing: { kind: 'loading' }, listening: { kind: 'loading' }, reading: { kind: 'loading' }, vocab: { kind: 'loading' }, grammar: { kind: 'loading' },
};

const apiReady = () => whenGlobalReady(() => typeof window.api?.getWith === 'function', 'window.api (progress)');

/** Reads one skill, on first load and on retry. Never throws: a failed read is a row state. */
async function loadSkill(skill: Skill, signal: AbortSignal, ready: Promise<boolean>): Promise<RowState> {
  const ok = await ready;
  if (!ok || signal.aborted) return { kind: 'error', expired: false };
  try {
    const query = skill.query ? new URLSearchParams(skill.query) : undefined;
    const facts = skill.build(await getBrowserJson(skill.path, query, signal));
    return facts ? { kind: 'ready', facts } : { kind: 'error', expired: false };
  } catch (error) {
    // No Writing profile yet (a course buyer, a learner in no class): nothing handed in, not a failed read.
    if (skill.id === 'writing' && isWritingUnassignedProfileError(error)) {
      const none = writingRow({ essays: [] });
      if (none) return { kind: 'ready', facts: none };
    }
    return { kind: 'error', expired: isContentExpired(error) };
  }
}

function SkillRow({ skill, state, onRetry }: { skill: Skill; state: RowState; onRetry: (skill: Skill) => void }) {
  const nameRef = useRef<HTMLHeadingElement>(null);
  const canRetry = state.kind === 'error' && !state.expired;
  const hadRetry = useRef(false);
  // The button is gone once the row loads. Whoever was on it goes to the skill's
  // name; a learner who has moved on to another control stays there.
  useEffect(() => {
    const lost = !document.activeElement || document.activeElement === document.body;
    if (hadRetry.current && !canRetry && lost) nameRef.current?.focus();
    hadRetry.current = canRetry;
  }, [canRetry]);
  return (
    <li className={styles.row}>
      <div className={styles.rowMain}>
        <h3 ref={nameRef} tabIndex={-1} className={styles.skill}>{skill.name}</h3>
        {state.kind === 'loading' ? <p className={styles.muted}>Đang tải…</p> : null}
        {state.kind === 'error' ? (
          <p className={styles.error}>
            {state.expired ? 'Bài này đã hết thời hạn xem.' : `Chưa tải được số liệu ${skill.name}.`}
          </p>
        ) : null}
        {state.kind === 'error' && canRetry ? (
          <Button
            variant="secondary"
            className={styles.retry}
            aria-label={state.retrying ? `Đang tải số liệu ${skill.name}` : `Thử lại số liệu ${skill.name}`}
            loading={state.retrying === true}
            loadingLabel="Đang tải…"
            onClick={() => onRetry(skill)}
          >
            Thử lại
          </Button>
        ) : null}
        {state.kind === 'ready' ? (
          <p className={styles.facts}>
            <span>{state.facts.done}</span>
            {state.facts.result ? <span className={styles.result}>Gần nhất: {state.facts.result}</span> : null}
          </p>
        ) : null}
        {state.kind === 'ready' && state.facts.warning ? <p className={styles.error}>{state.facts.warning}</p> : null}
      </div>
      {skill.href ? <a href={skill.href} className={styles.link}>{skill.linkLabel}</a> : null}
    </li>
  );
}

type GoalMode = 'edit' | 'locked';

function GoalBlock({ me, onGoalSaved }: { me: unknown; onGoalSaved?: (profile: unknown) => void }) {
  const dateId = useId();
  const lockedHintId = useId();
  const dateInputRef = useRef<HTMLInputElement | null>(null);
  const [saved, setSaved] = useState(() => goalFromMe(me));
  const [band, setBand] = useState(saved.band);
  const [examDate, setExamDate] = useState(saved.examDate);
  const [mode, setMode] = useState<GoalMode>('edit');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<'saved' | 'kept' | 'invalid_date' | 'reload' | 'error' | null>(null);

  // PATCH /auth/profile clears exam_date when given null while ignoring null
  // target_band, so send exam_date: null only when intentionally emptied (never
  // when the browser reports validity.badInput for a partial/invalid date).
  const save = useCallback(async () => {
    if (busy) return;
    if (dateInputRef.current?.validity?.badInput) {
      setNote('invalid_date');
      return;
    }
    setBusy(true);
    setNote(null);
    const body: { target_band?: number; exam_date?: string | null } = {};
    if (START_BANDS.includes(band)) body.target_band = Number(band);
    if (/^\d{4}-\d{2}-\d{2}$/.test(examDate)) body.exam_date = examDate;
    else if (!examDate && saved.examDate) body.exam_date = null;
    try {
      if (Object.keys(body).length) await patchBrowserJsonAt('/auth/profile', '/auth/profile', body);
    } catch (error) {
      if (isFeatureDisabled(error)) setMode('locked');
      else setNote('error');
      setBusy(false);
      return;
    }
    try {
      const canonicalProfile = await getCurrentProfile();
      const canonical = goalFromMe(canonicalProfile);
      const kept = !band && !!canonical.band;
      setSaved(canonical);
      setBand(canonical.band);
      setExamDate(canonical.examDate);
      setNote(kept ? 'kept' : 'saved');
      onGoalSaved?.(canonicalProfile);
    } catch {
      setNote('reload');
    } finally {
      setBusy(false);
    }
  }, [band, busy, examDate, onGoalSaved, saved.examDate]);

  if (mode === 'locked') {
    return (
      <>
        <Notice kind="info" live="status" className={styles.notice}>
          Tạm khoá sửa mục tiêu để bảo trì. Bạn vẫn xem được mục tiêu đã lưu.
        </Notice>
        <dl className={styles.goalView}>
          <div><dt>Band muốn đạt</dt><dd aria-describedby={lockedHintId}>{saved.band || 'Chưa đặt'}</dd></div>
          <div><dt>Ngày thi dự kiến</dt><dd>{formatVnDate(saved.examDate ? `${saved.examDate}T00:00:00+07:00` : null) ?? 'Chưa đặt'}</dd></div>
        </dl>
        <p id={lockedHintId} className={styles.hint}>{TARGET_BAND_HINT}</p>
      </>
    );
  }

  return (
    <>
      <div className={styles.fields}>
        <Select label="Band muốn đạt" hint={TARGET_BAND_HINT} options={bandOptions(saved.band)} value={band} onChange={(value) => { setBand(value); setNote(null); }} />
        <div className={styles.dateField}>
          <label htmlFor={dateId} className={styles.label}>Ngày thi dự kiến</label>
          <input
            ref={dateInputRef}
            id={dateId}
            type="date"
            className={styles.dateInput}
            value={examDate}
            onChange={(event) => {
              setExamDate(event.target.value);
              setNote(null);
            }}
            aria-describedby={`${dateId}-hint`}
          />
          <p id={`${dateId}-hint`} className={styles.hint}>Để trống nếu chưa có ngày thi.</p>
        </div>
      </div>
      {note === 'invalid_date' ? (
        <Notice kind="error" live="alert" className={styles.notice}>
          Ngày thi dự kiến chưa hợp lệ. Hãy nhập đủ ngày hoặc xoá hẳn rồi lưu lại.
        </Notice>
      ) : null}
      {note === 'error' ? <Notice kind="error" live="alert" className={styles.notice}>Chưa lưu được mục tiêu. Thử lại.</Notice> : null}
      {note === 'kept' ? (
        <Notice kind="warning" live="alert" className={styles.notice}>
          Band mục tiêu đã lưu không bỏ trống được. Bạn có thể đổi sang band khác.
        </Notice>
      ) : null}
      {note === 'reload' ? (
        <Notice kind="warning" live="alert" className={styles.notice}>
          Đã lưu, nhưng chưa tải lại được mục tiêu. Tải lại trang để xem.
        </Notice>
      ) : null}
      <div className={styles.actions}>
        <Button variant="primary" onClick={() => void save()} loading={busy} loadingLabel="Đang lưu…">Lưu mục tiêu</Button>
        <p role="status" className={styles.muted}>{note === 'saved' ? 'Đã lưu mục tiêu.' : ''}</p>
      </div>
    </>
  );
}

/**
 * The private rows hang under a key of the signed-in account: a session change
 * or sign-out unmounts them in the same render, so another account's numbers
 * never stay on screen (late replies land in an unmounted, aborted tree).
 */
export function ProgressPage() {
  const { status, user } = useAuth();
  const accountId = status === 'signed-in' ? user?.id ?? null : null;
  useEffect(() => {
    if (status === 'signed-out') window.location.replace('/login');
  }, [status]);
  if (!accountId) {
    return (
      <div className={styles.page}>
        <p role="status" className={styles.muted}>Đang tải tiến độ…</p>
      </div>
    );
  }
  return <ProgressContent key={accountId} accountId={accountId} />;
}

function ProgressContent({ accountId }: { accountId: string }) {
  const learner = useLearnerMe();
  const [rows, setRows] = useState<Record<SkillId, RowState>>(INITIAL_ROWS);
  const [mockSittings, setMockSittings] = useState<unknown>(null);
  const [canonicalMe, setCanonicalMe] = useState<unknown>(null);
  const [visibleLine, setVisibleLine] = useState<string | null>(null);
  // The current load: leaving the page or changing account aborts it, retries included.
  const loadRef = useRef<{ signal: AbortSignal; retrying: Set<SkillId> } | null>(null);

  useEffect(() => {
    const abort = new AbortController();
    loadRef.current = { signal: abort.signal, retrying: new Set() };
    setRows(INITIAL_ROWS);
    setMockSittings(null);
    setCanonicalMe(null);
    setVisibleLine(null);
    const ready = apiReady();
    SKILLS.forEach(async (skill) => {
      const next = await loadSkill(skill, abort.signal, ready);
      if (!abort.signal.aborted) setRows((prev) => ({ ...prev, [skill.id]: next }));
    });
    (async () => {
      if (!(await ready) || abort.signal.aborted) return;
      await Promise.all([
        (async () => {
          try {
            const payload = await getBrowserJson('/api/mock-exams/my-sittings', undefined, abort.signal);
            if (!abort.signal.aborted) setMockSittings(payload);
          } catch {
            // Optional mock overall line: stay hidden if unavailable.
          }
        })(),
        (async () => {
          try {
            const courses = normalizeMyCourses(await getBrowserJson('/api/me/courses', undefined, abort.signal));
            if (!abort.signal.aborted) setVisibleLine(contentVisibleLine(courses));
          } catch {
            // G04 not there yet, or the read failed: no cut-off line (FR-087).
          }
        })(),
      ]);
    })();
    return () => abort.abort();
  }, [accountId]);

  const retry = useCallback(async (skill: Skill) => {
    const load = loadRef.current;
    if (!load || load.signal.aborted || load.retrying.has(skill.id)) return;
    load.retrying.add(skill.id);
    setRows((prev) => ({ ...prev, [skill.id]: { kind: 'error', expired: false, retrying: true } }));
    const next = await loadSkill(skill, load.signal, apiReady());
    load.retrying.delete(skill.id);
    if (!load.signal.aborted) setRows((prev) => ({ ...prev, [skill.id]: next }));
  }, []);

  const activeMe = learner.status === 'ready' && learner.me.id === accountId ? learner.me : null;
  const mockOverall = mockOverallLine(mockSittings, activeMe ? (canonicalMe ?? activeMe) : null);

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <p className={styles.eyebrow}>Tiến độ</p>
        <h1 className={styles.title}>Bạn đã làm được gì</h1>
        <p className={styles.lead}>Số bài đã làm và kết quả gần nhất của từng kỹ năng.</p>
        {visibleLine ? <p className={styles.notice}>{visibleLine}</p> : null}
      </header>

      <section className={styles.section} aria-labelledby="ky-nang">
        <h2 id="ky-nang" className={styles.sectionTitle}>Theo kỹ năng</h2>
        <ul className={styles.rows}>
          {SKILLS.map((skill) => <SkillRow key={skill.id} skill={skill} state={rows[skill.id]} onRetry={retry} />)}
        </ul>
        {mockOverall ? (
          <div className={styles.mockOverall}>
            <div className={styles.rowMain}>
              <h3 className={styles.skill}>Band tổng gần nhất (thi thử)</h3>
              <p className={styles.facts}>
                <span className={styles.result}>{mockOverall.summary}</span>
                {mockOverall.goalNote ? <span>{mockOverall.goalNote}</span> : null}
              </p>
            </div>
            {mockOverall.sittingId ? (
              <a href={`/tests/mock/result?sitting=${encodeURIComponent(mockOverall.sittingId)}`} className={styles.link}>
                Xem kết quả
              </a>
            ) : null}
          </div>
        ) : null}
        <p className={styles.hint}>
          Band chỉ hiện khi có bài Speaking, Writing, hoặc đề Listening/Reading đầy đủ đã chấm có band. Đề rút gọn, Từ vựng và Grammar hiện số câu đúng của lần gần nhất.
        </p>
      </section>

      <section className={styles.section} aria-labelledby="muc-tieu">
        <h2 id="muc-tieu" className={styles.sectionTitle}>Mục tiêu</h2>
        {learner.status === 'loading' ? <p role="status" className={styles.muted}>Đang tải mục tiêu…</p> : null}
        {learner.status === 'error' ? (
          <Notice kind="error" live="alert">Chưa tải được mục tiêu đã lưu. Tải lại trang để thử lại.</Notice>
        ) : null}
        {learner.status === 'ready' && learner.me.id === accountId ? (
          <GoalBlock key={learner.me.id} me={learner.me} onGoalSaved={setCanonicalMe} />
        ) : null}
      </section>
    </div>
  );
}
