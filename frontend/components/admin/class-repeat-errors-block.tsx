'use client';

import { useState } from 'react';
import Link from 'next/link';

import type {
  RepeatErrorStudent,
  RepeatErrorsPayload,
} from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-detail-types';
import { adminLearnerProfileHref } from '@/lib/admin-profile-link-model.mjs';

export const REPEAT_ERRORS_TIMEOUT_MS = 8000;

export async function fetchTimedApiGet(
  path: string,
  signal: AbortSignal,
  timeoutMs = REPEAT_ERRORS_TIMEOUT_MS,
): Promise<unknown> {
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (signal.aborted) controller.abort();
  else signal.addEventListener('abort', onExternalAbort, { once: true });
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const api = window.api as {
      getWith?: <T>(p: string, q?: unknown, o?: { signal?: AbortSignal }) => Promise<T>;
      get?: <T>(p: string) => Promise<T>;
    } | undefined;
    if (typeof api?.getWith === 'function') {
      return await api.getWith<unknown>(path, undefined, { signal: controller.signal });
    }
    if (typeof api?.get !== 'function') return null;
    return await new Promise<unknown>((resolve, reject) => {
      if (controller.signal.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
      controller.signal.addEventListener('abort', onAbort, { once: true });
      api.get!(path).then(
        (value) => {
          controller.signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (error) => {
          controller.signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  } finally {
    window.clearTimeout(timer);
    signal.removeEventListener('abort', onExternalAbort);
  }
}

export type ProfileAction =
  | { kind: 'link' }
  | {
    kind: 'button';
    canOpenStudent?: (student: RepeatErrorStudent) => boolean;
    onOpenStudent: (studentId: string) => void;
  };

export function ClassRepeatErrorsBlock({
  payload,
  classLabel,
  className = 'acx-repeat-errors',
  idPrefix = 'acx-repeat',
  headingLevel = 'h2',
  profileAction = { kind: 'link' },
  frameV2 = true,
}: {
  payload: RepeatErrorsPayload;
  classLabel?: string;
  className?: string;
  idPrefix?: string;
  headingLevel?: 'h2' | 'h3';
  profileAction?: ProfileAction;
  /** ADMIN_FRAME_V2, read on the server and passed down. Off: the profile page 404s, use the old roster search. */
  frameV2?: boolean;
}) {
  const [expandedSlugs, setExpandedSlugs] = useState<Record<string, boolean>>({});
  if (!payload.items.length) return null;

  const HeadingTag = headingLevel;
  const headingId = `${idPrefix}-title`;

  return (
    <section className={className} aria-labelledby={headingId}>
      <div className="acx-repeat-errors__head">
        <HeadingTag id={headingId}>
          {classLabel ? `${classLabel} · Lỗi cả lớp đang lặp lại` : 'Lỗi cả lớp đang lặp lại'}
        </HeadingTag>
        <span>Từ gợi ý ngữ pháp sau bài nói, {payload.window_days} ngày gần đây</span>
      </div>
      {payload.practice_events_unavailable ? (
        <p role="status">Chưa đọc được kết quả luyện tập, nên danh sách có thể còn học viên đã sửa lỗi này. Tải lại trang để thử lại.</p>
      ) : null}
      <div className="acx-repeat-errors__list">
        {payload.items.map((item) => {
          const expanded = Boolean(expandedSlugs[item.slug]);
          const panelId = `${idPrefix}-panel-${item.slug}`;
          return (
            <div className="acx-repeat-error-item" key={item.slug}>
              <button
                type="button"
                className="acx-repeat-error-row"
                aria-expanded={expanded}
                aria-controls={panelId}
                onClick={() => setExpandedSlugs((prev) => ({ ...prev, [item.slug]: !prev[item.slug] }))}
              >
                <svg className="acx-repeat-error-chevron" aria-hidden="true" viewBox="0 0 24 24">
                  <path d="M9 6l6 6-6 6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                <span className="acx-repeat-error-title">{item.title}</span>
                <span className="acx-repeat-error-count">{item.student_count.toLocaleString('vi-VN')} học viên đang có lỗi này</span>
              </button>
              {expanded && (
                <div id={panelId} className="acx-repeat-error-panel">
                  <ul className="acx-repeat-error-students">
                    {item.students.map((student) => (
                      <li key={student.ref}>
                        <span className="acx-repeat-student-name">{student.name}</span>
                        <span className="acx-repeat-student-ratio">Gặp ở {student.count} trên {student.of} bài gần đây</span>
                        {profileAction.kind === 'link' ? (
                          (() => {
                            const href = adminLearnerProfileHref({ ref: student.ref, name: student.name }, { frameV2 });
                            return href ? <Link href={href}>Mở hồ sơ</Link> : null;
                          })()
                        ) : profileAction.canOpenStudent?.(student) ? (
                          <button
                            type="button"
                            className="acx-repeat-profile-btn"
                            onClick={() => profileAction.onOpenStudent(student.student_id)}
                          >
                            Mở hồ sơ
                          </button>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                  {item.grammar_href && (
                    <p className="acx-repeat-error-wiki">
                      <a href={item.grammar_href}>Mở bài &ldquo;{item.title}&rdquo; ở Grammar Wiki</a>
                    </p>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
