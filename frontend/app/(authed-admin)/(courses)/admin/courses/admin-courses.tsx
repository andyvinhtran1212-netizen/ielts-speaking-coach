'use client';

// Khoá học /admin/courses (mục 347 ADMIN-COURSE-PRODUCT-EDIT-1, D-367;
// ADMINIA-0074 FR-040). Lists G04 course products (`GET /admin/course-products`)
// with the server's two counts; each row opens /admin/courses/[id] to edit.
// Creating and archiving a product stay out of this page for now.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { listCourseProducts, type AdminCourseProduct } from '@/lib/admin-course-products-api';
import { productRows } from '@/lib/admin-course-products-model.mjs';
import { learnerErrorMessage } from '@/lib/learner-error-message.mjs';

export function AdminCourses() {
  const [includeArchived, setIncludeArchived] = useState(false);
  const [items, setItems] = useState<AdminCourseProduct[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const sequence = useRef(0);

  const load = useCallback(async (archived: boolean) => {
    const seq = ++sequence.current;
    setLoading(true);
    setError(null);
    try {
      const out = await listCourseProducts(archived);
      if (seq !== sequence.current) return;
      setItems(out.items ?? []);
    } catch (caught) {
      if (seq !== sequence.current) return;
      console.warn('[admin-courses] load failed', caught);
      setError(learnerErrorMessage(caught) ?? 'Chưa tải được danh sách khoá.');
    } finally {
      if (seq === sequence.current) setLoading(false);
    }
  }, []);

  useEffect(() => { void load(includeArchived); }, [load, includeArchived]);

  const rows = useMemo(() => productRows(items), [items]);

  return (
    <main className="cr-shell">
      <header className="cr-header">
        <div>
          <h1>Khoá học</h1>
          <p className="subtitle">Học phí, trạng thái, thời hạn và lượt chấm AI của từng khoá. Sửa khoá chỉ áp cho đơn tạo sau khi lưu; đơn đã tạo giữ giá cũ.</p>
        </div>
      </header>

      <label className="ck-filter">
        <input type="checkbox" checked={includeArchived} onChange={(e) => setIncludeArchived(e.target.checked)} />{' '}
        Hiện cả khoá đã lưu trữ
      </label>

      {error ? (
        <div className="cr-warning" role="alert">
          Chưa tải được danh sách khoá: {error}{' '}
          <button className="adm-btn-secondary adm-btn-sm" type="button" onClick={() => void load(includeArchived)}>Tải lại</button>
        </div>
      ) : null}
      {loading && !items ? <p className="cr-empty" role="status">Đang tải danh sách khoá…</p> : null}

      {items ? (
        rows.length ? (
          <div className="cr-table-scroll">
            <table className="cr-table ck-table" aria-label="Danh sách khoá">
              <thead>
                <tr>
                  <th scope="col">Khoá</th>
                  <th scope="col">Loại</th>
                  <th scope="col">Trạng thái</th>
                  <th scope="col">Công khai</th>
                  <th scope="col">Học phí</th>
                  <th scope="col">Thời hạn</th>
                  <th scope="col">Lượt chấm AI</th>
                  <th scope="col">Đơn đang mở</th>
                  <th scope="col">Đang học</th>
                  <th scope="col">Sửa</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.id} data-product-id={row.id}>
                    <td><a href={`/admin/courses/${encodeURIComponent(row.id)}`}>{row.title}</a>{row.sub ? <div className="cr-sub">{row.sub}</div> : null}</td>
                    <td>{row.kind}</td>
                    <td>{row.archived ? 'Đã lưu trữ' : row.status}</td>
                    <td>{row.isPublic ? 'Có' : 'Không'}</td>
                    <td className="ck-num">{row.tuition}</td>
                    <td className="ck-num">{row.days}</td>
                    <td className="ck-num">{row.credits}</td>
                    <td className="ck-num" data-col="open-orders">{row.openOrders}</td>
                    <td className="ck-num" data-col="active-learners">{row.activeLearners}</td>
                    <td><a href={`/admin/courses/${encodeURIComponent(row.id)}`} aria-label={`Sửa ${row.title}`}>Sửa</a></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className="cr-empty">Chưa có khoá nào.</p>
      ) : null}
    </main>
  );
}
