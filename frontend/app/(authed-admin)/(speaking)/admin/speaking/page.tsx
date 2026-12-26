import { isAdminFrameV2 } from '@/lib/admin-frame-redirect';
import type { Metadata } from 'next';
import { Suspense } from 'react';

import { AdminAccessGate } from '@/components/admin-access-gate';
import { ContentSkillPage } from '@/components/admin/content/content-skill-page';

export const metadata: Metadata = {
  title: 'Speaking operations · Admin',
  description: 'Điều phối kiểm định session, thư viện topic và sức khỏe hệ thống Speaking.',
  robots: { index: false, follow: false },
};

const workspaces = [
  {
    number: '01',
    eyebrow: 'Kiểm định chất lượng',
    title: 'Phiên luyện & chấm điểm',
    description: 'Tìm buổi luyện theo học viên, mode, trạng thái hoặc lỗi; nghe lại từng câu và kiểm tra feedback đã phát.',
    detail: 'Audio · Gỡ băng · Chấm lại · Tổng hợp',
    href: '/admin/speaking/sessions',
    status: 'KIỂM BÀI',
    statusClass: 'is-live',
    featured: true,
  },
  {
    number: '02',
    eyebrow: 'Thư viện nội dung',
    title: 'Chủ đề & câu hỏi',
    description: 'Quản lý topic Part 1–3, câu hỏi, cue card và luồng sinh câu hỏi trước khi nội dung đến người học.',
    detail: 'Part 1–3 · Câu hỏi · Thẻ gợi ý',
    href: '/admin/speaking/topics',
    status: 'BIÊN TẬP',
    statusClass: 'is-live',
    featured: false,
  },
  {
    number: '03',
    eyebrow: 'Sức khỏe vận hành',
    title: 'Mức dùng AI & cảnh báo',
    description: 'Theo dõi chi phí AI và mở hàng cảnh báo grading để điều tra sự cố xuyên suốt pipeline Speaking.',
    detail: 'Token · Chi phí · Lỗi chấm',
    href: '/admin/system',
    status: 'THEO DÕI',
    statusClass: 'is-live',
    featured: false,
  },
] as const;

export default function AdminSpeakingPage() {
  if (isAdminFrameV2()) {
    return (
      <aver-admin-chrome active="speaking">
        <AdminAccessGate>
          <Suspense fallback={<div className="adm-access-state adm-access-state--loading" role="status">Đang mở nội dung Speaking…</div>}>
            <ContentSkillPage skill="speaking" />
          </Suspense>
        </AdminAccessGate>
      </aver-admin-chrome>
    );
  }
  return (
    <aver-admin-chrome active="speaking">
      <AdminAccessGate>
        <main className="sph-shell">
          <header className="sph-hero">
            <div className="sph-hero__copy">
              <p className="sph-eyebrow">Speaking · Điều phối vận hành</p>
              <h1>Speaking workspace</h1>
              <p className="sph-subtitle">
                Một điểm vào để kiểm định bài nói, quản lý nguồn câu hỏi và theo dõi
                sức khỏe pipeline trước khi feedback đến học viên.
              </p>
            </div>
            <a className="sph-preview-link" href="/speaking">
              <span>Xem phía học viên</span><span aria-hidden="true">↗</span>
            </a>
          </header>

          <section className="sph-flow" aria-labelledby="speaking-flow-title">
            <div className="sph-flow__intro">
              <span className="adm-status-pill is-live">LUỒNG VẬN HÀNH</span>
              <div>
                <h2 id="speaking-flow-title">Từ tín hiệu đến hành động</h2>
                <p>Đi theo đúng luồng để phân biệt lỗi bài làm, lỗi nội dung và lỗi hệ thống.</p>
              </div>
            </div>
            <ol className="sph-flow__steps" aria-label="Quy trình vận hành Speaking">
              <li><span>1</span><strong>Kiểm session</strong><small>nghe audio và đọc feedback</small></li>
              <li><span>2</span><strong>Đối chiếu nội dung</strong><small>topic, question và cue card</small></li>
              <li><span>3</span><strong>Điều tra pipeline</strong><small>AI usage và grading alerts</small></li>
            </ol>
          </section>

          <section className="sph-workspaces" aria-labelledby="speaking-workspaces-title">
            <div className="sph-section-heading">
              <div>
                <p className="sph-eyebrow">Công cụ vận hành</p>
                <h2 id="speaking-workspaces-title">Bạn cần xử lý phần nào?</h2>
              </div>
              <p>Sessions và Topics đều chạy native; HTML cũ vẫn được giữ làm rollback trực tiếp.</p>
            </div>
            <div className="sph-grid">
              {workspaces.map((item) => (
                <a className={`sph-card${item.featured ? ' sph-card--featured' : ''}`} href={item.href} key={item.number}>
                  <div className="sph-card__topline">
                    <span className="sph-card__number" aria-hidden="true">{item.number}</span>
                    <span className={`adm-status-pill ${item.statusClass}`}>{item.status}</span>
                  </div>
                  <div className="sph-card__body">
                    <p className="sph-card__eyebrow">{item.eyebrow}</p>
                    <h3>{item.title}</h3>
                    <p>{item.description}</p>
                  </div>
                  <div className="sph-card__footer">
                    <span>{item.detail}</span><span className="sph-card__arrow" aria-hidden="true">→</span>
                  </div>
                </a>
              ))}
            </div>
          </section>
        </main>
      </AdminAccessGate>
    </aver-admin-chrome>
  );
}
