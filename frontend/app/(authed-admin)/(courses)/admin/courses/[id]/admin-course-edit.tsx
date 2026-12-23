'use client';

// Sửa một khoá /admin/courses/[id] (mục 347 ADMIN-COURSE-PRODUCT-EDIT-1,
// D-367; ADMINIA-0074 FR-040). Edits a G04 course product through
// `PATCH /admin/course-products/{id}`:
// * the body holds only the fields that changed (lib/admin-course-products-model.mjs);
// * every save goes through a confirm dialog that names what goes live;
// * right before the PATCH the product is read again; if it moved since the
//   form was loaded, nothing is written and the admin is asked to reload;
// * after the PATCH the product is read again from the server (no optimistic copy);
// * typed changes are never dropped without asking (mục 620): Tải lại asks
//   first, leaving the page goes through the navigation guard, and a save the
//   server did not take keeps them in the form;
// * an archived product is read-only, and a 409 `product_archived` shows the
//   server's sentence.
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';

import { Dialog, Field, StatusBanner } from '@/components/admin-directory-ui';
import {
  fetchCourseProduct,
  patchCourseProduct,
  type AdminCourseProduct,
  type ProductPatchBody,
} from '@/lib/admin-course-products-api';
import {
  FEATURES,
  FEATURES_MAX,
  KINDS,
  LIMITS,
  REVIEW_MODES,
  STATUSES,
  buildPatch,
  confirmNotes,
  errorCode,
  featureRemovalBlocked,
  formChanged,
  formFromProduct,
  isDefinitiveRefusal,
  isStale,
  patchApplied,
  statusLabel,
  type ConfirmNote,
  type ProductChange,
  type ProductForm,
} from '@/lib/admin-course-products-model.mjs';
import { learnerErrorMessage } from '@/lib/learner-error-message.mjs';
import { registerNavigationGuard } from '@/lib/navigation-guard';

type Banner = { kind: 'success' | 'warning' | 'error'; text: string } | null;
type Confirm = { body: ProductPatchBody; changes: ProductChange[]; notes: ConfirmNote[] };

const UNCONFIRMED_TEXT = 'Chưa xác nhận đã lưu: không đọc được bản trên máy chủ. Bấm Tải lại để xem khoá đang có trước khi sửa tiếp.';
const STALE_TEXT = 'Dữ liệu khoá vừa đổi ở nơi khác nên chưa lưu. Bấm Tải lại để xem bản mới rồi sửa lại.';

function messageOf(caught: unknown, fallback: string) {
  return learnerErrorMessage(caught, fallback) ?? fallback;
}

export function AdminCourseEdit({ productId }: { productId: string }) {
  const [product, setProduct] = useState<AdminCourseProduct | null>(null);
  const [form, setForm] = useState<ProductForm | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [loadError, setLoadError] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  const [banner, setBanner] = useState<Banner>(null);
  const [stale, setStale] = useState(false);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [savedAt, setSavedAt] = useState<string | null>(null);
  // After a write, the re-read failed: no further write until a fresh read
  // shows what the server holds. 'saved' = the server accepted the write;
  // a body = the reply was lost too, so it may or may not have been written.
  const [unconfirmed, setUnconfirmed] = useState<'saved' | { body: ProductPatchBody } | null>(null);
  const [reading, setReading] = useState(false);
  const [discardAsk, setDiscardAsk] = useState(false);
  const sequence = useRef(0);
  const formRef = useRef<HTMLFormElement>(null);

  // → the product as the server holds it now (null when it does not exist),
  // or undefined when the read failed. Leaves the form alone.
  const read = useCallback(async (): Promise<AdminCourseProduct | null | undefined> => {
    const seq = ++sequence.current;
    setLoadError(null);
    try {
      const fresh = await fetchCourseProduct(productId);
      return seq === sequence.current ? fresh : undefined;
    } catch (caught) {
      if (seq !== sequence.current) return undefined;
      console.warn('[admin-course-edit] load failed', caught);
      setLoadError(messageOf(caught, 'Chưa tải được khoá.'));
      return undefined;
    }
  }, [productId]);

  /** Shows the server's product; `keepForm` leaves what the admin typed in place. */
  const install = useCallback((fresh: AdminCourseProduct | null, keepForm = false) => {
    setMissing(!fresh);
    setProduct(fresh);
    if (!keepForm) {
      setForm(fresh ? formFromProduct(fresh) : null);
      setErrors({});
    }
    setStale(false);
    setUnconfirmed(null);
  }, []);

  const load = useCallback(async () => {
    const fresh = await read();
    if (fresh !== undefined) install(fresh);
    return fresh;
  }, [read, install]);

  useEffect(() => { void load(); }, [load]);

  // Thiết kế 6c: after a refused check the cursor goes to the first field in error.
  useEffect(() => {
    const keys = Object.keys(errors);
    if (!keys.length) return;
    const names = keys.map((k) => (k === 'level' ? 'level_from' : k));
    const first = Array.from(formRef.current?.elements ?? [])
      .find((el) => names.includes((el as HTMLInputElement).name)) as HTMLElement | undefined;
    first?.focus();
  }, [errors]);

  const archived = Boolean(product?.archived_at);
  // A write the server accepted is saved, even while its new row is still unread.
  const dirty = Boolean(product && form && unconfirmed !== 'saved' && formChanged(product, form));

  useEffect(() => {
    if (!dirty) return;
    return registerNavigationGuard((event) => { event.preventDefault(); event.returnValue = ''; });
  }, [dirty]);

  const set = <K extends keyof ProductForm>(key: K, value: ProductForm[K]) => {
    setForm((cur) => (cur ? { ...cur, [key]: value } : cur));
    setErrors((cur) => {
      if (!(key in cur) && !(key === 'level_from' || key === 'level_to')) return cur;
      const next = { ...cur };
      delete next[key as string];
      if (key === 'level_from' || key === 'level_to') delete next.level;
      return next;
    });
  };
  const toggleFeature = (value: string, on: boolean) => {
    if (!form) return;
    set('features', on ? [...form.features.filter((f) => f !== value), value] : form.features.filter((f) => f !== value));
  };

  const review = (event: FormEvent) => {
    event.preventDefault();
    if (!product || !form || archived || unconfirmed) return;
    setBanner(null);
    setSavedAt(null);
    const result = buildPatch(product, form);
    if (!result.ok) { setErrors(result.errors); return; }
    setErrors({});
    if (!Object.keys(result.body).length) { setBanner({ kind: 'warning', text: 'Chưa có thay đổi nào để lưu.' }); return; }
    setConfirmError(null);
    setConfirm({ body: result.body, changes: result.changes, notes: confirmNotes(product, result.body) });
  };

  const stamp = () => {
    const at = new Intl.DateTimeFormat('vi-VN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date());
    setSavedAt(at);
    return at;
  };

  /** A write whose reply was lost, once the server has been read again: was it saved? */
  const settle = (body: ProductPatchBody, live: AdminCourseProduct | null) => {
    if (live && patchApplied(body, live)) {
      install(live);
      setBanner({ kind: 'success', text: `Đã lưu khoá lúc ${stamp()} (máy chủ trả lời lỗi nhưng bản trên máy chủ đã có thay đổi).` });
    } else if (live && !isStale(product, live)) {
      install(live, true);
      setBanner({ kind: 'error', text: 'Chưa lưu được khoá. Nội dung bạn sửa vẫn còn, bấm lưu lại.' });
    } else {
      install(live);
      setBanner({ kind: 'error', text: 'Chưa lưu được khoá. Trang đã tải lại bản đang có trên máy chủ; kiểm tra rồi sửa lại nếu cần.' });
    }
  };

  const submit = async () => {
    if (!confirm || !product || busy) return;
    setBusy(true);
    setConfirmError(null);
    try {
      // Phản biện ĐK4: read again; write only if nothing moved since the form was loaded.
      let current: AdminCourseProduct | null;
      try {
        current = await fetchCourseProduct(productId);
      } catch (caught) {
        setConfirmError(`Chưa kiểm tra được bản mới nhất nên chưa lưu: ${messageOf(caught, 'lỗi không xác định')}`);
        return;
      }
      if (isStale(product, current)) {
        setConfirm(null);
        setStale(true);
        setBanner({ kind: 'error', text: STALE_TEXT });
        return;
      }
      // The counts may have moved since the form loaded (an order confirmed):
      // the feature-removal guard is checked again on the fresh row.
      const blocked = confirm.body.features ? featureRemovalBlocked(current, confirm.body.features) : null;
      if (blocked) {
        setConfirmError(blocked);
        return;
      }
      try {
        await patchCourseProduct(productId, confirm.body);
      } catch (caught) {
        if (errorCode(caught) === 'product_archived') {
          setConfirm(null);
          setBanner({ kind: 'error', text: messageOf(caught, 'Sản phẩm đã lưu trữ, không sửa được.') });
          await load();
          return;
        }
        if (isDefinitiveRefusal(caught)) {
          // 422 (value_required, CHECK) and other refusals: nothing was written;
          // the server's sentence as it is.
          setConfirmError(messageOf(caught, 'Chưa lưu được khoá.'));
          return;
        }
        // Network error or 5xx after the PATCH left: the row may already be
        // updated (the server writes before it re-reads for the reply). Read
        // what is live instead of offering a blind retry.
        console.warn('[admin-course-edit] patch outcome unknown', caught);
        setConfirm(null);
        const live = await read();
        if (live === undefined) {
          setUnconfirmed({ body: confirm.body });
          setBanner({ kind: 'error', text: UNCONFIRMED_TEXT });
        } else {
          settle(confirm.body, live);
        }
        return;
      }
      setConfirm(null);
      const fresh = await load();
      const at = stamp();
      if (fresh === undefined) {
        setUnconfirmed('saved');
        setBanner({ kind: 'warning', text: `Đã lưu khoá lúc ${at}, nhưng chưa tải lại được bản mới. Bấm Tải lại trước khi sửa tiếp.` });
      } else {
        setBanner({ kind: 'success', text: `Đã lưu khoá lúc ${at}.` });
      }
    } finally {
      setBusy(false);
    }
  };

  // The Tải lại buttons: a failed read keeps the page as it was and says so;
  // an unconfirmed write stays blocked until a read succeeds.
  const reload = async () => {
    setDiscardAsk(false);
    setBanner(null);
    setReading(true);
    const fresh = await read();
    setReading(false);
    if (fresh === undefined) {
      setBanner({
        kind: unconfirmed === 'saved' ? 'warning' : 'error',
        text: unconfirmed && unconfirmed !== 'saved' ? UNCONFIRMED_TEXT : 'Chưa tải lại được khoá. Thử lại sau ít phút.',
      });
    } else if (unconfirmed && unconfirmed !== 'saved') {
      settle(unconfirmed.body, fresh);
    } else {
      install(fresh);
    }
  };
  // With an unknown write there is nothing to ask yet: the read decides what stays.
  const askReload = () => {
    if (dirty && !unconfirmed) setDiscardAsk(true);
    else void reload();
  };

  const err = (key: string) => (errors[key] ? <span className="acd-inline-error" role="alert">{errors[key]}</span> : null);
  const readOnly = archived || busy || reading || Boolean(unconfirmed);
  const featureSet = useMemo(() => new Set(form?.features ?? []), [form]);
  // Skills already sold cannot be taken off while someone holds or is buying the course.
  const lockedFeatures = useMemo(() => {
    const busyCourse = Number(product?.open_orders ?? 0) > 0 || Number(product?.active_learners ?? 0) > 0;
    return new Set(busyCourse ? (product?.features ?? []) : []);
  }, [product]);

  if (loadError && !product) {
    return (
      <main className="cr-shell">
        <p><a href="/admin/courses">← Khoá học</a></p>
        <div className="cr-warning" role="alert">
          Chưa tải được khoá: {loadError}{' '}
          <button className="adm-btn-secondary adm-btn-sm" type="button" onClick={() => void load()}>Tải lại</button>
        </div>
      </main>
    );
  }
  if (missing) {
    return (
      <main className="cr-shell">
        <p><a href="/admin/courses">← Khoá học</a></p>
        <p className="cr-warning" role="alert">Không tìm thấy khoá này.</p>
      </main>
    );
  }
  if (!product || !form) {
    return <main className="cr-shell"><p className="cr-empty" role="status">Đang tải khoá…</p></main>;
  }

  return (
    <main className="cr-shell">
      <p><a href="/admin/courses">← Khoá học</a></p>
      <header className="cr-header">
        <div>
          <h1>{product.title}</h1>
          <p className="subtitle">
            {[KINDS[product.kind] ?? product.kind, product.slug, archived ? 'Đã lưu trữ' : statusLabel(product.status)].join(' · ')}
            {' · '}{product.open_orders} đơn đang mở · {product.active_learners} học viên đang học
          </p>
        </div>
        <div className="cr-header__actions">
          <button className="adm-btn-secondary" type="button" disabled={busy || reading} onClick={askReload}>Tải lại</button>
        </div>
      </header>

      <StatusBanner banner={banner} action={stale || unconfirmed ? (
        <button className="adm-btn-secondary adm-btn-sm" type="button" disabled={busy || reading} onClick={askReload}>Tải lại</button>
      ) : undefined} />
      {archived ? (
        <p className="cr-warning" role="status">Khoá đã lưu trữ: chỉ xem, không sửa được.</p>
      ) : null}

      <form ref={formRef} className="ck-form" aria-label="Sửa khoá" noValidate onSubmit={review}>
        <fieldset disabled={readOnly} className="ck-card">
          <legend>Thông tin khoá</legend>
          <Field label="Tên khoá">
            <input value={form.title} maxLength={LIMITS.title} name="title" onChange={(e) => set('title', e.target.value)} />
          </Field>
          {err('title')}
          <Field label="Tên ngắn" hint="Để trống thì dùng tên khoá.">
            <input value={form.short_title} maxLength={LIMITS.short_title} name="short_title" onChange={(e) => set('short_title', e.target.value)} />
          </Field>
          {err('short_title')}
          <Field label="Mô tả ngắn">
            <textarea rows={3} value={form.summary} maxLength={LIMITS.summary} name="summary" onChange={(e) => set('summary', e.target.value)} />
          </Field>
          {err('summary')}
          <Field label="Trình độ từ">
            <input value={form.level_from} maxLength={LIMITS.level} name="level_from" onChange={(e) => set('level_from', e.target.value)} />
          </Field>
          <Field label="Trình độ đến">
            <input value={form.level_to} maxLength={LIMITS.level} name="level_to" onChange={(e) => set('level_to', e.target.value)} />
          </Field>
          {err('level')}
          <p className="ck-note ck-wide">Luồng chấm: {REVIEW_MODES[product.review_mode] ?? product.review_mode}. Đường dẫn, loại khoá và luồng chấm không sửa ở trang này.</p>
        </fieldset>

        <fieldset disabled={readOnly} className="ck-card">
          <legend>Bán và hiển thị</legend>
          <Field label="Trạng thái">
            <select name="status" value={form.status} onChange={(e) => set('status', e.target.value)}>
              {STATUSES.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
            </select>
          </Field>
          {err('status')}
          <label className="ck-check ck-wide">
            <input type="checkbox" name="is_public" checked={form.is_public} onChange={(e) => set('is_public', e.target.checked)} /> Hiện trên danh mục công khai
          </label>
          <Field label="Học phí (đồng)" hint="Để trống nếu chưa có học phí.">
            <input inputMode="numeric" value={form.tuition_vnd} name="tuition_vnd" onChange={(e) => set('tuition_vnd', e.target.value)} />
          </Field>
          {err('tuition_vnd')}
          <Field label="Thời hạn (ngày)">
            <input inputMode="numeric" value={form.access_days} name="access_days" onChange={(e) => set('access_days', e.target.value)} />
          </Field>
          {err('access_days')}
          <Field label="Lượt chấm AI">
            <input inputMode="numeric" value={form.ai_credits} name="ai_credits" onChange={(e) => set('ai_credits', e.target.value)} />
          </Field>
          {err('ai_credits')}
          <Field label="Hạn dùng lượt (ngày)" hint="Để trống thì lượt dùng theo thời hạn khoá.">
            <input inputMode="numeric" value={form.credit_valid_days} name="credit_valid_days" onChange={(e) => set('credit_valid_days', e.target.value)} />
          </Field>
          {err('credit_valid_days')}
          <Field label="Thứ tự hiển thị" hint="Số nhỏ đứng trước trên danh mục.">
            <input inputMode="numeric" value={form.display_order} name="display_order" onChange={(e) => set('display_order', e.target.value)} />
          </Field>
          {err('display_order')}
          <Field label="Ngày dự kiến mở" hint="Dùng cho khoá Sắp mở.">
            <input type="date" value={form.expected_open_on} name="expected_open_on" onChange={(e) => set('expected_open_on', e.target.value)} />
          </Field>
          {err('expected_open_on')}
        </fieldset>

        <fieldset disabled={readOnly} className="ck-card">
          <legend>Kỹ năng trong khoá (tối đa {FEATURES_MAX})</legend>
          <div className="ck-features ck-wide">
            {FEATURES.map((f) => (
              <label key={f.value} className="ck-check">
                <input type="checkbox" name="features" checked={featureSet.has(f.value)}
                  disabled={lockedFeatures.has(f.value) && featureSet.has(f.value)}
                  onChange={(e) => toggleFeature(f.value, e.target.checked)} /> {f.label}
              </label>
            ))}
          </div>
          {lockedFeatures.size ? (
            <p className="ck-note ck-wide">Khoá đang có học viên hoặc đơn mở: không bỏ được kỹ năng đã bán (quyền học của họ đọc kỹ năng của khoá). Thêm kỹ năng thì áp cho mọi người ngay.</p>
          ) : null}
          {err('features')}
        </fieldset>

        {archived ? null : (
          <div className="ck-actions">
            <button className="adm-btn-primary" type="submit" disabled={busy || reading || Boolean(unconfirmed)}>Lưu thay đổi</button>
            {savedAt ? <span className="ck-note" role="status">Đã lưu lúc {savedAt}</span> : null}
          </div>
        )}
      </form>

      <Dialog
        open={Boolean(confirm)}
        title="Xác nhận sửa khoá"
        description="Thay đổi ghi thẳng vào khoá đang bán trên môi trường này."
        busy={busy}
        onClose={() => { if (!busy) setConfirm(null); }}
        actions={<>
          <button className="adm-btn-secondary" type="button" disabled={busy} onClick={() => setConfirm(null)}>Quay lại</button>
          <button className="adm-btn-primary" type="button" disabled={busy} onClick={() => void submit()}>{busy ? 'Đang lưu…' : 'Lưu'}</button>
        </>}
      >
        <ul className="ck-changes" aria-label="Thay đổi">
          {confirm?.changes.map((c) => <li key={c.field}><strong>{c.label}:</strong> {c.before || '(trống)'} → {c.after || '(trống)'}</li>)}
        </ul>
        {confirm?.notes.map((n) => (
          <p key={n.text} className={n.kind === 'warning' ? 'cr-warning' : 'ck-note'}>{n.text}</p>
        ))}
        {confirmError ? <div className="acd-inline-error" role="alert">{confirmError}</div> : null}
      </Dialog>

      <Dialog
        open={discardAsk}
        title="Tải lại khoá?"
        description="Tải lại sẽ bỏ những gì bạn vừa sửa mà chưa lưu."
        onClose={() => setDiscardAsk(false)}
        actions={<>
          <button className="adm-btn-secondary" type="button" onClick={() => void reload()}>Tải lại và bỏ thay đổi</button>
          <button className="adm-btn-primary" type="button" onClick={() => setDiscardAsk(false)}>Ở lại sửa tiếp</button>
        </>}
      />
    </main>
  );
}
