'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';

import { useAdminProfile } from '@/components/admin-access-gate';
import {
  AdminV2Dialog,
  AdminV2Header,
  AdminV2Page,
  AdminV2StatusBanner,
  Button,
  PageState,
  adminV2Styles,
} from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';
import {
  CONTENT_SKILLS,
  bankCanManage,
  bankStateLabel,
  contentSkillQuery,
  isUuid,
  normalizeBankAck,
  normalizeBankAnalytics,
  normalizeDeleteAck,
  normalizeTopicAck,
  normalizeTopicBundle,
  normalizeTopicList,
} from '@/lib/admin-vocab-topics-quiz-model.mjs';

import styles from './admin-vocab-topics.module.css';

type Skill = 'vocab' | 'grammar';
type Topic = { id: string; slug: string; title: string; skillArea: Skill; titleVi: string; description: string; order: number; published: boolean };
type Bank = { id: string; topicId: string; code: string; title: string; skillArea: Skill; wordsCount: number; published: boolean; revisionState: string; canonicalCode: string; newStartsEnabled: boolean | null };
type Bundle = { topic: Topic; cards: { id: string; slug: string; headword: string }[]; banks: Bank[]; counts: { vocabCards: number; quizBanks: number } };
type Analytics = { sessionCount: number; items: { label: string; total: number; wrong: number; errorRate: number }[]; skills: { label: string; total: number; wrong: number; errorRate: number }[] };
type Draft = { title: string; titleVi: string; description: string; order: string; published: boolean };
type BannerState = { kind: 'success' | 'error'; text: string };
type ConfirmState = { kind: 'topic'; item: Topic } | { kind: 'bank'; item: Bank };

const messageOf = (value: unknown) => value instanceof Error ? value.message : String(value || 'lỗi không xác định');
const skillOf = (value: string | null): Skill => value === 'grammar' ? 'grammar' : 'vocab';
const draftOf = (topic: Topic): Draft => ({ title: topic.title, titleVi: topic.titleVi, description: topic.description, order: String(topic.order), published: topic.published });

export function AdminVocabTopics() {
  const profile = useAdminProfile();
  const params = useSearchParams();
  const [skill, setSkill] = useState<Skill>(() => skillOf(params?.get('skill_area') ?? null));
  const [topics, setTopics] = useState<Topic[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [bundle, setBundle] = useState<Bundle | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [newTitle, setNewTitle] = useState('');
  const [newSlug, setNewSlug] = useState('');
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [notice, setNotice] = useState<BannerState | null>(null);
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  const [busy, setBusy] = useState(false);
  const [analyticsBankId, setAnalyticsBankId] = useState('');
  const [analytics, setAnalytics] = useState<Analytics | null>(null);
  const sequence = useRef(0);
  const analyticsSequence = useRef(0);
  const accountRef = useRef(profile.id);
  const mutationLock = useRef(false);
  accountRef.current = profile.id;

  const fetchTopics = useCallback(async (target: Skill) => {
    const query = contentSkillQuery(target);
    if (!query) throw new Error('Skill area không hợp lệ.');
    const value = normalizeTopicList(await window.api.get<unknown>(`/admin/content-topics?${query}`), target);
    if (!value) throw new Error('Backend trả về danh sách topic không đúng định dạng.');
    return value as Topic[];
  }, []);

  const fetchBundle = useCallback(async (target: Skill, id: string) => {
    if (!isUuid(id)) throw new Error('Topic ID không hợp lệ.');
    const value = normalizeTopicBundle(await window.api.get<unknown>(`/admin/content-topics/${encodeURIComponent(id)}/bundle`), target, id);
    if (!value) throw new Error('Backend trả về topic bundle không đúng định dạng.');
    return value as Bundle;
  }, []);

  const loadTopics = useCallback(async (target: Skill) => {
    const requestId = ++sequence.current;
    const account = profile.id;
    setLoading(true); setListError(null); setNotice(null);
    try {
      const rows = await fetchTopics(target);
      if (requestId !== sequence.current || account !== accountRef.current) return;
      const requested = params?.get('topic') ?? '';
      const currentAllowed = rows.some((row) => row.id === selectedId);
      const requestedAllowed = isUuid(requested) && rows.some((row) => row.id === requested);
      const nextId = currentAllowed ? selectedId : requestedAllowed ? requested : rows[0]?.id ?? '';
      if (requested && !requestedAllowed) {
        const url = new URL(window.location.href); url.searchParams.delete('topic');
        window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
      }
      setTopics(rows); setSelectedId(nextId);
      if (!nextId) { setBundle(null); setDraft(null); setDetailError(null); }
    } catch (caught) {
      if (requestId === sequence.current && account === accountRef.current) {
        const msg = `Không tải được topics: ${messageOf(caught)}`;
        setListError(msg);
        setNotice({ kind: 'error', text: msg });
      }
    } finally {
      if (requestId === sequence.current && account === accountRef.current) setLoading(false);
    }
  }, [fetchTopics, params, profile.id, selectedId]);

  useEffect(() => {
    setTopics([]); setSelectedId(''); setBundle(null); setDraft(null); setAnalytics(null); setAnalyticsBankId('');
    void loadTopics(skill);
    return () => { sequence.current += 1; };
  }, [skill, profile.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const loadBundle = useCallback((targetSkill: Skill, id: string) => {
    const requestId = ++sequence.current;
    const account = profile.id;
    setDetailLoading(true); setBundle(null); setDraft(null); setAnalytics(null); setAnalyticsBankId(''); setNotice(null); setDetailError(null);
    void fetchBundle(targetSkill, id).then((value) => {
      if (requestId === sequence.current && account === accountRef.current) { setBundle(value); setDraft(draftOf(value.topic)); }
    }).catch((caught) => {
      if (requestId === sequence.current && account === accountRef.current) {
        const msg = `Không tải được topic: ${messageOf(caught)}`;
        setDetailError(msg);
        setNotice({ kind: 'error', text: msg });
      }
    }).finally(() => {
      if (requestId === sequence.current && account === accountRef.current) setDetailLoading(false);
    });
  }, [fetchBundle, profile.id]);

  useEffect(() => {
    if (!selectedId || !topics.some((row) => row.id === selectedId)) return;
    loadBundle(skill, selectedId);
  }, [fetchBundle, selectedId]); // Topic admission/reset owns skill, account and list changes.

  const updateUrl = (nextSkill: Skill, topicId = '') => {
    const url = new URL(window.location.href);
    url.searchParams.delete('skill_area'); url.searchParams.delete('topic');
    if (nextSkill === 'grammar') url.searchParams.set('skill_area', 'grammar');
    if (topicId) url.searchParams.set('topic', topicId);
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  };

  const chooseSkill = (next: Skill) => { if (!CONTENT_SKILLS.includes(next) || next === skill) return; updateUrl(next); setSkill(next); };
  const chooseTopic = (id: string) => { if (!topics.some((row) => row.id === id)) return; updateUrl(skill, id); setSelectedId(id); };

  const createTopic = async () => {
    const title = newTitle.trim();
    if (!title) { setNotice({ kind: 'error', text: 'Nhập tên chủ đề trước khi tạo.' }); return; }
    if (mutationLock.current) return;
    mutationLock.current = true; setBusy(true); setNotice(null);
    const requestId = ++sequence.current; const account = profile.id;
    try {
      const ack = normalizeTopicAck(await window.api.post<unknown>('/admin/content-topics', { title, slug: newSlug.trim() || undefined, skill_area: skill }), skill);
      if (!ack) throw new Error('Backend không xác nhận topic vừa tạo.');
      const rows = await fetchTopics(skill);
      if (!rows.some((row) => row.id === ack.id)) throw new Error('Topic đã ACK nhưng chưa xuất hiện trong canonical list.');
      if (requestId !== sequence.current || account !== accountRef.current) return;
      setTopics(rows); setNewTitle(''); setNewSlug(''); updateUrl(skill, ack.id); setSelectedId(ack.id);
      setNotice({ kind: 'success', text: 'Đã tạo topic và tải lại dữ liệu chuẩn từ backend.' });
    } catch (caught) {
      if (requestId === sequence.current && account === accountRef.current) setNotice({ kind: 'error', text: `Không xác nhận được topic mới: ${messageOf(caught)}` });
    } finally { mutationLock.current = false; if (account === accountRef.current) setBusy(false); }
  };

  const saveTopic = async () => {
    if (!bundle || !draft || mutationLock.current) return;
    const title = draft.title.trim(); const order = Number(draft.order);
    if (!title || !Number.isInteger(order)) { setNotice({ kind: 'error', text: 'Tên không được trống và thứ tự phải là số nguyên.' }); return; }
    mutationLock.current = true; setBusy(true); setNotice(null);
    const requestId = ++sequence.current; const account = profile.id;
    try {
      const body = { title, title_vi: draft.titleVi.trim() || null, description: draft.description.trim() || null, order, is_published: draft.published };
      const ack = normalizeTopicAck(await window.api.patch<unknown>(`/admin/content-topics/${encodeURIComponent(bundle.topic.id)}`, body), skill, bundle.topic.id);
      if (!ack) throw new Error('Backend không xác nhận đúng topic đã cập nhật.');
      const [rows, canonical] = await Promise.all([fetchTopics(skill), fetchBundle(skill, bundle.topic.id)]);
      if (requestId !== sequence.current || account !== accountRef.current) return;
      setTopics(rows); setBundle(canonical); setDraft(draftOf(canonical.topic));
      setNotice({ kind: 'success', text: 'Đã lưu topic và đọc lại canonical bundle.' });
    } catch (caught) {
      if (requestId === sequence.current && account === accountRef.current) setNotice({ kind: 'error', text: `Không xác nhận được thay đổi: ${messageOf(caught)}` });
    } finally { mutationLock.current = false; if (account === accountRef.current) setBusy(false); }
  };

  const deleteConfirmed = async () => {
    const target = confirmState;
    if (!target || mutationLock.current || (target.kind === 'bank' && !bankCanManage(target.item))) return;
    mutationLock.current = true; setBusy(true); setNotice(null);
    const requestId = ++sequence.current; const account = profile.id;
    try {
      if (target.kind === 'topic') {
        const result = await window.api.delete<unknown>(`/admin/content-topics/${encodeURIComponent(target.item.id)}`);
        if (!normalizeDeleteAck(result, target.item.id)) throw new Error('Backend không ACK đúng topic đã xóa.');
        const rows = await fetchTopics(skill);
        if (rows.some((row) => row.id === target.item.id)) throw new Error('Topic vẫn còn trong canonical list sau delete.');
        if (requestId !== sequence.current || account !== accountRef.current) return;
        const nextId = rows[0]?.id ?? ''; setTopics(rows); setSelectedId(nextId); setBundle(null); setDraft(null); updateUrl(skill, nextId);
        setNotice({ kind: 'success', text: 'Đã xóa topic và tải lại danh sách chuẩn từ backend.' });
      } else {
        const result = await window.api.delete<unknown>(`/admin/quiz/banks/${encodeURIComponent(target.item.id)}`);
        if (!normalizeDeleteAck(result, target.item.id)) throw new Error('Backend không ACK đúng bank đã xóa.');
        if (!bundle) throw new Error('Topic hiện tại không còn khả dụng.');
        const canonical = await fetchBundle(skill, bundle.topic.id);
        if (canonical.banks.some((row) => row.id === target.item.id)) throw new Error('Bank vẫn còn trong canonical bundle sau delete.');
        if (requestId !== sequence.current || account !== accountRef.current) return;
        setBundle(canonical); setAnalytics(null); setAnalyticsBankId('');
        setNotice({ kind: 'success', text: 'Đã xóa bank và đọc lại canonical bundle.' });
      }
      setConfirmState(null);
    } catch (caught) {
      if (requestId === sequence.current && account === accountRef.current) setNotice({ kind: 'error', text: `Không xác nhận được thao tác xóa: ${messageOf(caught)}` });
    } finally { mutationLock.current = false; if (account === accountRef.current) setBusy(false); }
  };

  const toggleBank = async (bank: Bank) => {
    if (!bundle || mutationLock.current || !bankCanManage(bank)) return;
    mutationLock.current = true; setBusy(true); setNotice(null);
    const requestId = ++sequence.current; const account = profile.id;
    try {
      const ack = normalizeBankAck(await window.api.patch<unknown>(`/admin/quiz/banks/${encodeURIComponent(bank.id)}`, { is_published: !bank.published }), skill, bank.id);
      if (!ack || ack.published === bank.published) throw new Error('Backend không xác nhận trạng thái publish mới.');
      const canonical = await fetchBundle(skill, bundle.topic.id);
      const saved = canonical.banks.find((row) => row.id === bank.id);
      if (!saved || saved.published !== ack.published) throw new Error('Canonical bundle chưa phản ánh trạng thái publish.');
      if (requestId !== sequence.current || account !== accountRef.current) return;
      setBundle(canonical); setNotice({ kind: 'success', text: 'Đã đổi trạng thái bank và đọc lại canonical bundle.' });
    } catch (caught) {
      if (requestId === sequence.current && account === accountRef.current) setNotice({ kind: 'error', text: `Không xác nhận được trạng thái bank: ${messageOf(caught)}` });
    } finally { mutationLock.current = false; if (account === accountRef.current) setBusy(false); }
  };

  const showAnalytics = async (bank: Bank) => {
    const requestId = ++analyticsSequence.current; const account = profile.id;
    setAnalyticsBankId(bank.id); setAnalytics(null);
    try {
      const value = normalizeBankAnalytics(await window.api.get<unknown>(`/admin/quiz/banks/${encodeURIComponent(bank.id)}/analytics`));
      if (!value) throw new Error('Backend trả về analytics không đúng định dạng.');
      if (requestId === analyticsSequence.current && account === accountRef.current) setAnalytics(value as Analytics);
    } catch (caught) {
      if (requestId === analyticsSequence.current && account === accountRef.current) { setAnalyticsBankId(''); setNotice({ kind: 'error', text: `Không tải được analytics: ${messageOf(caught)}` }); }
    }
  };

  return (
    <AdminV2Page className="avv-shell avv-console-shell avv-topic-console">
      <AdminV2Header
        backHref="/admin/vocab"
        backLabel="← Không gian từ vựng"
        eyebrow="Cấu trúc chương trình"
        title="Chủ đề nội dung"
        subtitle="Tổ chức từ vựng và ngân hàng kiểm tra nhanh theo một khung chủ đề duy nhất. Mọi trạng thái hiển thị đều được đọc lại từ máy chủ."
        actions={
          <label className={styles.scopeControl}>
            Khu vực
            <select
              className={styles.control}
              aria-label="Khu vực nội dung"
              value={skill}
              disabled={busy}
              onChange={(event) => chooseSkill(event.target.value as Skill)}
            >
              <option value="vocab">Từ vựng</option>
              <option value="grammar">Ngữ pháp</option>
            </select>
          </label>
        }
      />

      <AdminV2StatusBanner banner={notice} />

      <div className={styles.layout}>
        <aside className={styles.rail}>
          <form className={styles.card} onSubmit={(event) => { event.preventDefault(); void createTopic(); }}>
            <div>
              <p className={adminV2Styles.eyebrow}>Chủ đề mới</p>
              <h2 className={styles.cardTitle}>Tạo chủ đề</h2>
            </div>
            <label className={styles.field}>
              Tên chủ đề
              <input value={newTitle} onChange={(event) => setNewTitle(event.target.value)} placeholder="Work & Careers" />
            </label>
            <label className={styles.field}>
              Slug (tuỳ chọn)
              <input value={newSlug} onChange={(event) => setNewSlug(event.target.value)} placeholder="Tự sinh nếu để trống" />
            </label>
            <Button variant="primary" size="sm" type="submit" disabled={busy}>
              {busy ? 'Đang xác minh…' : 'Tạo chủ đề'}
            </Button>
          </form>

          <section className={styles.card} aria-label="Danh sách chủ đề">
            <div className={styles.listHead}>
              <h2 className={styles.cardTitle}>Danh sách</h2>
              <span>{listError ? '—' : topics.length} chủ đề</span>
            </div>
            {loading ? (
              <PageState kind="loading" title="Đang tải danh sách chủ đề…" />
            ) : listError && topics.length === 0 ? (
              <PageState
                kind="error"
                title="Không tải được danh sách chủ đề."
                body={listError}
                action={<Button variant="secondary" size="sm" onClick={() => void loadTopics(skill)}>Thử lại</Button>}
              />
            ) : topics.length === 0 ? (
              <PageState kind="empty" title="Chưa có chủ đề trong khu vực này." />
            ) : (
              <div className={styles.topicItems}>
                {topics.map((topic) => (
                  <button
                    key={topic.id}
                    type="button"
                    className={cx(styles.topicBtn, topic.id === selectedId && styles.topicBtnActive)}
                    aria-pressed={topic.id === selectedId}
                    onClick={() => chooseTopic(topic.id)}
                  >
                    <span className={styles.topicBtnCopy}>
                      <strong>{topic.title}</strong>
                      <small>{topic.slug}</small>
                    </span>
                    <span className={cx(adminV2Styles.pill, topic.published && adminV2Styles.pillOk)}>
                      {topic.published ? 'live' : 'hidden'}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </section>
        </aside>

        <section className={styles.detail}>
          {detailLoading ? (
            <PageState kind="loading" title="Đang tải chi tiết chủ đề…" />
          ) : detailError ? (
            <PageState
              kind="error"
              title="Không tải được chi tiết chủ đề."
              body={detailError}
              action={<Button variant="secondary" size="sm" onClick={() => loadBundle(skill, selectedId)}>Thử lại</Button>}
            />
          ) : !bundle || !draft ? (
            <PageState kind="empty" title="Chọn một chủ đề để xem nội dung liên kết." />
          ) : (
            <>
              <div className={styles.detailHead}>
                <div>
                  <p className={adminV2Styles.eyebrow}>{bundle.topic.slug}</p>
                  <h2 className={styles.detailTitle}>{bundle.topic.title}</h2>
                </div>
                <div className={styles.totals}>
                  <span><strong>{bundle.counts.vocabCards}</strong> từ</span>
                  <span><strong>{bundle.counts.quizBanks}</strong> bộ đề</span>
                </div>
              </div>

              <form className={cx('avv-topic-form', styles.topicForm)} onSubmit={(event) => { event.preventDefault(); void saveTopic(); }}>
                <label className={styles.field}>
                  Tên
                  <input value={draft.title} onChange={(event) => setDraft({ ...draft, title: event.target.value })} />
                </label>
                <label className={styles.field}>
                  Tên tiếng Việt
                  <input value={draft.titleVi} onChange={(event) => setDraft({ ...draft, titleVi: event.target.value })} />
                </label>
                <label className={cx(styles.field, styles.fieldWide)}>
                  Mô tả
                  <textarea value={draft.description} onChange={(event) => setDraft({ ...draft, description: event.target.value })} />
                </label>
                <label className={styles.field}>
                  Thứ tự
                  <input type="number" step="1" value={draft.order} onChange={(event) => setDraft({ ...draft, order: event.target.value })} />
                </label>
                <label className={styles.checkField}>
                  <input type="checkbox" checked={draft.published} onChange={(event) => setDraft({ ...draft, published: event.target.checked })} />
                  Hiển thị chủ đề
                </label>
                <div className={styles.formActions}>
                  <Button variant="danger" size="sm" disabled={busy} onClick={() => setConfirmState({ kind: 'topic', item: bundle.topic })}>
                    Xóa topic
                  </Button>
                  <Button variant="primary" size="sm" type="submit" disabled={busy}>
                    {busy ? 'Đang xác minh…' : 'Lưu thay đổi'}
                  </Button>
                </div>
              </form>

              <section className={styles.linkedSection}>
                <div className={styles.linkedHead}>
                  <div>
                    <p className={adminV2Styles.eyebrow}>Ngân hàng kiểm tra</p>
                    <h3 className={styles.subTitle}>Bộ đề kiểm tra nhanh</h3>
                  </div>
                  <a className={adminV2Styles.actionLink} href={`/admin/vocab/quiz?skill_area=${skill}&topic=${bundle.topic.id}`}>
                    + Nhập bộ đề
                  </a>
                </div>
                {bundle.banks.length === 0 ? (
                  <PageState kind="empty" title="Chưa có bộ đề gắn với chủ đề này." />
                ) : (
                  <div className={styles.bankList}>
                    {bundle.banks.map((bank) => (
                      <article key={bank.id} className={styles.bankItem}>
                        <div className={styles.bankMeta}>
                          <strong>{bank.code}</strong>
                          <span>{bank.title || 'Chưa đặt tiêu đề'} · {bank.wordsCount} từ</span>
                          {bank.canonicalCode ? <small>Nguồn: {bank.canonicalCode}</small> : null}
                        </div>
                        <span
                          className={cx(
                            adminV2Styles.pill,
                            bank.revisionState === 'unknown'
                              ? adminV2Styles.pillWarn
                              : bank.published
                                ? adminV2Styles.pillOk
                                : undefined,
                          )}
                        >
                          {bankStateLabel(bank)}
                        </span>
                        <div className={styles.bankActions}>
                          <Button variant="secondary" size="sm" disabled={busy} onClick={() => void showAnalytics(bank)}>Phân tích</Button>
                          <Button variant="secondary" size="sm" disabled={busy || !bankCanManage(bank)} onClick={() => void toggleBank(bank)}>
                            {bank.published ? 'Ẩn' : 'Hiện'}
                          </Button>
                          <Button variant="danger" size="sm" disabled={busy || !bankCanManage(bank)} onClick={() => setConfirmState({ kind: 'bank', item: bank })}>
                            Xóa
                          </Button>
                        </div>
                      </article>
                    ))}
                  </div>
                )}
                {analyticsBankId ? (
                  <div className={cx('avv-inline-analytics', styles.inlineAnalytics)}>
                    {!analytics ? (
                      <p className={adminV2Styles.muted}>Đang tải phân tích…</p>
                    ) : (
                      <>
                        <div className={styles.inlineAnalyticsHead}>
                          <strong>Từ dễ sai</strong>
                          <span>{analytics.sessionCount} phiên</span>
                        </div>
                        {analytics.items.length ? (
                          <div className={adminV2Styles.tableWrap}>
                            <table className={adminV2Styles.table}>
                              <thead>
                                <tr>
                                  <th>Từ / điểm</th>
                                  <th>Sai</th>
                                  <th>Lần</th>
                                  <th>Tỉ lệ sai</th>
                                </tr>
                              </thead>
                              <tbody>
                                {analytics.items.slice(0, 10).map((row) => (
                                  <tr key={row.label}>
                                    <td data-label="Từ / điểm"><strong>{row.label}</strong></td>
                                    <td data-label="Sai">{row.wrong}</td>
                                    <td data-label="Lần">{row.total}</td>
                                    <td data-label="Tỉ lệ sai">{Math.round(row.errorRate * 100)}%</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        ) : (
                          <p className={adminV2Styles.muted}>Chưa có lượt làm nào.</p>
                        )}
                        {analytics.skills.length ? (
                          <p className={styles.skillSummary}>
                            Theo kỹ năng: {analytics.skills.map((row) => `${row.label} ${Math.round(row.errorRate * 100)}%`).join(' · ')}
                          </p>
                        ) : null}
                      </>
                    )}
                  </div>
                ) : null}
              </section>

              {skill === 'vocab' ? (
                <section className={cx(styles.linkedSection, styles.linkedCompact)}>
                  <div>
                    <p className={adminV2Styles.eyebrow}>Kho từ vựng</p>
                    <h3 className={styles.subTitle}>{bundle.counts.vocabCards} từ đang liên kết</h3>
                  </div>
                  <a className={adminV2Styles.actionLink} href={`/admin/vocab/content?category=${encodeURIComponent(bundle.topic.slug)}`}>
                    Quản lý từ vựng →
                  </a>
                </section>
              ) : null}
            </>
          )}
        </section>
      </div>

      <AdminV2Dialog
        open={confirmState !== null}
        size="sm"
        tone="warning"
        eyebrow="Thao tác không hoàn tác"
        title={confirmState ? (confirmState.kind === 'topic' ? 'Xóa topic?' : 'Xóa Quick‑Check bank?') : ''}
        busy={busy}
        onClose={() => { if (!busy) setConfirmState(null); }}
        actions={
          <>
            <Button variant="secondary" size="md" disabled={busy} onClick={() => setConfirmState(null)}>Hủy</Button>
            <Button variant="danger" size="md" disabled={busy} onClick={() => void deleteConfirmed()}>
              {busy ? 'Đang xác minh…' : confirmState?.kind === 'topic' ? 'Xóa topic' : 'Xóa bank'}
            </Button>
          </>
        }
      >
        {confirmState ? (
          <>
            <p className={styles.confirmBody}>
              {confirmState.kind === 'topic'
                ? 'Backend sẽ từ chối nếu topic vẫn còn từ vựng hoặc bank. Không có nội dung nào bị xóa ngầm.'
                : 'Bank và toàn bộ câu hỏi của bank sẽ bị xóa. Lịch sử liên quan có thể không khôi phục được.'}
            </p>
            <strong className={styles.confirmTarget}>
              {confirmState.item.title || ('code' in confirmState.item ? confirmState.item.code : confirmState.item.slug)}
            </strong>
          </>
        ) : null}
      </AdminV2Dialog>
    </AdminV2Page>
  );
}
