'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';

import '@/styles/av2/tokens.css';
import '@/styles/av2/base.css';
import { Button } from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';
import { QuickSearchButton } from '@/components/staff-quick-search';
import { ThemeToggleButton } from '@/components/theme-toggle-button';
import { getAuthorizationIdentity } from '@/lib/auth-api';
import { useAuth } from '@/lib/auth/auth-provider';
import {
  INSTRUCTOR_CRITERION_LABELS,
  MIX_CRITERIA,
  assembleInstructorPreview,
  defaultInstructorPicks,
  instructorCompareBackHref,
  instructorComposePayload,
  instructorVersionLabel,
  normalizeInstructorVersions,
} from '@/lib/instructor-compare-model.mjs';
import {
  instructorApiPath,
  normalizeInstructorProfile,
} from '@/lib/instructor-dashboard-model.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';
import {
  InstructorInactiveState,
  useInstructorInactiveGuard,
} from '@/app/(authed-v2-instructor)/instructor/instructor-inactive';
import { leaveForParent } from '@/lib/redirect-notice-model.mjs';
import styles from './instructor-compare.module.css';

type Phase = 'loading' | 'ready' | 'insufficient' | 'denied' | 'error';
type Banner = { tone: 'success' | 'danger' | 'warning'; message: string } | null;
type Picks = Record<string, number>;

const SECTION_LABELS: Record<string, string> = {
  overview: 'Tổng quan',
  criteria: 'Theo tiêu chí',
  mistakes: 'Lỗi',
  'key-takeaways': 'Điểm chính',
  coherence: 'Mạch lạc',
  lexical: 'Từ vựng',
  'idea-development': 'Phát triển ý',
  improved: 'Bài mẫu',
};

function messageOf(caught: unknown) {
  return caught instanceof Error ? caught.message : String(caught || 'Lỗi không xác định.');
}

function isStaleComposeConflict(caught: unknown): boolean {
  if (!caught || typeof caught !== 'object') return false;
  const err = caught as { status?: unknown; detail?: unknown };
  const code =
    err.detail && typeof err.detail === 'object'
      ? (err.detail as { error_code?: unknown }).error_code
      : undefined;
  return err.status === 409 && code === 'stale_version';
}

function readCompareQuery(params: URLSearchParams) {
  const essayIds = params.getAll('essay_id');
  const targets = params.getAll('as_instructor');
  if (essayIds.length !== 1 || !essayIds[0]?.trim()) {
    throw new Error(essayIds.length > 1 ? 'URL có nhiều essay_id.' : 'Thiếu essay_id.');
  }
  if (targets.length > 1) throw new Error('URL có nhiều as_instructor. Hãy mở lại workspace từ trang Admin.');
  return { essayId: essayIds[0].trim(), requestedInstructor: targets[0]?.trim() || null };
}

function ChevronLeft() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="m15 18-6-6 6-6" />
    </svg>
  );
}

function Preview({ feedback }: { feedback: any }) {
  const sections = useMemo(() => {
    const renderers = window.WritingRenderers;
    if (!renderers) return [];
    return Object.keys(renderers.SECTION_KEYS).flatMap((sectionKey) => {
      const value = feedback[renderers.SECTION_KEYS[sectionKey]];
      if (value == null
          || (Array.isArray(value) && value.length === 0)
          || (typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0)) return [];
      const renderer = renderers.SECTION_RENDERERS[sectionKey];
      if (!renderer) return [];
      try {
        return [{
          key: sectionKey,
          title: SECTION_LABELS[sectionKey] || sectionKey,
          html: renderer(value, { isStaffViewer: true }),
        }];
      } catch (caught) {
        console.error('[instructor-compare] preview renderer failed', sectionKey, caught);
        return [];
      }
    });
  }, [feedback]);

  if (!sections.length) return <p className={styles.muted}>Không có nội dung để xem trước.</p>;
  return (
    <div className={cx('ic-preview-stack', styles.previewStack)}>
      {sections.map((section) => (
        <section className={styles.previewSection} key={section.key}>
          <h3>{section.title}</h3>
          <div dangerouslySetInnerHTML={{ __html: section.html }} />
        </section>
      ))}
    </div>
  );
}

export function InstructorCompare() {
  const { status, user } = useAuth();
  const searchParams = useSearchParams();
  const queryKey = searchParams?.toString() || '';
  const [phase, setPhase] = useState<Phase>('loading');
  const [snapshot, setSnapshot] = useState<any>(null);
  const [essayId, setEssayId] = useState('');
  const [asInstructor, setAsInstructor] = useState<string | null>(null);
  const [baseVersion, setBaseVersion] = useState<number | null>(null);
  const [picks, setPicks] = useState<Picks>({});
  const [banner, setBanner] = useState<Banner>(null);
  const [loadError, setLoadError] = useState('');
  const [pending, setPending] = useState(false);
  const [needsReconcile, setNeedsReconcile] = useState(false);
  const sequence = useRef(0);
  const accountKey = status === 'signed-in' && user?.id ? user.id : '';
  const accountRef = useRef(accountKey);
  accountRef.current = accountKey;
  // FR-014: an inactive 403 after load replaces the page; the picks stay in state.
  const { inactive, inactiveRef, deny, reset: resetInactive } = useInstructorInactiveGuard();

  const applySnapshot = (next: any) => {
    if (inactiveRef.current) return;
    const defaults = defaultInstructorPicks(next);
    setSnapshot(next);
    setBaseVersion(next.versions[0]?.version ?? null);
    setPicks(defaults ? { ...defaults } : {});
    setNeedsReconcile(false);
    setPhase(next.versions.length < 2 ? 'insufficient' : 'ready');
  };

  const readCanonical = async (id: string, target: string | null) => {
    const path = instructorApiPath(`/instructor/essays/${encodeURIComponent(id)}/versions`, target);
    const ownerId = accountRef.current;
    const raw = await window.api.get<unknown>(path).catch((caught: unknown) => {
      if (ownerId === accountRef.current) deny(caught);
      throw caught;
    });
    const normalized = normalizeInstructorVersions(raw);
    if (!normalized) throw new Error('Backend trả dữ liệu phiên bản không đúng định dạng.');
    return normalized;
  };

  useEffect(() => {
    if (status === 'signed-out') {
      window.location.replace('/login');
      return;
    }
    if (status !== 'signed-in' || !user?.id) return;
    const requestId = ++sequence.current;
    resetInactive();
    setPhase('loading');
    setSnapshot(null);
    setEssayId('');
    setAsInstructor(null);
    setBaseVersion(null);
    setPicks({});
    setBanner(null);
    setLoadError('');
    setPending(false);
    setNeedsReconcile(false);

    (async () => {
      try {
        const ready = await whenGlobalReady(
          () => typeof window.api?.get === 'function' && Boolean(window.WritingRenderers),
          'window.api + WritingRenderers (instructor compare)',
        );
        if (!ready) throw new Error('Không tải được công cụ kết nối. Hãy tải lại trang.');
        const profile = normalizeInstructorProfile(await getAuthorizationIdentity());
        if (!profile) throw new Error('Không xác nhận được vai trò tài khoản.');
        if (requestId !== sequence.current || user.id !== accountRef.current) return;
        if (!['instructor', 'admin'].includes(profile.role)) {
          setPhase('denied');
          return;
        }
        // G02-T11: a compare link without any essay goes back to the instructor
        // home; a link with several ids keeps its own explanation.
        if (!new URLSearchParams(queryKey).getAll('essay_id').some((id) => id.trim())) {
          leaveForParent('/instructor');
          return;
        }
        const query = readCompareQuery(new URLSearchParams(queryKey));
        const effective = profile.role === 'admin' ? query.requestedInstructor : null;
        const next = await readCanonical(query.essayId, effective);
        if (requestId !== sequence.current || user.id !== accountRef.current) return;
        setEssayId(query.essayId);
        setAsInstructor(effective);
        applySnapshot(next);
      } catch (caught) {
        if (requestId === sequence.current && user.id === accountRef.current) {
          setLoadError(messageOf(caught));
          setPhase('error');
        }
      }
    })();
    return () => { sequence.current += 1; };
  }, [status, user?.id, queryKey]);

  const preview = useMemo(() => {
    if (!snapshot || baseVersion == null) return null;
    try { return assembleInstructorPreview(snapshot, baseVersion, picks) as any; }
    catch { return null; }
  }, [snapshot, baseVersion, picks]);

  const overall = useMemo(() => {
    if (!preview) return null;
    const value = Number(preview.overallBandScore);
    return Number.isFinite(value) ? value : null;
  }, [preview]);

  const commit = async () => {
    if (pending || needsReconcile || !snapshot?.budget?.canCompose || !essayId || baseVersion == null) return;
    const ownerId = accountRef.current;
    const mutationScope = sequence.current;
    setPending(true);
    setBanner(null);
    const path = instructorApiPath(`/instructor/essays/${encodeURIComponent(essayId)}/compose`, asInstructor);
    const expectedCurrentVersion = snapshot.versions?.[0]?.version;
    try {
      await window.api.post(path, instructorComposePayload(baseVersion, picks, expectedCurrentVersion));
      if (ownerId !== accountRef.current || mutationScope !== sequence.current) return;
      try {
        const canonical = await readCanonical(essayId, asInstructor);
        if (ownerId !== accountRef.current || mutationScope !== sequence.current) return;
        applySnapshot(canonical);
        setBanner({ tone: 'success', message: 'Đã tạo bản ghép và xác nhận phiên bản hiện hành từ dữ liệu canonical.' });
      } catch {
        setNeedsReconcile(true);
        setBanner({
          tone: 'warning',
          message: 'Yêu cầu tạo bản ghép đã được gửi nhưng chưa xác nhận được trạng thái canonical. Hãy tải lại trước khi thao tác tiếp; hệ thống không tự gửi lại mutation.',
        });
      }
    } catch (caught) {
      if (ownerId !== accountRef.current || mutationScope !== sequence.current || deny(caught)) return;
      if (isStaleComposeConflict(caught)) {
        setNeedsReconcile(true);
        setBanner({
          tone: 'warning',
          message: 'Bài đã có bản mới hơn, hãy tải lại. Hệ thống không tự gửi lại mutation.',
        });
        return;
      }
      try {
        const canonical = await readCanonical(essayId, asInstructor);
        if (ownerId !== accountRef.current || mutationScope !== sequence.current) return;
        applySnapshot(canonical);
        setBanner({
          tone: 'danger',
          message: `${messageOf(caught)} Dữ liệu canonical đã được tải lại; hệ thống không tự gửi lại mutation.`,
        });
      } catch {
        setNeedsReconcile(true);
        setBanner({
          tone: 'danger',
          message: `${messageOf(caught)} Chưa xác nhận được trạng thái canonical; hệ thống không tự gửi lại mutation. Hãy tải lại trước khi tiếp tục.`,
        });
      }
    } finally {
      if (ownerId === accountRef.current && mutationScope === sequence.current) setPending(false);
    }
  };

  const reconcile = async () => {
    if (pending || !essayId) return;
    const ownerId = accountRef.current;
    const readScope = sequence.current;
    setPending(true);
    try {
      const canonical = await readCanonical(essayId, asInstructor);
      if (ownerId !== accountRef.current || readScope !== sequence.current) return;
      applySnapshot(canonical);
      setBanner({ tone: 'success', message: 'Đã đọc lại và xác nhận trạng thái mới nhất.' });
    } catch (caught) {
      if (ownerId !== accountRef.current || readScope !== sequence.current) return;
      setBanner({ tone: 'warning', message: `${messageOf(caught)} Vẫn chưa xác nhận được trạng thái canonical; không mutation nào được gửi.` });
    } finally {
      if (ownerId === accountRef.current && readScope === sequence.current) setPending(false);
    }
  };

  const backHref = essayId ? instructorCompareBackHref(essayId, asInstructor) : '/instructor';

  if (inactive) {
    return (
      <div className={cx('av2-root', styles.shell)}>
        <main className={styles.main}>
          <InstructorInactiveState className={cx(styles.state, styles.stateError)} />
        </main>
      </div>
    );
  }

  return (
    <div className={cx('av2-root', styles.shell)}>
      <header className={styles.topbar}>
        <a href={backHref} className={styles.back}><ChevronLeft />Quay lại bài chấm</a>
        <div className={styles.topTitle}>So sánh và ghép phiên bản</div>
        <div className={styles.topActions}>
          <div className={styles.overall} aria-label="Điểm tổng hợp xem trước">{overall == null ? 'Band —' : `Band ${overall}`}</div>
          <QuickSearchButton />
          <ThemeToggleButton />
        </div>
      </header>

      <main className={styles.main}>
        {asInstructor ? (
          <div className={cx(styles.banner, styles.bannerWarning)} role="status">
            Đang xem như giảng viên <strong>{asInstructor}</strong>. Mọi hành động được hệ thống ghi nhận kiểm tra.
          </div>
        ) : null}
        {banner ? <div className={cx(styles.banner, banner.tone === 'success' ? styles.bannerSuccess : banner.tone === 'danger' ? styles.bannerDanger : styles.bannerWarning)} role={banner.tone === 'success' ? 'status' : 'alert'}>{banner.message}</div> : null}

        {phase === 'loading' ? <div className={styles.state} role="status"><span className={styles.spinner} />Đang tải các phiên bản…</div> : null}
        {phase === 'denied' ? <div className={cx(styles.state, styles.stateError)} role="alert"><h1>Không có quyền truy cập</h1><p>Bạn không có quyền truy cập trang giảng viên.</p></div> : null}
        {phase === 'error' ? <div className={cx(styles.state, styles.stateError)} role="alert"><h1>Không tải được phiên bản</h1><p>{loadError}</p><a href="/instructor">Về workspace giảng viên</a></div> : null}
        {phase === 'insufficient' ? <div className={cx(styles.state, styles.stateError)} role="alert"><h1>Chưa đủ phiên bản để so sánh</h1><p>Bài này chỉ có một phiên bản. Hãy quay lại màn hình chấm bài.</p><a href={backHref}>Quay lại bài chấm</a></div> : null}

        {phase === 'ready' && snapshot ? (
          <>
            <section className={cx(styles.card, styles.intro)} aria-labelledby="ic-title">
              <div>
                <p className={styles.eyebrow}>Writing review workspace</p>
                <h1 id="ic-title">Chọn phiên bản tốt nhất cho từng tiêu chí</h1>
                <p className={styles.introCopy}>Mỗi lựa chọn lấy nguyên điểm và nhận xét từ cùng một phiên bản. Điểm Overall được tính lại từ bốn tiêu chí.</p>
              </div>
              <div className={styles.budget} aria-label="Ngân sách phiên bản">
                <strong>{snapshot.budget.liveCount}/{snapshot.budget.max}</strong>
                <span>phiên bản đang dùng</span>
              </div>
            </section>

            {!snapshot.budget.canCompose ? (
              <div className={cx(styles.banner, styles.bannerDanger)} role="alert">Đã đạt tối đa {snapshot.budget.max} phiên bản và bản hiện hành không phải bản ghép. Không thể tạo thêm phiên bản.</div>
            ) : null}

            <section className={styles.card} aria-labelledby="ic-picker-title">
              <div className={styles.sectionHeading}>
                <div><p className={styles.step}>Bước 1</p><h2 id="ic-picker-title">So sánh theo tiêu chí</h2></div>
                <p>Chọn một ô trên mỗi hàng.</p>
              </div>
              <div className={styles.tableWrap}>
                <table className={styles.table}>
                  <thead><tr><th scope="col">Tiêu chí</th>{snapshot.versions.map((version: any) => <th scope="col" key={version.version}>{instructorVersionLabel(version)}</th>)}</tr></thead>
                  <tbody>
                    {MIX_CRITERIA.map((criterion: string) => (
                      <tr key={criterion}>
                        <th scope="row">{(INSTRUCTOR_CRITERION_LABELS as Record<string, string>)[criterion]}</th>
                        {snapshot.versions.map((version: any) => {
                          const detail = version.feedbackJson.criteriaFeedback[criterion];
                          const isSelected = picks[criterion] === version.version;
                          return (
                            <td key={version.version}>
                              <label className={cx(styles.choice, isSelected && styles.choiceSelected)}>
                                <input
                                  type="radio"
                                  name={`pick-${criterion}`}
                                  value={version.version}
                                  checked={isSelected}
                                  onChange={() => setPicks((current) => ({ ...current, [criterion]: version.version }))}
                                />
                                <span className={styles.choiceBand}>Band {detail.bandScore}</span>
                                <span className={styles.choiceFeedback}>{detail.feedback || detail.explanation || 'Không có nhận xét.'}</span>
                              </label>
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className={styles.baseRow}>
                <label htmlFor="ic-base">Nội dung còn lại lấy từ phiên bản</label>
                <select id="ic-base" value={baseVersion ?? ''} onChange={(event) => setBaseVersion(Number(event.target.value))}>
                  {snapshot.versions.map((version: any) => <option value={version.version} key={version.version}>{instructorVersionLabel(version)}</option>)}
                </select>
                <span>Tổng quan, lỗi, điểm chính và bài mẫu sẽ lấy từ bản nền này.</span>
              </div>
            </section>

            <section className={styles.card} aria-labelledby="ic-preview-title">
              <div className={styles.sectionHeading}>
                <div><p className={styles.step}>Bước 2</p><h2 id="ic-preview-title">Xem trước như học viên</h2></div>
                <div className={styles.previewBand}>{overall == null ? 'Band —' : `Band ${overall}`}</div>
              </div>
              {preview ? <Preview feedback={preview} /> : <p className={styles.muted}>Lựa chọn hiện tại không hợp lệ.</p>}
            </section>

            <div className={styles.commitBar}>
              <div className={styles.commitCopy}><strong>Sẵn sàng tạo bản ghép?</strong><span>Backend sẽ kiểm lại quyền sở hữu, version budget và tính lại Overall.</span></div>
              <Button
                onClick={() => void (needsReconcile ? reconcile() : commit())}
                disabled={pending || (!needsReconcile && (!snapshot.budget.canCompose || !preview))}
              >
                {pending ? 'Đang xác nhận…' : needsReconcile ? 'Đọc lại trạng thái' : 'Tạo bản ghép và đặt hiện hành'}
              </Button>
            </div>
          </>
        ) : null}
      </main>
    </div>
  );
}
