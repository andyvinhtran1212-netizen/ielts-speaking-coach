'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

import { useAdminProfile } from '@/components/admin-access-gate';
import { AdminV2Header, AdminV2Page, AdminV2Section, Button, Notice } from '@/components/admin/v2';
import { formatReadingCount, formatReadingDate, normalizeReadingAttemptsPayload } from '@/lib/admin-reading-attempts-model.mjs';

import styles from './admin-reading-attempts.module.css';

type WindowDays = 7 | 30 | 90;
type Payload = NonNullable<ReturnType<typeof normalizeReadingAttemptsPayload>>;

const SKILL_LABEL: Record<string, string> = {
  skimming: 'Đọc lướt', scanning: 'Định vị thông tin', detail: 'Chi tiết', main_idea: 'Ý chính',
  inference: 'Suy luận', vocabulary_in_context: 'Từ vựng theo ngữ cảnh', reference_cohesion: 'Liên kết tham chiếu',
  writer_view_TFNG: 'Quan điểm T/F/NG',
};

const LOOKUP_FAILURE_LABEL: Record<string, string> = {
  all_time_count: 'tổng lượt toàn thời gian',
  window_count: 'phép đếm độc lập trong cửa sổ',
  test_titles: 'tên đề Reading',
  recent_identities: 'danh tính lượt nộp gần đây',
};

function parseDays(value: string | null): WindowDays {
  return value === '7' || value === '90' ? Number(value) as WindowDays : 30;
}

function Distribution({ rows, partial, submittedWindow }: { rows: Payload['bands']; partial: boolean; submittedWindow: number | null }) {
  const max = Math.max(1, ...rows.map((row) => row.count));
  if (!rows.length) {
    if (partial || submittedWindow == null) {
      return <div className={styles.empty}><strong>Chưa có phân bố band</strong><span>Chưa có band trong phần dữ liệu đã đọc</span></div>;
    }
    if (submittedWindow > 0) {
      return <div className={styles.empty}><strong>Chưa có lượt nào có band</strong><span>{formatReadingCount(submittedWindow, false)} lượt nộp trong cửa sổ này chưa có band</span></div>;
    }
    return <div className={styles.empty}><strong>Chưa có phân bố band</strong><span>Không có lượt nộp hợp lệ trong cửa sổ này.</span></div>;
  }
  return <div className={`${styles.bars} ara-bars`} role="region" aria-label={`Phân bố band${partial ? ', dữ liệu chưa đầy đủ' : ''}`} tabIndex={0}>
    {rows.map((row) => <div className={styles.bar} key={row.band}>
      <span>Band {row.band}</span><div aria-hidden="true"><i style={{ width: `${Math.max(3, Math.round(row.count / max * 100))}%` }} /></div><strong>{formatReadingCount(row.count, partial)}</strong>
    </div>)}
    <div className={`${styles.srTable} ara-sr-table`}><table><caption>Phân bố band</caption><thead><tr><th>Band</th><th>Lượt</th></tr></thead><tbody>{rows.map((row) => <tr key={row.band}><td>{row.band}</td><td>{formatReadingCount(row.count, partial)}</td></tr>)}</tbody></table></div>
  </div>;
}

export function AdminReadingAttempts() {
  const profile = useAdminProfile();
  const router = useRouter();
  const searchParams = useSearchParams();
  const days = parseDays(searchParams?.get('days') || null);
  const [snapshot, setSnapshot] = useState<{ key: string; value: Payload } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const sequence = useRef(0);
  const currentKey = `${profile.id}:${days}`;
  const payload = snapshot?.key === currentKey ? snapshot.value : null;

  const load = useCallback(async (nextDays: WindowDays) => {
    const requestId = ++sequence.current;
    setLoading(true); setError(null);
    try {
      const normalized = normalizeReadingAttemptsPayload(await window.api.get<unknown>(`/admin/dashboard/reading-attempts?days=${nextDays}`));
      if (!normalized || normalized.windowDays !== nextDays) throw new Error('Phản hồi máy chủ không đúng phạm vi');
      if (requestId === sequence.current) setSnapshot({ key: `${profile.id}:${nextDays}`, value: normalized });
    } catch {
      if (requestId === sequence.current) setError('Không thể đọc dữ liệu lượt làm bài từ máy chủ. Vui lòng thử lại.');
    } finally {
      if (requestId === sequence.current) setLoading(false);
    }
  }, [profile.id]);

  useEffect(() => {
    void load(days);
    return () => { sequence.current += 1; };
  }, [days, load]);

  const chooseWindow = (nextDays: WindowDays) => {
    const url = new URL(window.location.href);
    if (nextDays === 30) url.searchParams.delete('days'); else url.searchParams.set('days', String(nextDays));
    const target = `${url.pathname}${url.search}${url.hash}`;
    const targetKey = `${profile.id}:${nextDays}`;
    if (target !== `${window.location.pathname}${window.location.search}${window.location.hash}`) router.replace(target, { scroll: false });
    if (targetKey === currentKey) void load(nextDays); else setLoading(true);
  };

  const coveragePartial = Boolean(payload && (
    payload.totals.truncated
    || payload.malformedCount > 0
    || payload.lookupFailures.includes('window_count')
  ));
  const windowTotalLowerBound = Boolean(payload?.lookupFailures.includes('window_count'));
  const lowerBound = coveragePartial;
  return (
    <AdminV2Page as="main" className={`${styles.shell} ara-shell`}>
      <AdminV2Header
        eyebrow="Tổng quan · Reading"
        title="Lượt làm bài Reading"
        subtitle="Theo dõi lượt nộp, nguồn truy cập, phân bố band và các kỹ năng cần hỗ trợ — trên cùng một mốc dữ liệu UTC."
        actions={
          <Button variant="secondary" size="sm" type="button" disabled={loading} onClick={() => void load(days)}>
            {loading ? 'Đang làm mới…' : 'Làm mới'}
          </Button>
        }
      />

      <section className={styles.toolbar} aria-label="Cửa sổ số liệu">
        <div className={styles.windowGroup} role="group" aria-label="Số ngày">
          {([7, 30, 90] as WindowDays[]).map((value) => (
            <button key={value} type="button" className={styles.windowBtn} aria-pressed={days === value} onClick={() => chooseWindow(value)}>
              {value} ngày
            </button>
          ))}
        </div>
        <p>{payload ? `Mốc dữ liệu ${formatReadingDate(payload.snapshotTo)}` : 'Đang chờ mốc dữ liệu'}</p>
      </section>

      {error && (
        <Notice
          kind="error"
          title={payload ? 'Không thể làm mới — đang giữ snapshot trước đó.' : 'Không tải được lượt làm bài.'}
          className={styles.notice}
          action={<Button variant="secondary" size="sm" type="button" disabled={loading} onClick={() => void load(days)}>Thử lại</Button>}
        >
          {error}
        </Notice>
      )}
      {loading && !payload && <div className={styles.state} role="status">Đang tổng hợp lượt làm bài…</div>}
      {payload?.status === 'unavailable' && (
        <Notice kind="error" title="Dữ liệu lượt làm bài hiện không khả dụng" className={styles.notice}>
          Nguồn lượt nộp không đọc được; dấu — không có nghĩa là 0.
        </Notice>
      )}
      {coveragePartial && (
        <Notice kind="warning" live="status" title="Snapshot chưa đầy đủ." className={`${styles.notice} ara-banner is-warning`}>
          Các thống kê suy ra từ phần dữ liệu đã đọc là cận dưới (≥); tỷ lệ và trung bình được ẩn để tránh kết luận từ mẫu thiếu.
        </Notice>
      )}
      {!!payload?.malformedCount && (
        <Notice kind="warning" live="status" title="Có dữ liệu sai định dạng." className={`${styles.notice} ara-banner is-warning`}>
          {payload.malformedCount} dòng hoặc nhóm kỹ năng không an toàn đã bị loại.
        </Notice>
      )}
      {!!payload?.lookupFailures.length && (
        <Notice kind="warning" live="status" title="Một số nguồn phụ không đọc được." className={`${styles.notice} ara-banner is-warning`}>
          {payload.lookupFailures.map((source: string) => LOOKUP_FAILURE_LABEL[source] || source).join(', ')} — trường bị ảnh hưởng được giữ ở trạng thái chưa biết hoặc cận dưới.
        </Notice>
      )}

      {payload && payload.status !== 'unavailable' && <>
        <section className={styles.summary} aria-label="Tổng quan lượt làm bài">
          <article className={styles.summaryCard}><span>Lượt nộp trong {days} ngày</span><strong>{formatReadingCount(payload.totals.submittedWindow, windowTotalLowerBound)}</strong><small>{formatReadingCount(payload.totals.authAttempts, lowerBound)} đăng nhập · {formatReadingCount(payload.totals.anonAttempts, lowerBound)} ẩn danh</small></article>
          <article className={styles.summaryCard}><span>Người học đăng nhập</span><strong>{formatReadingCount(payload.totals.authDistinctUsers, lowerBound)}</strong><small>{coveragePartial ? 'Cận dưới trong phần đã đọc' : 'Người dùng riêng biệt, chính xác'}</small></article>
          <article className={styles.summaryCard}><span>Nguồn ẩn danh</span><strong>{formatReadingCount(payload.totals.anonDistinctSources, lowerBound, true)}</strong><small>Ước lượng từ IP đã băm; không phải danh tính</small></article>
          <article className={styles.summaryCard}><span>Thời gian làm bài (trung vị)</span><strong>{coveragePartial || payload.timeStats.medianMinutes == null ? '—' : `${payload.timeStats.medianMinutes} phút`}</strong><small>{coveragePartial ? 'Không kết luận từ dữ liệu thiếu' : payload.timeStats.avgMinutes == null ? `${payload.timeStats.count} lượt có giờ` : `Trung bình ${payload.timeStats.avgMinutes} phút · ${payload.timeStats.count} lượt có giờ`}</small></article>
        </section>
        <p className={styles.context}>Khoảng UTC: {formatReadingDate(payload.windowStart)} → {formatReadingDate(payload.snapshotTo)} · Toàn thời gian: {formatReadingCount(payload.totals.submittedAllTime, payload.lookupFailures.includes('all_time_count'))}</p>

        <div className={styles.grid}>
          <AdminV2Section eyebrow="Kết quả" title="Phân bố band" aside={<span className={styles.asideText}>{coveragePartial ? 'Cận dưới' : `${payload.bands.reduce((sum, row) => sum + row.count, 0)} lượt có band`}</span>}>
            <Distribution rows={payload.bands} partial={coveragePartial} submittedWindow={payload.totals.submittedWindow} />
          </AdminV2Section>
          <AdminV2Section eyebrow="Chẩn đoán" title="Kỹ năng cần hỗ trợ" aside={<span className={styles.asideText}>{coveragePartial ? 'Ẩn tỷ lệ do mẫu thiếu' : 'Yếu nhất trước'}</span>}>
            {coveragePartial ? (
              <div className={styles.empty}><strong>Chưa thể xếp hạng kỹ năng</strong><span>Thu hẹp cửa sổ để nhận dữ liệu đầy đủ.</span></div>
            ) : !payload.skills.length ? (
              <div className={styles.empty}><strong>Chưa có dữ liệu kỹ năng</strong><span>Cần ít nhất một lượt được chấm theo kỹ năng.</span></div>
            ) : (
              <ol className={styles.skills}>
                {payload.skills.map((row, index) => (
                  <li key={row.skillTag} className={`${styles.skillRow}${index < 2 ? ` ${styles.skillWeak} is-weak` : ''}`}>
                    <div><strong>{SKILL_LABEL[row.skillTag] || row.skillTag}</strong><span>{row.correct}/{row.total} câu đúng</span></div>
                    <b>{row.accuracy == null ? '—' : `${Math.round(row.accuracy * 100)}%`}</b>
                  </li>
                ))}
              </ol>
            )}
          </AdminV2Section>
        </div>

        <AdminV2Section eyebrow="Nội dung" title="Lượt theo đề" aside={<span className={styles.asideText}>{formatReadingCount(payload.perTest.length, lowerBound)} đề</span>}>
          {!payload.perTest.length ? (
            <div className={styles.empty}><strong>Chưa có lượt nộp trong cửa sổ này</strong><span>Chọn cửa sổ dài hơn để kiểm tra.</span></div>
          ) : (
            <div className={styles.tableWrap} role="region" aria-label="Bảng lượt làm theo đề" tabIndex={0}>
              <table className={`${styles.table} ara-table`}>
                <thead><tr><th>Đề</th><th>Lượt</th><th>Đăng nhập</th><th>Ẩn danh</th><th>Band TB</th></tr></thead>
                <tbody>
                  {payload.perTest.map((row) => (
                    <tr key={row.testId}>
                      <td data-label="Đề"><div className={styles.testCell}><strong>{row.title}</strong><small>{row.testId}</small></div></td>
                      <td data-label="Lượt">{formatReadingCount(row.attempts, lowerBound)}</td>
                      <td data-label="Đăng nhập">{formatReadingCount(row.auth, lowerBound)}</td>
                      <td data-label="Ẩn danh">{formatReadingCount(row.anon, lowerBound)}</td>
                      <td data-label="Band TB">{coveragePartial || row.avgBand == null ? '—' : row.avgBand}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </AdminV2Section>

        <AdminV2Section eyebrow="Hoạt động" title="Lượt nộp gần đây" aside={<span className={styles.asideText}>Tối đa 20 lượt trong mốc dữ liệu này</span>}>
          {!payload.recent.length ? (
            <div className={styles.empty}><strong>Chưa có lượt nộp gần đây</strong><span>Danh sách sẽ xuất hiện khi có bài được nộp.</span></div>
          ) : (
            <div className={styles.tableWrap} role="region" aria-label="Bảng lượt nộp gần đây" tabIndex={0}>
              <table className={`${styles.table} ara-table`}>
                <thead><tr><th>Thời điểm</th><th>Đề</th><th>Người làm</th><th>Band</th><th>Thời gian</th></tr></thead>
                <tbody>
                  {payload.recent.map((row, index) => (
                    <tr key={`${row.submittedAt}:${index}`}>
                      <td data-label="Thời điểm"><time dateTime={row.submittedAt}>{formatReadingDate(row.submittedAt)}</time></td>
                      <td data-label="Đề">{row.testTitle}</td>
                      <td data-label="Người làm"><span className={`${styles.pill}${row.isAnonymous ? ` ${styles.pillAnon}` : ''}`}>{row.isAnonymous ? 'Ẩn danh' : row.who}</span></td>
                      <td data-label="Band">{row.band ?? '—'}</td>
                      <td data-label="Thời gian">{row.timeMinutes == null ? '—' : `${row.timeMinutes} phút`}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </AdminV2Section>
      </>}
    </AdminV2Page>
  );
}
