'use client';

// Khoá học /admin/courses (mục 347 ADMIN-COURSE-PRODUCT-EDIT-1, D-367;
// ADMINIA-0074 FR-040). Lists G04 course products (`GET /admin/course-products`)
// with the server's two counts; each row opens /admin/courses/[id] to edit.
// Creating and archiving a product stay out of this page for now.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { AdminV2Header, AdminV2Page, adminV2Styles } from '@/components/admin/v2';
import { Button, Notice, PageState } from '@/components/ui';
import { cx } from '@/components/ui/cx';
import { listCourseProducts, type AdminCourseProduct } from '@/lib/admin-course-products-api';
import { productRows, statusLabel } from '@/lib/admin-course-products-model.mjs';
import { learnerErrorMessage } from '@/lib/learner-error-message.mjs';

import styles from './admin-courses.module.css';

const OPEN_LABEL = statusLabel('open');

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
    <AdminV2Page>
      <AdminV2Header
        title="Khoá học"
        subtitle="Học phí, trạng thái, thời hạn và lượt chấm AI của từng khoá. Sửa khoá chỉ áp cho đơn tạo sau khi lưu; đơn đã tạo giữ giá cũ."
      />

      <div>
        <label className={styles.check}>
          <input type="checkbox" checked={includeArchived} onChange={(e) => setIncludeArchived(e.target.checked)} />
          Hiện cả khoá đã lưu trữ
        </label>
      </div>

      {error ? (
        <Notice
          kind="error"
          action={<Button variant="secondary" onClick={() => void load(includeArchived)}>Tải lại</Button>}
        >
          Chưa tải được danh sách khoá: {error}
        </Notice>
      ) : null}
      {loading && !items ? <PageState kind="loading" title="Đang tải danh sách khoá…" /> : null}

      {items ? (
        rows.length ? (
          <div className={adminV2Styles.tableWrap} role="region" aria-label="Bảng khoá, cuộn ngang được" tabIndex={0}>
            <table className={cx(adminV2Styles.table, styles.courses)} aria-label="Danh sách khoá">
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
                    <td>
                      <span className={styles.name}><a href={`/admin/courses/${encodeURIComponent(row.id)}`}>{row.title}</a></span>
                      {row.sub ? <span className={styles.sub}>{row.sub}</span> : null}
                    </td>
                    <td>{row.kind}</td>
                    <td>
                      <span className={cx(adminV2Styles.pill, !row.archived && row.status === OPEN_LABEL && adminV2Styles.pillOk)}>
                        {row.archived ? 'Đã lưu trữ' : row.status}
                      </span>
                    </td>
                    <td>{row.isPublic ? 'Có' : 'Không'}</td>
                    <td className={styles.num}>{row.tuition}</td>
                    <td className={styles.num}>{row.days}</td>
                    <td className={styles.num}>{row.credits}</td>
                    <td className={styles.num} data-col="open-orders">{row.openOrders}</td>
                    <td className={styles.num} data-col="active-learners">{row.activeLearners}</td>
                    <td>
                      <a className={cx(adminV2Styles.actionLink, styles.edit)} href={`/admin/courses/${encodeURIComponent(row.id)}`} aria-label={`Sửa ${row.title}`}>Sửa</a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <PageState kind="empty" title="Chưa có khoá nào." />
      ) : null}
    </AdminV2Page>
  );
}
