'use client';

// Trang Cài đặt (ADMINIA-0074 FR-080, FR-081, FR-084; sheet AdminCaiDat §7–9;
// G09-T23). Seven tabs on ?tab=; the operations-threshold table is the one
// open today, the others say in one line what they wait on. Every save goes
// through PATCH /admin/settings/thresholds (admin, AAL2), which writes the
// value and its settings-log row together; the page then shows the values the
// server answered and reads the log again. It never shows a value as saved
// that the server did not confirm.
import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';

import { Dialog, messageOf, StatusBanner } from '@/components/admin-directory-ui';
import { useOptionalAdminProfile } from '@/components/admin-access-gate';
import { useThresholds } from '@/components/admin/thresholds-provider';
import {
  getSettingsLog,
  getStarterCandidates,
  getStarterList,
  getThresholds,
  saveStarters,
  saveThresholds,
  type SettingsLogItemWire,
  type StarterCandidateItemWire,
  type StarterItemWire,
  type ThresholdItemWire,
} from '@/lib/admin-settings-api';
import {
  DEFAULT_SETTINGS_TAB,
  OPEN_SETTINGS_TABS,
  SETTINGS_TABS,
  STARTER_LABELS,
  STARTER_READONLY_NOTE,
  STARTER_TRUNCATED_NOTE,
  STARTER_UNAVAILABLE_WARNING,
  STARTER_UNKNOWN_NOTE,
  STARTER_WRITING_NOTE,
  changeLine,
  draftsOf,
  logRow,
  parseSettingsTab,
  patchBody,
  rangeText,
  retentionWarning,
  settingsTabHref,
  formatStarterOptionLabel,
  starterChanges,
  starterDraftsOf,
  starterEntryId,
  starterPatchBody,
  starterSaveError,
  thresholdChanges,
  thresholdGroups,
  thresholdSaveError,
  valueText,
} from '@/lib/admin-settings-model.mjs';

type Banner = { kind: 'success' | 'error'; text: string } | null;

function isForbiddenError(caught: unknown): boolean {
  const status = (caught as { status?: unknown } | null)?.status;
  return status === 403;
}

export function AdminSettings({ readOnly: readOnlyProp }: { readOnly?: boolean } = {}) {
  const profile = useOptionalAdminProfile();
  const readOnly = readOnlyProp ?? (profile !== null && profile.role !== 'admin');
  const search = useSearchParams();
  const tab = parseSettingsTab(search?.toString() ?? '');
  const current =
    SETTINGS_TABS.find((t) => t.id === tab)
    ?? SETTINGS_TABS.find((t) => t.id === DEFAULT_SETTINGS_TAB)
    ?? SETTINGS_TABS[SETTINGS_TABS.length - 1];
  const [logToken, setLogToken] = useState(0);
  const logChanged = useCallback(() => setLogToken((n) => n + 1), []);

  return (
    <div className="st-shell">
      <header className="st-header">
        <nav className="st-breadcrumb" aria-label="Vị trí">Hệ thống › Cài đặt</nav>
        <h1>Cài đặt</h1>
        <p className="subtitle">Thay đổi áp ngay trên môi trường này và được ghi vào nhật ký cài đặt.</p>
      </header>

      <nav className="st-tabs" aria-label="Các thẻ cài đặt">
        {OPEN_SETTINGS_TABS.map((t) => (
          <Link key={t.id} href={settingsTabHref(t.id)} aria-current={t.id === tab ? 'page' : undefined}>
            {t.label}
          </Link>
        ))}
      </nav>

      {current.pending ? (
        <section className="st-block" aria-label={current.label}>
          <p className="st-note" role="status">{current.pending}</p>
          <div className="st-actions">
            <Link className="adm-btn-secondary" href={settingsTabHref(DEFAULT_SETTINGS_TAB)}>
              Quay về Ngưỡng vận hành
            </Link>
          </div>
        </section>
      ) : tab === 'starters' ? (
        <StartersTab onSaved={logChanged} readOnly={readOnly} />
      ) : (
        <ThresholdsTab onSaved={logChanged} />
      )}

      {!readOnly ? <SettingsLog token={logToken} section={tab === 'starters' ? 'starters' : null} /> : null}
    </div>
  );
}

function ThresholdsTab({ onSaved }: { onSaved: () => void }) {
  const frame = useThresholds();
  const [items, setItems] = useState<ThresholdItemWire[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [serverError, setServerError] = useState<{ key: string; text: string } | null>(null);
  const [showErrors, setShowErrors] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [reason, setReason] = useState('');
  const [dialogError, setDialogError] = useState('');
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<Banner>(null);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    setLoadError(null);
    try {
      const body = await getThresholds();
      if (mine !== seq.current) return;
      const rows = body.items;
      setItems(rows);
      setDrafts(draftsOf(rows));
      setServerError(null);
      setShowErrors(false);
    } catch (caught) {
      if (mine !== seq.current) return;
      setLoadError(messageOf(caught));
    }
  }, []);

  useEffect(() => { void load(); return () => { seq.current += 1; }; }, [load]);

  const { changes, errors } = useMemo(() => thresholdChanges(items ?? [], drafts), [items, drafts]);
  const errorCount = Object.keys(errors).length;
  const warning = retentionWarning(changes);

  const ask = () => {
    if (errorCount) { setShowErrors(true); return; }
    if (!changes.length) return;
    setReason('');
    setDialogError('');
    setConfirming(true);
  };

  const close = () => { if (!busy) { setConfirming(false); setDialogError(''); } };

  const save = async () => {
    const body = patchBody(changes, reason);
    if (!body.reason) { setDialogError('Ghi lý do thay đổi.'); return; }
    setBusy(true);
    setDialogError('');
    try {
      const out = await saveThresholds(body);
      const rows = out.items;
      setItems(rows);
      setDrafts(draftsOf(rows));
      setServerError(null);
      setConfirming(false);
      setBanner({ kind: 'success', text: `Đã lưu ${changes.length} ngưỡng vận hành. Đã ghi vào nhật ký cài đặt.` });
      onSaved();
      void frame.reload();
    } catch (caught) {
      const err = thresholdSaveError(caught);
      if (err.refused) {
        // Refused before anything was written: keep the dialog and the typed values.
        setDialogError(err.text);
        if (err.key) setServerError({ key: err.key, text: err.text });
      } else {
        setConfirming(false);
        setBanner({ kind: 'error', text: err.text });
        await load();
        onSaved();
        void frame.reload();
      }
    } finally {
      setBusy(false);
    }
  };

  if (loadError) {
    return (
      <section className="st-block" aria-labelledby="st-thresholds">
        <h2 id="st-thresholds">Ngưỡng vận hành</h2>
        <p className="st-warning" role="alert">Chưa đọc được bảng ngưỡng: {loadError}</p>
        <button type="button" className="adm-btn-secondary" onClick={() => void load()}>Tải lại</button>
      </section>
    );
  }
  if (!items) return <p className="st-note" role="status">Đang tải cài đặt…</p>;

  return (
    <section className="st-block" aria-labelledby="st-thresholds">
      <h2 id="st-thresholds">Ngưỡng vận hành</h2>
      <p className="st-note">Mọi trang đọc ngưỡng từ bảng này; không trang nào đặt ngưỡng riêng. Mỗi dòng ghi mốc tính.</p>
      <StatusBanner banner={banner} />
      {showErrors && errorCount ? (
        <p className="st-warning" role="alert">Chưa lưu: {errorCount} ô cần sửa. Các ô khác giữ nguyên chữ đã gõ.</p>
      ) : null}

      <div className="st-table-wrap">
        <table className="st-table">
          <thead>
            <tr><th scope="col">Nhóm</th><th scope="col">Ngưỡng</th><th scope="col">Giá trị</th></tr>
          </thead>
          <tbody>
            {thresholdGroups(items).map((g) => g.rows.map((row, i) => {
              const fieldError = (showErrors ? errors[row.key] : null) ?? (serverError && serverError.key === row.key ? serverError.text : null);
              const inputId = `st-${row.key}`;
              return (
                <tr key={row.key} data-key={row.key}>
                  {i === 0 ? <th scope="rowgroup" rowSpan={g.rows.length}>{g.group}</th> : null}
                  <td>
                    <label htmlFor={row.fixed ? undefined : inputId}><strong>{row.label}</strong></label>
                    <span className="st-anchor"> · {row.anchor}</span>
                  </td>
                  <td>
                    {row.fixed ? (
                      <span>{valueText(row)} <span className="st-hint">{rangeText(row)}</span></span>
                    ) : (
                      <>
                        <span className="st-field">
                          <input
                            id={inputId}
                            inputMode="numeric"
                            value={drafts[row.key] ?? ''}
                            aria-invalid={fieldError ? true : undefined}
                            aria-describedby={`${inputId}-hint`}
                            disabled={busy}
                            onChange={(e) => {
                              const next = e.target.value;
                              setDrafts((d) => ({ ...d, [row.key]: next }));
                              if (serverError?.key === row.key) setServerError(null);
                            }}
                          />
                          <span>{row.unit}</span>
                        </span>
                        <span id={`${inputId}-hint`} className={fieldError ? 'st-field-error' : 'st-hint'}>
                          {fieldError ?? rangeText(row)}
                        </span>
                      </>
                    )}
                  </td>
                </tr>
              );
            }))}
          </tbody>
        </table>
      </div>

      <div className="st-actions">
        <button type="button" className="adm-btn-primary" disabled={busy || (!changes.length && !errorCount)} onClick={ask}>Lưu…</button>
        <button type="button" className="adm-btn-secondary" disabled={busy || (!changes.length && !errorCount)}
          onClick={() => { setDrafts(draftsOf(items)); setShowErrors(false); setServerError(null); }}>Huỷ thay đổi</button>
        <span className="st-hint">{changes.length ? `${changes.length} thay đổi chưa lưu` : 'Chưa có thay đổi'}</span>
      </div>

      <Dialog
        open={confirming}
        title={`Lưu ${changes.length} thay đổi?`}
        onClose={close}
        busy={busy}
        actions={(
          <>
            <button type="button" className="adm-btn-secondary" disabled={busy} onClick={close}>Huỷ</button>
            <button type="button" className="adm-btn-primary" disabled={busy} onClick={() => void save()}>Lưu thay đổi</button>
          </>
        )}
      >
        <ul className="st-change-list">
          {changes.map((c) => <li key={c.key}>{changeLine(c)}</li>)}
        </ul>
        <p>Nhãn &quot;Quá hạn xử lý&quot; và số đếm ở Việc cần làm tính lại theo giá trị mới.</p>
        {warning ? <p className="st-warning" role="alert">{warning}</p> : null}
        <label className="st-reason">Lý do (ghi vào nhật ký)
          <textarea value={reason} maxLength={500} rows={2} disabled={busy} onChange={(e) => setReason(e.target.value)} />
        </label>
        {dialogError ? <p className="st-warning" role="alert">{dialogError}</p> : null}
      </Dialog>
    </section>
  );
}

type CandidateState = {
  items: StarterCandidateItemWire[];
  truncated: boolean;
  loading: boolean;
  error: string | null;
};

const EDITABLE_STARTER_SKILLS = ['speaking', 'listening', 'reading'] as const;
const EMPTY_CANDIDATES: CandidateState = { items: [], truncated: false, loading: false, error: null };

function StartersTab({ onSaved, readOnly: readOnlyProp }: { onSaved: () => void; readOnly: boolean }) {
  const [items, setItems] = useState<StarterItemWire[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string | null>>({});
  const [selectedChoices, setSelectedChoices] = useState<Record<string, StarterCandidateItemWire | null>>({});
  const [queries, setQueries] = useState<Record<string, string>>({});
  const [candidates, setCandidates] = useState<Record<string, CandidateState>>({});
  const [serverReadOnly, setServerReadOnly] = useState(false);
  const [serverError, setServerError] = useState<{ skill: string | null; text: string } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [reason, setReason] = useState('');
  const [dialogError, setDialogError] = useState('');
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<Banner>(null);
  const [infoNote, setInfoNote] = useState<string | null>(null);
  const seq = useRef(0);
  const candSeq = useRef<Record<string, number>>({});
  const candAbort = useRef<Record<string, AbortController>>({});
  const readOnly = readOnlyProp || serverReadOnly;

  const load = useCallback(async () => {
    const mine = ++seq.current;
    setLoadError(null);
    try {
      const body = await getStarterList();
      if (mine !== seq.current) return;
      const rows = body.items;
      setItems(rows);
      setDrafts(starterDraftsOf(rows));
      setSelectedChoices({});
    } catch (caught) {
      if (mine !== seq.current) return;
      setLoadError(messageOf(caught));
    }
  }, []);

  const loadCandidates = useCallback(async (skill: string, q: string) => {
    candAbort.current[skill]?.abort();
    const controller = new AbortController();
    candAbort.current[skill] = controller;
    const mine = (candSeq.current[skill] ?? 0) + 1;
    candSeq.current[skill] = mine;
    setCandidates((prev) => ({
      ...prev,
      [skill]: { ...(prev[skill] ?? EMPTY_CANDIDATES), loading: true, error: null },
    }));
    try {
      const body = await getStarterCandidates(skill, q, controller.signal);
      if (mine !== candSeq.current[skill]) return;
      setCandidates((prev) => ({
        ...prev,
        [skill]: { items: body.items, truncated: body.truncated, loading: false, error: null },
      }));
    } catch (caught) {
      if (controller.signal.aborted || mine !== candSeq.current[skill]) return;
      if (isForbiddenError(caught)) {
        setServerReadOnly(true);
        return;
      }
      setCandidates((prev) => ({
        ...prev,
        [skill]: { items: [], truncated: false, loading: false, error: messageOf(caught) },
      }));
    }
  }, []);

  useEffect(() => {
    void load();
    return () => {
      seq.current += 1;
      for (const ctrl of Object.values(candAbort.current)) ctrl.abort();
    };
  }, [load]);

  useEffect(() => {
    if (readOnly || !items) return;
    for (const skill of EDITABLE_STARTER_SKILLS) {
      void loadCandidates(skill, queries[skill] ?? '');
    }
  }, [readOnly, items !== null]); // eslint-disable-line react-hooks/exhaustive-deps

  const candidateItemsBySkill = useMemo(() => {
    const map: Record<string, StarterCandidateItemWire[]> = {};
    for (const skill of EDITABLE_STARTER_SKILLS) {
      const list = [...(candidates[skill]?.items ?? [])];
      const chosen = selectedChoices[skill];
      if (chosen && !list.some((opt) => opt.id === chosen.id)) {
        list.unshift(chosen);
      }
      map[skill] = list;
    }
    return map;
  }, [candidates, selectedChoices]);

  const changes = useMemo(
    () => starterChanges(items ?? [], drafts, candidateItemsBySkill),
    [items, drafts, candidateItemsBySkill],
  );

  const ask = () => {
    if (readOnly || !changes.length) return;
    setReason('');
    setDialogError('');
    setConfirming(true);
  };

  const close = () => { if (!busy) { setConfirming(false); setDialogError(''); } };

  const save = async () => {
    const body = starterPatchBody(changes, reason);
    if (!body.reason) { setDialogError('Ghi lý do thay đổi.'); return; }
    setBusy(true);
    setDialogError('');
    setServerError(null);
    setBanner(null);
    setInfoNote(null);
    try {
      await saveStarters(body);
      setConfirming(false);
      setBanner({ kind: 'success', text: `Đã lưu ${changes.length} đề khởi đầu. Đã ghi vào nhật ký cài đặt.` });
    } catch (caught) {
      const err = starterSaveError(caught);
      setConfirming(false);
      if (err.isInfo) {
        setInfoNote(err.text);
      } else {
        setBanner({ kind: 'error', text: err.text });
        if (err.skill) setServerError({ skill: err.skill, text: err.text });
      }
    } finally {
      // U2: always re-read canonical starters and log after every outcome.
      await load();
      onSaved();
      setBusy(false);
    }
  };

  if (loadError) {
    return (
      <section className="st-block" aria-labelledby="st-starters">
        <h2 id="st-starters">Đề khởi đầu cho người mới</h2>
        <p className="st-warning" role="alert">Chưa đọc được đề khởi đầu: {loadError}</p>
        <button type="button" className="adm-btn-secondary" onClick={() => void load()}>Tải lại</button>
      </section>
    );
  }
  if (!items) return <p className="st-note" role="status">Đang tải đề khởi đầu…</p>;

  return (
    <section className="st-block" aria-labelledby="st-starters">
      <h2 id="st-starters">Đề khởi đầu cho người mới</h2>
      <p className="st-note">Mỗi kỹ năng chọn một đề đang mở tự luyện công khai (không gồm đề Cambridge có cổng quyền hoặc đề thử nghiệm).</p>
      {readOnly ? <p className="st-note" role="status">{STARTER_READONLY_NOTE}</p> : null}
      {infoNote ? <p className="st-note" role="status">{infoNote}</p> : null}
      <StatusBanner banner={banner} />

      <div className="st-table-wrap">
        <table className="st-table">
          <thead>
            <tr>
              <th scope="col">Kỹ năng</th>
              <th scope="col">Đề hiện tại</th>
              {!readOnly ? <th scope="col">Chọn đề mới</th> : null}
            </tr>
          </thead>
          <tbody>
            {items.map((row) => {
              const skill = row.skill;
              const label = STARTER_LABELS[skill] ?? skill;
              const currentId = starterEntryId(skill, row.value);
              const draftId = drafts[skill] ?? null;
              const cand = candidates[skill] ?? EMPTY_CANDIDATES;
              const isWriting = skill === 'writing';
              const skillError = serverError && serverError.skill === skill ? serverError.text : null;
              const selectId = `st-starter-${skill}`;
              const searchId = `st-starter-q-${skill}`;
              const options = [...cand.items];
              const chosen = selectedChoices[skill];
              if (chosen && draftId === chosen.id && !options.some((opt) => opt.id === chosen.id)) {
                options.unshift(chosen);
              }
              if (currentId && !options.some((opt) => opt.id === currentId)) {
                options.unshift({ id: currentId, title: row.title || currentId, kind: row.kind ?? null });
              }
              return (
                <tr key={skill} data-skill={skill}>
                  <th scope="row">{label}</th>
                  <td>
                    {isWriting ? (
                      <span className="st-note">{STARTER_WRITING_NOTE}</span>
                    ) : (
                      <>
                        <strong>{currentId ? formatStarterOptionLabel(row.title || currentId, row.kind) : 'Chưa đặt'}</strong>
                        {currentId && row.available === false ? (
                          <span className="st-field-error" role="alert">{STARTER_UNAVAILABLE_WARNING}</span>
                        ) : null}
                        {currentId && row.available === null ? (
                          <span className="st-hint">{STARTER_UNKNOWN_NOTE}</span>
                        ) : null}
                      </>
                    )}
                    {skillError ? <span className="st-field-error" role="alert">{skillError}</span> : null}
                  </td>
                  {!readOnly ? (
                    <td>
                      {isWriting ? (
                        <span className="st-hint">—</span>
                      ) : (
                        <div className="st-block">
                          <input
                            id={searchId}
                            type="search"
                            maxLength={120}
                            aria-label={`Tìm đề ${label}`}
                            placeholder={`Tìm tiêu đề ${label}…`}
                            value={queries[skill] ?? ''}
                            disabled={busy}
                            onChange={(e) => {
                              const nextQ = e.target.value;
                              setQueries((prev) => ({ ...prev, [skill]: nextQ }));
                              void loadCandidates(skill, nextQ);
                            }}
                          />
                          <div className="st-actions">
                            <select
                              id={selectId}
                              aria-label={`Chọn đề ${label}`}
                              value={draftId ?? ''}
                              disabled={busy || cand.loading}
                              onChange={(e) => {
                                const nextId = e.target.value || null;
                                const nextOption = nextId ? options.find((opt) => opt.id === nextId) ?? null : null;
                                setDrafts((prev) => ({ ...prev, [skill]: nextId }));
                                setSelectedChoices((prev) => ({ ...prev, [skill]: nextOption }));
                                if (serverError?.skill === skill) setServerError(null);
                              }}
                            >
                              <option value="">Chưa đặt</option>
                              {options.map((opt) => (
                                <option key={opt.id} value={opt.id}>{formatStarterOptionLabel(opt.title, opt.kind)}</option>
                              ))}
                            </select>
                            <button
                              type="button"
                              className="adm-btn-secondary"
                              disabled={busy || draftId === null}
                              onClick={() => {
                                setDrafts((prev) => ({ ...prev, [skill]: null }));
                                setSelectedChoices((prev) => ({ ...prev, [skill]: null }));
                                if (serverError?.skill === skill) setServerError(null);
                              }}
                            >
                              Bỏ đề
                            </button>
                          </div>
                          {cand.loading ? <span className="st-hint">Đang tải danh sách đề…</span> : null}
                          {cand.truncated ? <span className="st-hint">{STARTER_TRUNCATED_NOTE}</span> : null}
                          {cand.error ? (
                            <span className="st-field-error" role="alert">
                              Chưa tải được danh sách đề: {cand.error}{' '}
                              <button
                                type="button"
                                className="adm-btn-secondary"
                                onClick={() => void loadCandidates(skill, queries[skill] ?? '')}
                              >
                                Tải lại
                              </button>
                            </span>
                          ) : null}
                        </div>
                      )}
                    </td>
                  ) : null}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {!readOnly ? (
        <div className="st-actions">
          <button type="button" className="adm-btn-primary" disabled={busy || !changes.length} onClick={ask}>Lưu…</button>
          <button
            type="button"
            className="adm-btn-secondary"
            disabled={busy || !changes.length}
            onClick={() => { setDrafts(starterDraftsOf(items)); setSelectedChoices({}); setServerError(null); }}
          >
            Huỷ thay đổi
          </button>
          <span className="st-hint">{changes.length ? `${changes.length} thay đổi chưa lưu` : 'Chưa có thay đổi'}</span>
        </div>
      ) : null}

      <Dialog
        open={confirming}
        title={`Lưu ${changes.length} đề khởi đầu?`}
        onClose={close}
        busy={busy}
        actions={(
          <>
            <button type="button" className="adm-btn-secondary" disabled={busy} onClick={close}>Huỷ</button>
            <button type="button" className="adm-btn-primary" disabled={busy} onClick={() => void save()}>Lưu thay đổi</button>
          </>
        )}
      >
        <ul className="st-change-list">
          {changes.map((c) => <li key={c.skill}>{c.label}: {c.fromTitle} → {c.toTitle}</li>)}
        </ul>
        <label className="st-reason">Lý do (ghi vào nhật ký)
          <textarea value={reason} maxLength={500} rows={2} disabled={busy} onChange={(e) => setReason(e.target.value)} />
        </label>
        {dialogError ? <p className="st-warning" role="alert">{dialogError}</p> : null}
      </Dialog>
    </section>
  );
}

function SettingsLog({ token, section }: { token: number; section?: string | null }) {
  const [items, setItems] = useState<SettingsLogItemWire[] | null>(null);
  const [next, setNext] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    setError(null);
    try {
      const body = await getSettingsLog(undefined, section);
      if (mine !== seq.current) return;
      setItems(Array.isArray(body?.items) ? body.items : []);
      setNext(body?.next_cursor ?? null);
    } catch (caught) {
      if (mine !== seq.current) return;
      setError(messageOf(caught));
    }
  }, [section]);

  useEffect(() => { void load(); return () => { seq.current += 1; }; }, [load, token]);

  const loadMore = async () => {
    if (!next) return;
    const mine = seq.current;
    setMore(true);
    try {
      const body = await getSettingsLog(next, section);
      if (mine !== seq.current) return;
      setItems((prev) => [...(prev ?? []), ...(Array.isArray(body?.items) ? body.items : [])]);
      setNext(body?.next_cursor ?? null);
    } catch (caught) {
      if (mine === seq.current) setError(messageOf(caught));
    } finally {
      setMore(false);
    }
  };

  return (
    <section className="st-block" aria-labelledby="st-log">
      <h2 id="st-log">Nhật ký thay đổi cài đặt</h2>
      {error ? (
        <p className="st-warning" role="alert">Chưa đọc được nhật ký cài đặt: {error}{' '}
          <button type="button" className="adm-btn-secondary" onClick={() => void load()}>Tải lại</button>
        </p>
      ) : null}
      {items === null && !error ? <p className="st-note" role="status">Đang tải nhật ký…</p> : null}
      {items && !items.length ? <p className="st-note">Chưa có thay đổi nào.</p> : null}
      {items && items.length ? (
        <div className="st-table-wrap">
          <table className="st-table">
            <thead>
              <tr><th scope="col">Lúc</th><th scope="col">Ai</th><th scope="col">Thẻ</th><th scope="col">Thay đổi</th><th scope="col">Lý do</th></tr>
            </thead>
            <tbody>
              {items.map((item) => {
                const r = logRow(item);
                return (
                  <tr key={r.id}>
                    <td>{r.at}</td><td>{r.who}</td><td>{r.tab}</td>
                    <td>{r.what.map((line) => <div key={line}>{line}</div>)}</td>
                    <td>{r.why}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}
      {next ? <button type="button" className="adm-btn-secondary" disabled={more} onClick={() => void loadMore()}>Xem thêm</button> : null}
      <p className="st-hint">Chỉ ghi thêm, không sửa hay xoá. Giá trị bí mật không hiện ở đây.</p>
    </section>
  );
}
