'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import { AdminV2Header, AdminV2Page, Notice } from '@/components/admin/v2';
import { useAdminProfile } from '@/components/admin-access-gate';
import { getAdminCohorts } from '@/lib/admin-cohorts-api';
import { getAdminThresholds } from '@/lib/admin-users-api';
import { DEFAULT_CODE_EXPIRING_DAYS, expiringDaysFromThresholds, normalizeCohortsPayload } from '@/lib/admin-users-model.mjs';

import { AdminAccessCodesPanel } from '../users/admin-access-codes-panel';
import type { AdminCohort } from '../users/admin-user-types';
import { messageOf } from '../users/admin-user-ui';

import styles from './activation-codes.module.css';

export function AdminActivationCodes() {
  const profile = useAdminProfile();
  const [cohorts, setCohorts] = useState<AdminCohort[]>([]);
  const [cohortsError, setCohortsError] = useState<string | null>(null);
  const [expiringDays, setExpiringDays] = useState<number>(DEFAULT_CODE_EXPIRING_DAYS);
  const [thresholdsFailed, setThresholdsFailed] = useState(false);
  const sequence = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++sequence.current;
    setCohortsError(null);
    const [cohortResult, thresholdResult] = await Promise.allSettled([
      getAdminCohorts({ isActive: true }),
      getAdminThresholds(),
    ]);
    if (requestId !== sequence.current) return;
    if (cohortResult.status === 'fulfilled') {
      setCohorts(normalizeCohortsPayload(cohortResult.value) as AdminCohort[]);
    } else {
      setCohorts([]);
      setCohortsError(messageOf(cohortResult.reason));
    }
    if (thresholdResult.status === 'fulfilled') {
      setExpiringDays(expiringDaysFromThresholds(thresholdResult.value));
      setThresholdsFailed(false);
    } else {
      setExpiringDays(DEFAULT_CODE_EXPIRING_DAYS);
      setThresholdsFailed(true);
    }
  }, []);

  useEffect(() => {
    setCohorts([]);
    void load();
    return () => { sequence.current += 1; };
  }, [profile.id, load]);

  return (
    <AdminV2Page>
      <AdminV2Header
        eyebrow="Quản trị tài khoản"
        title="Mã kích hoạt · sổ tra cứu"
        subtitle="Tra cứu mọi mã: chưa dùng, đã dùng (kèm người và ngày), hết hạn nhập, đã thu hồi. Mã mới được cấp từ trang của lớp."
        actions={<p className={styles.actor}><span>Admin đang thao tác</span> <strong>{profile.email || profile.id}</strong></p>}
      />
      <p className={styles.relatedLink}><a href="/admin/users">Tạo mã cho một người</a>: tìm tài khoản ở trang Người dùng, rồi bấm &quot;Tạo + gán mã&quot;.</p>
      {thresholdsFailed && <Notice kind="warning" live="status">Chưa đọc được ngưỡng cảnh báo; nhãn &quot;sắp hết hạn&quot; đang dùng mặc định {DEFAULT_CODE_EXPIRING_DAYS} ngày.</Notice>}
      <AdminAccessCodesPanel profileId={profile.id} cohorts={cohorts} cohortsError={cohortsError} expiringDays={expiringDays} />
    </AdminV2Page>
  );
}
