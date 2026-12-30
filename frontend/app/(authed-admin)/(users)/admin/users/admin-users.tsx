'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import { useAdminProfile } from '@/components/admin-access-gate';
import { AdminV2Page } from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';
import { getAdminCohorts } from '@/lib/admin-cohorts-api';
import { normalizeCohortsPayload } from '@/lib/admin-users-model.mjs';

import type { AdminCohort } from './admin-user-types';
import { AdminUsersPanel } from './admin-users-panel';
import styles from './admin-users.module.css';
import { messageOf } from './admin-user-ui';

// ADMINIA-0074 FR-048: activation codes moved to their own ledger page,
// /admin/activation-codes; /admin/users?tab=codes redirects there (307).
export function AdminUsers({ initialUserId = '' }: { initialUserId?: string } = {}) {
  const profile = useAdminProfile();
  const [cohorts, setCohorts] = useState<AdminCohort[]>([]);
  const [cohortsError, setCohortsError] = useState<string | null>(null);
  const cohortSequence = useRef(0);

  const loadCohorts = useCallback(async () => {
    const requestId = ++cohortSequence.current;
    setCohortsError(null);
    try {
      const payload = normalizeCohortsPayload(await getAdminCohorts({ isActive: true })) as AdminCohort[];
      if (requestId === cohortSequence.current) setCohorts(payload);
    } catch (caught) {
      if (requestId === cohortSequence.current) {
        setCohorts([]);
        setCohortsError(messageOf(caught));
      }
    }
  }, []);

  useEffect(() => {
    setCohorts([]);
    void loadCohorts();
    return () => { cohortSequence.current += 1; };
  }, [profile.id, loadCohorts]);

  return (
    <AdminV2Page className={cx('au-shell', styles.shell)}>
      <header className={cx('au-header', styles.header)}>
        <div>
          <p className={cx('au-eyebrow', styles.eyebrow)}>Quản trị tài khoản</p>
          <h1>Người dùng</h1>
          <p>Quản lý tài khoản đăng nhập, phân quyền và bảo mật phiên từ cùng một nguồn dữ liệu backend.</p>
        </div>
        <div className={cx('au-header__meta', styles.headerMeta)}>
          <span>Admin đang thao tác</span>
          <strong>{profile.email || profile.id}</strong>
        </div>
      </header>

      <p className={cx('au-related-link', styles.relatedLink)}>Mã kích hoạt nằm ở trang riêng: <a href="/admin/activation-codes">Mở sổ tra cứu mã kích hoạt</a> · Hồ sơ học viên, xếp lớp và nhập CSV nằm ở trang riêng: <a href="/admin/students">Mở danh bạ học viên</a></p>

      <AdminUsersPanel profileId={profile.id} cohorts={cohorts} cohortsError={cohortsError} initialUserId={initialUserId} />
    </AdminV2Page>
  );
}
