'use client';

export const CAMBRIDGE_COHORT_DENIED_MESSAGE = 'Đề Cambridge chỉ dành cho học viên đang thuộc lớp.';

export function isCambridgeCohortDeniedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { status?: unknown; detail?: unknown; message?: unknown };
  if (candidate.status !== 403) return false;
  const detailText = typeof candidate.detail === 'string'
    ? candidate.detail
    : candidate.detail && typeof candidate.detail === 'object' && typeof (candidate.detail as { message?: unknown }).message === 'string'
      ? String((candidate.detail as { message?: unknown }).message)
      : '';
  const messageText = typeof candidate.message === 'string' ? candidate.message : '';
  const combined = `${detailText}\n${messageText}`.toLowerCase();
  return combined.includes('đề cambridge chỉ dành cho học viên đang thuộc lớp');
}

const HISTORY_HREF: Record<'reading' | 'listening', string> = {
  reading: '/reading/test#recent-attempts',
  listening: '/listening/analytics#recent-list',
};

export function CambridgeCohortNotice({
  skill,
  backHref,
  backLabel = '← Về danh sách đề',
}: {
  skill: 'reading' | 'listening';
  backHref?: string;
  backLabel?: string;
}) {
  const practiceHref = skill === 'reading' ? '/reading' : '/listening';
  const historyHref = HISTORY_HREF[skill];
  return (
    <section
      className="av-card cambridge-cohort-notice"
      role="alert"
      aria-labelledby="cambridge-cohort-notice-title"
      style={{
        maxWidth: '34rem',
        margin: '2rem auto',
        padding: '1.75rem',
        display: 'grid',
        gap: '1rem',
        background: 'var(--av-surface, #ffffff)',
        color: 'var(--av-text, #111827)',
        border: '1px solid var(--av-border, rgba(15, 23, 42, 0.12))',
        borderRadius: '14px',
      }}
    >
      <div style={{ display: 'grid', gap: '0.5rem' }}>
        <h1 id="cambridge-cohort-notice-title" style={{ margin: 0, fontSize: '1.25rem', lineHeight: 1.35 }}>
          Đề này chưa mở cho bạn
        </h1>
        <p style={{ margin: 0, color: 'var(--av-muted, #4b5563)', lineHeight: 1.55 }}>
          Đề Cambridge chỉ dành cho học viên đang thuộc lớp. Bạn vẫn xem lại được các bài đã làm.
        </p>
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem', alignItems: 'center' }}>
        <a className="av-button av-button-primary" href={practiceHref}>
          Làm đề tự soạn của Aver
        </a>
        <a className="av-button av-button-secondary" href={historyHref}>
          Xem bài đã làm
        </a>
      </div>
      {backHref ? (
        <div>
          <a href={backHref} style={{ color: 'var(--av-muted, #4b5563)', textDecoration: 'underline', fontSize: '0.925rem' }}>
            {backLabel}
          </a>
        </div>
      ) : null}
    </section>
  );
}
