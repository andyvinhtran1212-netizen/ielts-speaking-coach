import type { Metadata } from 'next';

import { AdminAccessGate } from '@/components/admin-access-gate';
import {
  AdminV2Header,
  AdminV2Page,
  AdminV2Section,
} from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';

import adminV2Styles from '@/components/admin/v2/admin-v2.module.css';
import styles from './admin-grammar-hub.module.css';

export const metadata: Metadata = {
  title: 'Grammar workspace · Quản trị',
  description: 'Điều phối nội dung, thống kê và gợi ý bài viết của Grammar Wiki.',
  robots: { index: false, follow: false },
};

const destinations = [
  {
    number: '01',
    eyebrow: 'Kho nội dung',
    title: 'Trình duyệt bài viết',
    description: 'Tra cứu toàn bộ bài viết, lọc theo danh mục và xem trước bản Markdown đã kết xuất.',
    detail: 'Tìm kiếm · Danh mục · Xem trước',
    href: '/admin/grammar/articles',
    status: 'CHỈ ĐỌC',
    statusClass: 'is-readonly',
    pillTone: undefined,
    featured: true,
  },
  {
    number: '02',
    eyebrow: 'Tín hiệu người học',
    title: 'Thống kê sử dụng',
    description: 'Theo dõi lượt xem, lượt lưu, nội dung nổi bật và những bài chưa có tương tác.',
    detail: 'Lượt xem · Lượt lưu · Thiếu nội dung',
    href: '/admin/grammar/analytics',
    status: 'ĐANG CHẠY',
    statusClass: 'is-live',
    pillTone: adminV2Styles.pillOk,
    featured: false,
  },
  {
    number: '03',
    eyebrow: 'Kiểm định gợi ý',
    title: 'Kiểm thử gợi ý bài viết',
    description: 'Thử lỗi ngữ pháp mẫu và kiểm tra bài viết, điểm neo cùng điểm khớp trước khi phát hành.',
    detail: 'Bài viết · Điểm neo · Điểm khớp',
    href: '/admin/grammar/recommend-test',
    status: 'ĐANG CHẠY',
    statusClass: 'is-live',
    pillTone: adminV2Styles.pillOk,
    featured: false,
  },
  {
    number: '04',
    eyebrow: 'Ngân hàng luyện tập',
    title: 'Bài luyện Ngữ pháp',
    description: 'Mở bảng điều khiển dùng chung để quản lý chủ đề, ngân hàng câu hỏi và bài luyện Ngữ pháp.',
    detail: 'Chủ đề · Ngân hàng · Câu hỏi',
    href: '/admin/vocab/topics?skill_area=grammar',
    status: 'DÙNG CHUNG',
    statusClass: 'is-new',
    pillTone: undefined,
    featured: false,
  },
  {
    number: '05',
    eyebrow: 'Chẩn đoán ngữ pháp',
    title: 'Diagnostic reports',
    description: 'Mở báo cáo từ bài nộp trong từng lớp để xem bằng chứng theo 14 năng lực và tuyến ôn ưu tiên.',
    detail: 'Bằng chứng khách quan · Không quy đổi điểm IELTS',
    href: '/admin/classes',
    status: 'THỬ NGHIỆM',
    statusClass: 'is-new',
    pillTone: adminV2Styles.pillWarn,
    featured: false,
  },
] as const;

export default function AdminGrammarPage() {
  return (
    <aver-admin-chrome active="grammar">
      <AdminAccessGate>
        <AdminV2Page className="grh-shell">
          <AdminV2Header
            eyebrow="Nội dung học tập"
            title="Grammar workspace"
            subtitle="Một điểm vào để kiểm tra kho bài viết, tín hiệu sử dụng và chất lượng gợi ý trước khi nội dung đến với học viên."
            actions={
              <a className={adminV2Styles.actionLink} href="/grammar">
                <span>Xem phía học viên</span>
                <span aria-hidden="true">↗</span>
              </a>
            }
          />

          <AdminV2Section id="grammar-publishing-title">
            <div className={cx('grh-publishing', styles.publishingBody)}>
              <div className={styles.publishingIntro}>
                <span className={cx('adm-status-pill', 'is-readonly', adminV2Styles.pill)}>FILE-BASED</span>
                <div>
                  <h2 id="grammar-publishing-title" className={styles.publishingTitle}>
                    Nguồn xuất bản nằm trong kho mã nguồn
                  </h2>
                  <p>
                    Trang quản trị này không sửa trực tiếp bài viết. Nội dung chuẩn nằm tại{' '}
                    <code className={adminV2Styles.code}>backend/content/&lt;category&gt;/&lt;slug&gt;.md</code>.
                  </p>
                </div>
              </div>
              <ol className={styles.steps} aria-label="Quy trình xuất bản Grammar">
                <li><span className={styles.stepNum}>1</span><strong>Sửa Markdown</strong><small>trong kho mã nguồn</small></li>
                <li><span className={styles.stepNum}>2</span><strong>Review &amp; commit</strong><small>kiểm siêu dữ liệu và liên kết</small></li>
                <li><span className={styles.stepNum}>3</span><strong>Auto-deploy</strong><small>phát hành qua Vercel</small></li>
              </ol>
            </div>
          </AdminV2Section>

          <AdminV2Section
            id="grammar-workspaces-title"
            eyebrow="Công cụ vận hành"
            title="Bạn muốn kiểm tra gì?"
            aside={<p className={adminV2Styles.muted}>Chọn đúng khu vực làm việc để giữ luồng thao tác gọn và có chủ đích.</p>}
          >
            <div className={cx('grh-grid', styles.grid)}>
              {destinations.map((item) => (
                <a
                  className={cx('grh-card', styles.card, item.featured && styles.cardFeatured)}
                  href={item.href}
                  key={item.number}
                >
                  <div className={styles.cardTop}>
                    <span className={styles.cardNum} aria-hidden="true">{item.number}</span>
                    <span className={cx('adm-status-pill', item.statusClass, adminV2Styles.pill, item.pillTone)}>
                      {item.status}
                    </span>
                  </div>
                  <div className={styles.cardBody}>
                    <p className={styles.cardEyebrow}>{item.eyebrow}</p>
                    <h3 className={styles.cardTitle}>{item.title}</h3>
                    <p className={styles.cardDesc}>{item.description}</p>
                  </div>
                  <div className={styles.cardFooter}>
                    <span>{item.detail}</span>
                    <span className={styles.cardArrow} aria-hidden="true">→</span>
                  </div>
                </a>
              ))}
            </div>
          </AdminV2Section>
        </AdminV2Page>
      </AdminAccessGate>
    </aver-admin-chrome>
  );
}
