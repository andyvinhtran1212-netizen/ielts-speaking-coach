'use client';

import { useEffect, useState } from 'react';
import dynamic from 'next/dynamic';
import { useSearchParams } from 'next/navigation';

import { useLearnerV2 } from '@/components/learner/skill-hub/use-learner-v2';
import { overallLine } from '@/lib/band-display-model.mjs';
import { priorMockComparison, weakestSkill } from '@/lib/mock-result-model.mjs';

import { useAuth } from '@/lib/auth/auth-provider';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';
import { leaveForParent } from '@/lib/redirect-notice-model.mjs';

// The v2 frame is a lazy chunk: with the flag off it is never requested.
const SourceV2 = dynamic(() => import('./mock-result-v2').then((m) => m.MockSourceV2), { ssr: false });
const NextStepsV2 = dynamic(() => import('./mock-result-v2').then((m) => m.MockNextStepsV2), { ssr: false });

export type BandValue = number | string | null;

export interface WritingTask {
  task?: string | null;
  /** "Task 1", "Task 2", or "Task 1A"/"Task 1B" for two tasks of one type. */
  label?: string | null;
  state?: string | null;
  essay_id?: string | null;
  word_count?: number | null;
  min_words?: number | null;
}

export interface LrSkill {
  skill?: string | null;
  state?: string | null;
  score?: number | null;
  max?: number | null;
  self_check_count?: number | null;
}

export interface MockResultPayload {
  final_bands?: Record<string, BandValue>;
  overall_min_skills?: number;
  banded_skill_count?: number;
  sitting_skills?: string[] | null;
  /** RESULTSHEET-0065 plan 5.1: true for a cohort exam or when the learner is on the exam's selected list, false for an open exam or an unselected learner, null when unknown. */
  is_assigned?: boolean | null;
  assigned_skills?: string[] | null;
  examiner_comment_vi?: string | null;
  per_skill_notes?: Record<string, unknown>;
  released_at?: string | null;
  listening_attempt_id?: string | null;
  reading_attempt_id?: string | null;
  writing_tasks?: WritingTask[];
  lr_skills?: LrSkill[];
  retest_flags?: Record<string, boolean>;
}

interface KeyedState<T> {
  key: string;
  value: T;
}

export interface ReviewCard {
  skill: string;
  icon: string;
  title: string;
  hint: string;
  href: string;
}

const SKILLS = [
  { key: 'listening', label: 'Listening' },
  { key: 'reading', label: 'Reading' },
  { key: 'writing', label: 'Writing' },
  { key: 'speaking', label: 'Speaking' },
] as const;

export const SKILL_LABELS: Record<string, string> = {
  listening: 'Listening',
  reading: 'Reading',
  writing: 'Writing',
  speaking: 'Speaking',
};

const TASK_LABELS: Record<string, string> = {
  task1: 'Task 1',
  task2: 'Task 2',
};

export function textOf(value: unknown) {
  return String(value == null ? '' : value);
}

function messageOf(caught: unknown) {
  return caught instanceof Error ? caught.message : String(caught);
}

function statusOf(caught: unknown) {
  if (!caught || typeof caught !== 'object' || !('status' in caught)) return null;
  return Number((caught as { status?: unknown }).status);
}

function isAbort(caught: unknown) {
  return caught instanceof DOMException && caught.name === 'AbortError';
}

function isPending(caught: unknown) {
  return statusOf(caught) === 403 || /chờ giám khảo|403/.test(messageOf(caught));
}

export function fmtBand(value: BandValue | undefined) {
  return value == null || value === '' ? '—' : Number(value).toFixed(1);
}

function bandPercent(value: BandValue | undefined) {
  if (value == null || value === '') return 0;
  return Math.round(Math.min(9, Math.max(0, Number(value))) / 9 * 100);
}

function taskLabel(task: WritingTask) {
  // The server names each task by its prompt type: a custom exam may set two
  // Task 1s, or a single Task 2 in the first slot.
  if (task.label) return task.label;
  const key = textOf(task.task);
  return TASK_LABELS[key] || key;
}

function RetestNotice({ flags }: { flags: Record<string, boolean> }) {
  const skills = Object.keys(SKILL_LABELS).filter((skill) => flags[skill]);
  if (!skills.length) return null;

  return (
    <section className="trf-section">
      <div className="trf-retest">
        <span className="trf-retest__icon" aria-hidden="true">↻</span>
        <span className="trf-retest__body">
          <span className="trf-retest__title">
            Giám khảo yêu cầu thi lại: {skills.map((skill) => SKILL_LABELS[skill]).join(', ')}
          </span>
          <span className="trf-retest__detail">
            Kết quả dưới đây vẫn là kết quả của lần thi này. Liên hệ lớp/trung tâm để sắp lịch thi lại phần được yêu cầu.
          </span>
        </span>
      </div>
    </section>
  );
}

function Notes({ notes }: { notes: Record<string, unknown> }) {
  const speaking = notes.speaking && typeof notes.speaking === 'object';
  const keys = Object.keys(notes).filter((key) => (
    Boolean(notes[key]) && !(key === 'speaking' && speaking)
  ));
  if (!keys.length) return null;

  return (
    <section className="trf-section">
      <h2 className="trf-h2">Ghi chú từng kỹ năng</h2>
      {keys.map((key) => (
        <div className="trf-note" key={key}>
          <div className="trf-note__skill">{key}</div>
          <div className="trf-note__body">{textOf(notes[key])}</div>
        </div>
      ))}
    </section>
  );
}

/** The detailed sheets this sitting can open, in the fixed skill order. */
export function reviewCards(data: MockResultPayload, sittingId: string): ReviewCard[] {
  const notes = data.per_skill_notes || {};
  const speaking = Boolean(notes.speaking && typeof notes.speaking === 'object');
  const mockOrigin = `&from=mock&sitting=${encodeURIComponent(sittingId)}`;
  const cards: ReviewCard[] = [];

  if (data.listening_attempt_id) {
    cards.push({
      skill: 'listening',
      icon: '🎧',
      title: 'Chữa bài Listening',
      hint: 'Xem lại từng câu + transcript',
      href: `/listening/review?attempt_id=${encodeURIComponent(data.listening_attempt_id)}${mockOrigin}`,
    });
  }
  if (data.reading_attempt_id) {
    cards.push({
      skill: 'reading',
      icon: '📖',
      title: 'Chữa bài Reading',
      hint: 'Xem lại từng câu + bài đọc',
      href: `/reading/review?attempt_id=${encodeURIComponent(data.reading_attempt_id)}${mockOrigin}`,
    });
  }
  (data.writing_tasks || []).forEach((task) => {
    if (task.state === 'delivered' && task.essay_id) {
      cards.push({
        skill: 'writing',
        icon: '✍️',
        title: `Nhận xét Writing ${taskLabel(task)}`,
        hint: 'Chữa bài chi tiết',
        href: `/writing/result?id=${encodeURIComponent(task.essay_id)}`,
      });
    }
  });
  if (speaking) {
    cards.push({
      skill: 'speaking',
      icon: '🎙',
      title: 'Nhận xét Speaking',
      hint: 'Thi trực tiếp — band 4 tiêu chí + cách luyện',
      href: `/tests/mock/speaking-report?sitting=${encodeURIComponent(sittingId)}`,
    });
  }
  return cards;
}

function ReviewLinks({ data, sittingId }: {
  data: MockResultPayload;
  sittingId: string;
}) {
  const cards = reviewCards(data, sittingId);
  if (!cards.length) return null;

  return (
    <section className="trf-section trf-noprint">
      <h2 className="trf-h2">Xem chữa bài chi tiết</h2>
      <div className="trf-review-grid">
        {cards.map((card) => (
          <a
            className="trf-review"
            href={card.href}
            key={`${card.title}:${card.href}`}
            rel="noopener"
            target="_blank"
          >
            <span className="trf-review__icon" aria-hidden="true">{card.icon}</span>
            <span className="trf-review__body">
              <span className="trf-review__title">{card.title}</span>
              <span className="trf-review__hint">{card.hint}</span>
            </span>
            <span className="trf-review__arrow" aria-hidden="true">↗</span>
          </a>
        ))}
      </div>
    </section>
  );
}

/** Listening/Reading parts that ended without a band, and why. */
export function lrGaps(skills: LrSkill[], finalBands: Record<string, BandValue>) {
  return skills.filter((skill) => (
    skill.state !== 'scored' && finalBands[textOf(skill.skill)] == null
  ));
}

export function lrGapText(skill: LrSkill) {
  const key = textOf(skill.skill);
  const label = SKILL_LABELS[key] || key;
  let why: string;
  let detail: string;
  if (skill.state === 'self_check_only') {
    why = 'Tự đối chiếu: đề này không tính band';
    detail = 'Đối chiếu đáp án tham khảo trong bài chữa.';
  } else if (skill.state === 'mixed_no_band') {
    why = `Không quy đổi band · ${skill.self_check_count ?? 0} câu tự đối chiếu`;
    detail = `Bạn đúng ${skill.score ?? 0}/${skill.max ?? '?'} câu chấm điểm.`;
  } else if (skill.state === 'no_band') {
    why = 'Không quy đổi band';
    detail = `Bạn đúng ${skill.score ?? 0}/${skill.max ?? '?'} câu. ${skill.max === 40
      ? 'Kỳ thi này báo điểm thô, không quy đổi ra band.'
      : 'Bảng quy đổi chỉ áp dụng cho đề đủ 40 câu chấm điểm.'}`;
  } else if (skill.state === 'no_attempt') {
    why = 'Không nhận được bài làm';
    detail = `Hệ thống không nhận được bài ${label} của bạn.`;
  } else if (skill.state === 'no_answers') {
    why = 'Không có đáp án';
    detail = `Bài ${label} đã nộp nhưng không có câu trả lời nào, nên không chấm được.`;
  } else if (skill.state === 'general_training_raw') {
    const rawScore = skill.score == null ? 0 : skill.score;
    const maxScore = skill.max ?? '?';
    why = `Điểm thô ${rawScore}/${maxScore}`;
    detail = `Bạn đúng ${rawScore}/${maxScore} câu. Đề Reading General Training hiện hiển thị điểm thô, chưa áp dụng bảng quy đổi band IELTS.`;
  } else {
    why = 'Không có band';
    detail = `Bạn đúng ${skill.score == null ? 0 : skill.score}/${skill.max ?? '?'} câu — dưới mức thấp nhất của bảng quy đổi band IELTS, nên không có band cho phần này.`;
  }
  return { key, label, why, detail };
}

function LrGaps({ skills, finalBands }: {
  skills: LrSkill[];
  finalBands: Record<string, BandValue>;
}) {
  const gaps = lrGaps(skills, finalBands);
  if (!gaps.length) return null;

  return (
    <section className="trf-section">
      <h2 className="trf-h2">Kỹ năng chưa có band</h2>
      {gaps.map((skill, index) => {
        const { key, label, why, detail } = lrGapText(skill);
        return (
          <div className="trf-gap" key={`${key}:${skill.state || 'gap'}:${index}`}>
            <span className="trf-gap__icon" aria-hidden="true">⚠</span>
            <span className="trf-gap__body">
              <span className="trf-gap__title">{label} — {why}</span>
              <span className="trf-gap__detail">{detail}</span>
            </span>
          </div>
        );
      })}
    </section>
  );
}

/** Writing tasks without feedback. */
export function writingGaps(tasks: WritingTask[]) {
  return tasks.filter((task) => task.state !== 'delivered');
}

export function writingGapText(task: WritingTask) {
  const label = taskLabel(task);
  let why: string;
  let detail: string;
  if (task.state === 'too_short') {
    why = 'Bài không đạt yêu cầu';
    detail = `Bài viết chỉ có ${task.word_count == null ? 0 : task.word_count} từ, dưới mức tối thiểu ${textOf(task.min_words)} từ của IELTS ${label} — nên không chấm được.`;
  } else if (task.state === 'missing') {
    why = 'Không có bài nộp';
    detail = `Bạn chưa nộp bài cho ${label}.`;
  } else {
    why = 'Chưa có nhận xét';
    detail = `Bài ${label} chưa được chấm xong nên chưa có phần chữa bài.`;
  }
  return { label, why, detail };
}

function WritingGaps({ tasks }: { tasks: WritingTask[] }) {
  const gaps = writingGaps(tasks);
  if (!gaps.length) return null;

  return (
    <section className="trf-section">
      <h2 className="trf-h2">Phần Writing chưa có nhận xét</h2>
      {gaps.map((task, index) => {
        const { label, why, detail } = writingGapText(task);
        return (
          <div className="trf-gap" key={`${textOf(task.task)}:${task.state || 'gap'}:${index}`}>
            <span className="trf-gap__icon" aria-hidden="true">⚠</span>
            <span className="trf-gap__body">
              <span className="trf-gap__title">{label} — {why}</span>
              <span className="trf-gap__detail">{detail}</span>
            </span>
          </div>
        );
      })}
    </section>
  );
}

/** Every number the sheet draws. Both trees read it, so they cannot disagree. */
export function mockResultSummary({ data, sittingId, sittings = null, v2 = false }: {
  data: MockResultPayload;
  sittingId: string;
  sittings?: unknown;
  v2?: boolean;
}) {
  const finalBands = data.final_bands || {};
  const scored = SKILLS.filter((skill) => finalBands[skill.key] != null);
  const rawOverall = finalBands.overall;
  // G02-T05 (FR-02-004): an Overall is drawn only once enough skills carry a
  // band. A payload without the readiness fields (older backend) needs all four.
  const minSkills = typeof data.overall_min_skills === 'number' ? data.overall_min_skills : SKILLS.length;
  const bandedCount = typeof data.banded_skill_count === 'number' ? data.banded_skill_count : scored.length;
  const overallReady = rawOverall != null && rawOverall !== '' && bandedCount >= minSkills;
  // v2 (plan 5.1): the shared rule decides whether an Overall line exists at all
  // (assigned, four skills, no mini test) and what it says.
  const v2Overall = v2
    ? overallLine({
      is_assigned: data.is_assigned,
      assigned_skills: data.assigned_skills,
      skills: SKILLS.filter((skill) => finalBands[skill.key] != null)
        .map((skill) => ({ skill: skill.key, band: Number(finalBands[skill.key]) })),
      overall: rawOverall == null || rawOverall === '' ? undefined : Number(rawOverall),
      overall_readiness: { banded_skill_count: bandedCount, overall_min_skills: minSkills },
    })
    : undefined;
  // Only the skills this sitting ran can be missing. Without that list (older
  // backend, failed lookup) no skill is named rather than guessing one.
  const sittingSkills = Array.isArray(data.sitting_skills) ? data.sitting_skills : null;
  const sittingLabels = sittingSkills
    ? SKILLS.filter((skill) => sittingSkills.includes(skill.key)).map((skill) => skill.label)
    : [];
  const missingSkills = sittingSkills
    ? SKILLS.filter((skill) => sittingSkills.includes(skill.key) && finalBands[skill.key] == null).map((skill) => skill.label)
    : [];
  const fewerThanNeeded = sittingSkills != null && sittingSkills.length < minSkills;
  // This endpoint answers only after the sitting is released, when every band is
  // locked: a skill without a band here has a final no-band outcome (below the
  // table, never submitted, too short), never "still being graded". So under v2
  // the sheet lists banded skills only and shows no Overall line unless the
  // shared rule yields a band; it never says "Đang chấm" or "còn chờ chấm".
  const displayed = v2
    ? SKILLS.filter((skill) => finalBands[skill.key] != null)
    : (scored.length ? scored : SKILLS);
  const overall = v2Overall?.kind === 'band' ? v2Overall.value : rawOverall;
  const releasedAt = data.released_at
    ? `Công bố lúc ${new Date(data.released_at).toLocaleString('vi-VN')}`
    : '';
  const currentOverallReady = v2 ? v2Overall?.kind === 'band' : overallReady;
  const weakest = weakestSkill(finalBands, data.assigned_skills);
  const comparison = priorMockComparison({
    sittings,
    currentSittingId: sittingId,
    currentReleasedAt: data.released_at,
    currentOverall: overall,
    currentOverallReady,
  });

  return {
    finalBands, scored, displayed, overall, showOverall: currentOverallReady, minSkills,
    sittingLabels, missingSkills, fewerThanNeeded, releasedAt, weakest, comparison,
  };
}

export function ResultContent({ data, sittingId, sittings = null, v2 = false }: {
  data: MockResultPayload;
  sittingId: string;
  sittings?: unknown;
  v2?: boolean;
}) {
  const {
    finalBands, scored, displayed, overall, showOverall, minSkills,
    sittingLabels, missingSkills, fewerThanNeeded, releasedAt, weakest, comparison,
  } = mockResultSummary({ data, sittingId, sittings, v2 });
  const overallDegrees = overall == null || overall === ''
    ? 0
    : Math.min(9, Math.max(0, Number(overall))) / 9 * 360;
  const ringStyle = overall == null ? undefined : {
    background: `conic-gradient(var(--av-primary) ${overallDegrees}deg, var(--av-border-subtle) 0)`,
  };

  return (
    <div className="trf-wrap">
      <a className="trf-back trf-noprint" href="/home"><span aria-hidden="true">←</span> Trang chủ</a>
      {v2 ? <div className="trf-noprint"><SourceV2 /></div> : null}

      <section className="trf-card" id="overall">
        <div className="trf-card__head">
          <div>
            <div className="trf-eyebrow">Phiếu kết quả thi thử · TRF</div>
            <h1 className="trf-h1">Kết quả bài thi thử của bạn</h1>
          </div>
          <div className="trf-head-actions">
            <p className="trf-stamp">{releasedAt}</p>
            <button
              className="av-button av-button-secondary trf-noprint"
              type="button"
              onClick={() => window.print()}
            >
              In / Lưu PDF
            </button>
          </div>
        </div>
        <div className="trf-card__body">
          {v2 && !showOverall ? null : showOverall ? (
            <div className="trf-ring" role="img" aria-label={`Overall ${fmtBand(overall)}`} style={ringStyle}>
              <div><div><b>{fmtBand(overall)}</b><span>Overall</span></div></div>
            </div>
          ) : (
            <div className="trf-overall-none" data-testid="overall-missing">
              <b>Chưa có Overall{missingSkills.length ? ` · còn thiếu ${missingSkills.join(', ')}` : ''}</b>
              <span>
                Overall cần đủ {minSkills === 4 ? 'bốn' : minSkills} kỹ năng trong cùng đề thi thử.
                {fewerThanNeeded ? ` Bài thi này chỉ gồm ${sittingLabels.join(', ')}.` : ''}
              </span>
            </div>
          )}
          <div className="trf-skills">
            {displayed.map((skill) => {
              const value = finalBands[skill.key];
              return (
                <div className={`trf-sk${value == null ? ' trf-sk--empty' : ''}`} key={skill.key}>
                  <span className="trf-sk__name">{skill.label}</span>
                  <span className="trf-sk__bar" aria-hidden="true">
                    <i style={{ width: `${bandPercent(value)}%` }} />
                  </span>
                  <span className="trf-sk__val">{fmtBand(value)}</span>
                </div>
              );
            })}
          </div>
        </div>
        <div className="trf-card__foot">
          <span>{scored.length ? `${scored.length} kỹ năng đã chấm` : ''}</span> · thang IELTS 0–9, giám khảo xác nhận từng kỹ năng
        </div>
      </section>

      {!v2 && (comparison || weakest) ? (
        <div className="trf-next-hints trf-noprint" data-testid="mock-v1-next-hints">
          {comparison ? (
            <p className="trf-next-hints__compare" data-testid="mock-prior-comparison">
              {comparison.text}
            </p>
          ) : null}
          {weakest ? (
            <p className="trf-next-hints__weakest" data-testid="mock-weakest-skill">
              {weakest.allTied
                ? null
                : `${weakest.tiedCount > 1 ? 'Một trong các kỹ năng' : 'Kỹ năng'} thấp nhất: ${weakest.label} (${weakest.bandText}) · `}
              <a className="trf-next-hints__link" href={weakest.href}>
                Luyện {weakest.label} →
              </a>
            </p>
          ) : null}
        </div>
      ) : null}

      <RetestNotice flags={data.retest_flags || {}} />

      {data.examiner_comment_vi ? (
        <section className="trf-section">
          <h2 className="trf-h2">Nhận xét của giám khảo</h2>
          <div className="trf-box">{data.examiner_comment_vi}</div>
        </section>
      ) : null}

      <Notes notes={data.per_skill_notes || {}} />
      <ReviewLinks data={data} sittingId={sittingId} />
      <LrGaps skills={data.lr_skills || []} finalBands={finalBands} />
      <WritingGaps tasks={data.writing_tasks || []} />

      <p className="trf-foot">Kết quả đã được giáo viên/giám khảo xác nhận trước khi công bố.</p>
      {v2 ? (
        <div className="trf-noprint">
          <NextStepsV2
            finalBands={finalBands}
            assignedSkills={data.assigned_skills}
            comparisonText={comparison?.text ?? null}
          />
        </div>
      ) : null}
    </div>
  );
}

export function MockResultLoading() {
  return (
    <div className="trf-wrap">
      <div className="trf-state" style={{ color: 'var(--av-text-secondary)' }}>Đang tải kết quả…</div>
    </div>
  );
}

/** Session, the released result and the learner's own sittings, for both trees. */
export function useMockResult() {
  const { status, user } = useAuth();
  const searchParams = useSearchParams();
  const sittingId = searchParams?.get('sitting')?.trim() || '';
  const requestKey = status === 'signed-in' && user?.id
    ? `${user.id}:${sittingId}`
    : null;
  const [resultState, setResultState] = useState<KeyedState<MockResultPayload> | null>(null);
  const [sittingsState, setSittingsState] = useState<KeyedState<unknown> | null>(null);
  const [errorState, setErrorState] = useState<KeyedState<string> | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [reloadVersion, setReloadVersion] = useState(0);

  const result = resultState?.key === requestKey ? resultState.value : null;
  const sittings = sittingsState?.key === requestKey ? sittingsState.value : null;
  const error = errorState?.key === requestKey ? errorState.value : null;
  const pending = pendingKey === requestKey;

  useEffect(() => {
    if (status === 'signed-out') {
      setResultState(null);
      setSittingsState(null);
      setErrorState(null);
      setPendingKey(null);
      window.location.replace('/login');
    }
  }, [status]);

  useEffect(() => {
    if (!requestKey) return;

    const controller = new AbortController();
    let disposed = false;
    setResultState(null);
    setSittingsState(null);
    setErrorState(null);
    setPendingKey(null);

    if (!sittingId) {
      // G02-T11: a link without its sitting goes back to Full Test.
      leaveForParent('/tests');
      return () => controller.abort();
    }

    (async () => {
      const ready = await whenGlobalReady(
        () => !!window.api?.getWith,
        'window.api (mock result)',
      );
      if (!ready || disposed) {
        if (!disposed) setErrorState({
          key: requestKey,
          value: 'Không tải được thành phần kết nối. Hãy tải lại trang.',
        });
        return;
      }

      try {
        const payload = await window.api.getWith<MockResultPayload>(
          `/api/mock-exams/sittings/${encodeURIComponent(sittingId)}/result`,
          undefined,
          { signal: controller.signal },
        );
        if (!disposed) {
          setResultState({ key: requestKey, value: payload });
          window.api.getWith<unknown>(
            '/api/mock-exams/my-sittings',
            undefined,
            { signal: controller.signal },
          )
            .then((sittingsPayload) => {
              if (!disposed) setSittingsState({ key: requestKey, value: sittingsPayload });
            })
            .catch(() => {});
        }
      } catch (caught: unknown) {
        if (disposed || isAbort(caught)) return;
        if (isPending(caught)) {
          setPendingKey(requestKey);
        } else {
          setErrorState({
            key: requestKey,
            value: `Không tải được kết quả: ${messageOf(caught)}`,
          });
        }
      }
    })();

    return () => {
      disposed = true;
      controller.abort();
    };
  }, [requestKey, sittingId, reloadVersion]);

  return {
    sittingId, result, sittings, error, pending,
    reload: () => setReloadVersion((value) => value + 1),
  };
}

export function MockResultBehavior() {
  const { sittingId, result, sittings, error, pending } = useMockResult();
  const { state: learnerV2State, accountId: learnerV2Account } = useLearnerV2();
  const v2 = learnerV2State === 'on' && Boolean(learnerV2Account);

  if (pending) {
    return (
      <div className="trf-wrap">
        <div className="trf-state">
          <h1>Đang chờ giám khảo duyệt</h1>
          <p>
            Bài của bạn đã được ghi nhận. Giám khảo sẽ chấm và công bố kết quả trong thời gian cam kết — bạn sẽ thấy điểm và phần chữa bài tại đây ngay khi có.
          </p>
          <div className="trf-state__actions">
            <a className="av-button av-button-primary trf-state__btn" href="/tests">Về Thi thử</a>
            <a className="av-button av-button-secondary trf-state__btn" href="/listening">Luyện tập trong lúc chờ</a>
          </div>
        </div>
      </div>
    );
  }
  if (error) {
    return (
      <div className="trf-wrap">
        <div className="trf-state trf-state--error">
          <p>{error}</p>
          <div className="trf-state__actions">
            <a className="av-button av-button-primary trf-state__btn" href="/tests">Về Thi thử</a>
            <a className="av-button av-button-secondary trf-state__btn" href="/home">Về Trang chủ</a>
          </div>
        </div>
      </div>
    );
  }
  if (result) return <ResultContent data={result} sittingId={sittingId} sittings={sittings} v2={v2} />;
  return <MockResultLoading />;
}
