'use client';

import { useEffect, useState } from 'react';
import { useParams, useSearchParams } from 'next/navigation';
import { useAuth } from '@/lib/auth/auth-provider';
import { resolveReviewRouteDestinations } from '@/lib/grammar-checkup-review-links.mjs';
import { pageErrorMessage } from '@/lib/learner-error-message.mjs';
import { grammarLessonLabel } from '@/lib/learning-labels.mjs';
import type { ApiGetJson } from '@/lib/openapi-contract';

type Report = ApiGetJson<'/api/grammar/diagnostics/sessions/{session_id}/report'>;
type Priority = Report['priorities'][number];

const TRY_LATER = 'Bạn thử lại sau ít phút.';

/** The one priority of a saved report that this route reviews, for both trees. */
export function useReviewPriority() {
  const routeId = String(useParams()?.routeId || '');
  const session = useSearchParams()?.get('session') || '';
  const [priority, setPriority] = useState<Priority | null>(null);
  const [error, setError] = useState('');
  const [reloadVersion, setReloadVersion] = useState(0);
  const { status } = useAuth();
  // U-03: fail closed for signed-out visitors (ADR-011) — replace() like
  // /profile so Back cannot restore the private shell.
  useEffect(() => {
    if (status === 'signed-out') window.location.replace('/login');
  }, [status]);
  useEffect(() => {
    if (!session) { setError('Thiếu phiên báo cáo để mở tuyến ôn.'); return; }
    // Read only once signed in: that also means api.js has created window.api.
    // Calling it earlier threw synchronously, and the error boundary unmounted
    // this component (and its signed-out guard) before auth resolved.
    if (status !== 'signed-in') return;
    let active = true;
    void window.api.get<Report>(`/api/grammar/diagnostics/sessions/${encodeURIComponent(session)}/report`).then((report) => {
      if (!active) return;
      const found = report.priorities.find((row) => row.route_id === routeId);
      if (!found) setError('Tuyến ôn này không thuộc báo cáo hiện tại.'); else setPriority(found);
    }).catch((caught) => { if (active) setError(pageErrorMessage(caught, TRY_LATER) ?? TRY_LATER); });
    return () => { active = false; };
  }, [routeId, session, status, reloadVersion]);
  return {
    session, priority, error, signedIn: status === 'signed-in',
    reload: () => { setError(''); setReloadVersion((value) => value + 1); },
  };
}

export function ReviewRoute() {
  const { session, priority, error, signedIn } = useReviewPriority();
  // Neutral loading until signed in: no error box may flash before the
  // signed-out redirect (U-03 / G-01).
  if (!signedIn) return <main className="gd-shell"><div className="gd-empty">Đang mở tuyến ôn…</div></main>;
  if (error) return <main className="gd-shell"><div className="gd-empty gd-error" role="alert">{error}</div></main>;
  if (!priority) return <main className="gd-shell"><div className="gd-empty">Đang mở tuyến ôn…</div></main>;
  const { lessons, primaryWiki, quiz } = resolveReviewRouteDestinations(priority);
  return <main className="gd-shell"><a className="gd-back" href={`/course/grammar-checkup?session=${encodeURIComponent(session)}&view=report`}>← Quay lại báo cáo</a><header className="gd-report-hero"><p className="gd-eyebrow">Tuyến ôn ngữ pháp</p><h1>{priority.title}</h1><p>{priority.observed_pattern}</p></header><section className="gd-report-grid"><div><p className="gd-kicker">Vì sao cần ôn</p><h2>Rủi ro quan sát được</h2><p>{priority.risk}</p>{priority.contrast_example && <code>{priority.contrast_example}</code>}</div><div><p className="gd-kicker">Bước tiếp theo</p><h2>Cách thực hiện</h2><p>{priority.next_action}</p></div></section><section className="gd-setup"><p className="gd-kicker">Nội dung đề xuất</p><h2>Ôn theo tuyến, không học lại cả khoá</h2><div className="gd-tags">{lessons.map((lesson) => lesson.article ? <a key={lesson.raw} href={lesson.article.href}><span>{grammarLessonLabel(lesson.raw)}</span> · {lesson.article.title}</a> : <span key={lesson.raw}>{grammarLessonLabel(lesson.raw)}</span>)}</div><div className="gd-note"><strong>Điều kiện rời tuyến:</strong> {priority.exit_condition}</div><div className="gd-report-actions"><a className="av-button av-button-secondary" href={quiz.href}>{quiz.label}</a><a className="av-button av-button-primary" href={primaryWiki.href}>{primaryWiki.label}</a></div></section></main>;
}
