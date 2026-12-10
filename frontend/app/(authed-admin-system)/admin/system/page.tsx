import type { Metadata } from 'next';

import { AdminAccessGate } from '@/components/admin-access-gate';
import { redirectUnderAdminFrameV2 } from '@/lib/admin-frame-redirect';

export const metadata: Metadata = {
  title: 'Hệ thống · Admin',
  robots: { index: false, follow: false },
};

export default function AdminSystemPage() {
  redirectUnderAdminFrameV2('/admin/system');
  return (
    <aver-admin-chrome active="system">
      <AdminAccessGate>
        <main className="sys-shell">
          <header className="sys-header">
            <h1>Hệ thống</h1>
            <p className="subtitle">
              Chi phí AI và sự cố chấm bài.
            </p>
          </header>

          <section className="admin-hub-grid" aria-label="System admin sections">
            <a href="/admin/system/ai-usage" className="admin-hub-card">
              <h3>Chi phí AI</h3>
              <p className="lede">
                Theo dõi chi phí AI (Claude / Gemini / Whisper / TTS), lọc theo khoảng
                thời gian và xem chi tiết theo từng người dùng.
              </p>
              <div className="meta"><span className="adm-status-pill is-live">Đang hoạt động</span></div>
            </a>
            <a href="/admin/system/alerts" className="admin-hub-card">
              <h3>Sự cố chấm bài</h3>
              <p className="lede">
                Cảnh báo lỗi gần đây — lỗi phiên làm bài và bài chưa chấm được. Xem chi
                tiết, kiểm tra lại phiên hoặc câu trả lời.
              </p>
              <div className="meta"><span className="adm-status-pill is-live">Đang hoạt động</span></div>
            </a>
          </section>
        </main>
      </AdminAccessGate>
    </aver-admin-chrome>
  );
}
