'use client';

// One incident group (ADMINIA-0074 FR-071…FR-072; plan 5.4; G09-T16).
import { useCallback, useEffect, useState } from 'react';

import { AdminV2Page } from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';
import {
  fetchIncidentGroup,
  postIncidentBulk,
  type IncidentAction,
  type IncidentGroupDetail,
} from '@/lib/admin-incidents-api';
import {
  ACTION_LABEL,
  REVIEW_QUEUE_HREF,
  SOURCE_LABEL,
  STATUS_LABEL,
  actionsFor,
  bulkRefs,
  bulkResultText,
  formatCount,
  formatWhen,
  learnerHref,
} from '@/lib/admin-incidents-model.mjs';

import styles from './admin-incident-detail.module.css';

type Banner = { kind: 'success' | 'error'; text: string } | null;

function messageOf(caught: unknown) {
  return caught instanceof Error ? caught.message : 'lỗi không xác định';
}

export function AdminIncidentDetail({ source, fingerprint }: { source: string; fingerprint: string }) {
  const [group, setGroup] = useState<IncidentGroupDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<Banner>(null);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      setGroup(await fetchIncidentGroup(source, fingerprint));
    } catch (caught) {
      console.warn('[admin-incidents] detail load failed', caught);
      setLoadError((caught as { status?: number })?.status === 404 ? 'Không tìm thấy nhóm sự cố này.' : messageOf(caught));
    }
  }, [source, fingerprint]);

  useEffect(() => { void load(); }, [load]);

  const act = async (action: IncidentAction) => {
    if (!group) return;
    const body = note.trim();
    setBusy(true);
    try {
      const out = await postIncidentBulk(action, bulkRefs([group]), body || undefined);
      setBanner({
        kind: out.conflicts.length ? 'error' : 'success',
        text: bulkResultText(action, out),
      });
      if (!out.conflicts.length) setNote('');
      await load();
    } catch (caught) {
      setBanner({ kind: 'error', text: `Chưa thực hiện được: ${messageOf(caught)}` });
    } finally {
      setBusy(false);
    }
  };

  const back = `/admin/incidents?source=${encodeURIComponent(source)}`;
  if (loadError) {
    return (
      <AdminV2Page className={cx('inc-shell', styles.shell)}>
        <p className={styles.back}><a href={back}>← Hộp thư sự cố</a></p>
        <div className={cx('inc-warning', styles.warning)} role="alert">
          Chưa tải được nhóm sự cố: {loadError}{' '}
          <button type="button" onClick={() => void load()}>Tải lại</button>
        </div>
      </AdminV2Page>
    );
  }
  if (!group) return <AdminV2Page className={cx('inc-shell', styles.shell)}><p className={cx('inc-empty', styles.empty)}>Đang tải…</p></AdminV2Page>;

  return (
    <AdminV2Page className={cx('inc-shell', styles.shell)}>
      <p className={styles.back}><a href={back}>← Hộp thư sự cố</a></p>
      <header className={cx('inc-header', styles.header)}>
        <h1 className={styles.title}>{group.title}</h1>
        <p className={cx('subtitle', styles.subtitle)}>
          <span>{SOURCE_LABEL[group.source]}{group.area ? ` · ${group.area}` : ''}</span>
          <span className={cx(`inc-chip is-${group.status}`, styles.chip)}>{STATUS_LABEL[group.status]}</span>
          {group.overdue ? <span className={cx('inc-chip is-overdue', styles.chip)}>Quá hạn</span> : null}
        </p>
      </header>

      <p className={cx('inc-description', styles.description)}>{group.description}</p>
      {group.source === 'feedback' ? (
        <p className={cx('inc-note', styles.note)}>Trả lời học viên ở <a href={REVIEW_QUEUE_HREF}>trang Phản hồi</a>; ở đây chỉ đổi trạng thái nhóm.</p>
      ) : null}
      <dl className={cx('inc-facts', styles.facts)}>
        <div><dt>Số lần</dt><dd>{formatCount(group.count)}</dd></div>
        <div><dt>Học viên bị ảnh hưởng</dt><dd>{formatCount(group.learners)}</dd></div>
        <div><dt>Lần đầu</dt><dd>{formatWhen(group.first_at)}</dd></div>
        <div><dt>Lần cuối</dt><dd>{formatWhen(group.last_at)}</dd></div>
        {group.claimed_by_name ? <div><dt>Người nhận</dt><dd>{group.claimed_by_name}</dd></div> : null}
      </dl>

      {banner ? <div className={cx(`inc-banner is-${banner.kind}`, styles.banner)} role="status">{banner.text}</div> : null}

      <section className={cx('inc-actions', styles.actions)} aria-label="Xử lý nhóm">
        <label htmlFor="inc-note">Ghi chú kèm thao tác (không bắt buộc)</label>
        <textarea id="inc-note" maxLength={2000} rows={3} value={note} onChange={(e) => setNote(e.target.value)} />
        <div className={cx('inc-buttons', styles.buttons)}>
          {actionsFor(group.status).map((action) => (
            <button key={action} type="button" disabled={busy} onClick={() => void act(action)}>{ACTION_LABEL[action]}</button>
          ))}
        </div>
      </section>

      <section className={styles.section} aria-labelledby="inc-learners">
        <h2 id="inc-learners" className={styles.sectionTitle}>Học viên bị ảnh hưởng</h2>
        {group.learner_list.length ? (
          <ul className={cx('inc-learners', styles.learners)}>
            {group.learner_list.map((p) => <li key={p.ref}><a href={learnerHref(p.ref)}>{p.name}</a></li>)}
          </ul>
        ) : <p className={cx('inc-empty', styles.empty)}>Không có học viên nào gắn với nhóm này.</p>}
        {group.learners > group.learner_list.length ? (
          <p className={cx('inc-note', styles.note)}>Hiện {formatCount(group.learner_list.length)} / {formatCount(group.learners)} học viên.</p>
        ) : null}
      </section>

      <section className={styles.section} aria-labelledby="inc-notes">
        <h2 id="inc-notes" className={styles.sectionTitle}>Ghi chú</h2>
        {group.notes.length ? (
          <ol className={cx('inc-notes', styles.notes)}>
            {group.notes.map((n, i) => (
              <li key={i} className={n.auto ? 'is-auto' : undefined}>
                <span className={cx('inc-area', styles.area)}>{formatWhen(n.created_at ?? null)} · {n.auto ? 'Hệ thống' : (n.actor_name || 'Quản trị viên')}</span>
                <p>{n.body}</p>
              </li>
            ))}
          </ol>
        ) : <p className={cx('inc-empty', styles.empty)}>Chưa có ghi chú.</p>}
      </section>

      <details className={cx('inc-technical', styles.technical)}>
        <summary>Chi tiết kỹ thuật</summary>
        <pre>{JSON.stringify(group.technical, null, 2)}</pre>
      </details>
    </AdminV2Page>
  );
}
