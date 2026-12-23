import type { Metadata } from 'next';

import { CuratedAvailabilityBadge } from '@/components/curated-availability-badge';
import { AdminAccessGate } from '@/components/admin-access-gate';
import {
  AdminV2Header,
  AdminV2Page,
  AdminV2Section,
  adminV2Styles,
} from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';

import styles from './admin-vocab-hub.module.css';

export const metadata: Metadata = {
  title: 'Không gian Từ vựng · Quản trị',
  description: 'Điều phối nội dung, bài luyện và tín hiệu vận hành Vocabulary.',
  robots: { index: false, follow: false },
};

const destinations = [
  { eyebrow: 'Nội dung và phân phối', title: 'Bộ từ theo lớp', description: 'Chọn hoặc thêm từ, sắp xếp bộ thẻ, phân khóa/lớp và xem kết quả học.', detail: 'Soạn bộ · Xem trước · Xuất bản · Kết quả', href: '/admin/vocab/sets', status: 'LIVE', featured: true },
  { eyebrow: 'Đơn vị học tinh chọn', title: 'Biên tập & hàng đợi duyệt', description: 'Xem trước, so sánh các phiên bản bất biến và điều phối ba cửa duyệt trước khi xuất bản.', detail: 'So sánh · Duyệt · Xuất bản · Khôi phục', href: '/admin/vocab/curated', status: 'PILOT', featured: true },
  { eyebrow: 'Kết quả học tập thí điểm', title: 'Đo lường thí điểm', description: 'Đo mức hoàn thành, kiểm tra lại ngày 7, ghi nhớ ngày 28 và phễu gợi ý từ dữ liệu chuẩn.', detail: 'Tức thì · Ngày 7 · Ngày 28', href: '/admin/vocab/pilot-metrics', status: 'PILOT', featured: true },
  { eyebrow: 'Sức khoẻ hệ thống', title: 'Thống kê Từ vựng & Flashcards', description: 'Theo dõi quy mô ngân hàng từ, cảnh báo sai lệch, cờ tính năng và sức khoẻ SRS.', detail: 'Ngân hàng · SRS · Tương tác', href: '/admin/vocab/stats', status: 'LIVE', featured: true },
  { eyebrow: 'Tín hiệu người học', title: 'Kết quả Quick-Check', description: 'Quan sát số phiên, độ chính xác và những từ dễ sai theo từng bộ.', detail: 'Lượt làm · Độ chính xác · Từ hay sai', href: '/admin/vocab/quiz-analytics', status: 'LIVE' },
  { eyebrow: 'Ngân hàng nội dung', title: 'Nội dung từ vựng', description: 'Tìm kiếm, nhập, sửa và quản lý vòng đời các thẻ từ vựng.', detail: 'Nhập · Sửa · Âm thanh · Xóa', href: '/admin/vocab/content', status: 'LIVE' },
  { eyebrow: 'Cấu trúc chương trình', title: 'Chủ đề', description: 'Quản lý chủ đề và liên kết từ vựng với ngân hàng câu hỏi.', detail: 'Chủ đề · Thẻ từ · Ngân hàng', href: '/admin/vocab/topics', status: 'LIVE' },
  { eyebrow: 'Kiểm duyệt cá nhân hoá', title: 'D1 Curation', description: 'Rà soát câu điền từ, ngữ cảnh và nguồn sinh trước khi phát hành.', detail: 'Duyệt · Sửa · Ẩn tạm', href: '/admin/vocab/d1-curation', status: 'LIVE' },
  { eyebrow: 'Chuẩn hoá ngôn ngữ', title: 'Lemma Overrides', description: 'Sửa ánh xạ từ gốc cho thành ngữ, danh từ riêng và trường hợp spaCy nhận sai.', detail: 'Tìm kiếm · Ghi đè · Đối soát', href: '/admin/vocab/lemmas', status: 'LIVE' },
  { eyebrow: 'Bài luyện D1', title: 'Kho bài tập Từ vựng', description: 'Điều phối hàng đợi bản nháp, duyệt xuất bản/từ chối và sinh hàng loạt.', detail: 'Bản nháp · Duyệt · Sinh bài', href: '/admin/vocab/exercises', status: 'LIVE' },
  { eyebrow: 'Ngân hàng kiểm tra', title: 'Bài kiểm tra Quick-Check', description: 'Quản lý câu hỏi và cấu hình bài kiểm tra theo chủ đề hoặc kỹ năng.', detail: 'Ngân hàng · Câu hỏi · Nhập dữ liệu', href: '/admin/vocab/quiz', status: 'LIVE' },
] as const;

export default function AdminVocabPage() {
  return (
    <aver-admin-chrome active="vocab">
      <AdminAccessGate>
        <AdminV2Page className="avv-shell">
          <AdminV2Header
            eyebrow="Nội dung học tập"
            title="Không gian Từ vựng"
            subtitle="Điểm vào thống nhất cho kho từ, bài luyện và các tín hiệu vận hành cần quản trị viên xử lý."
            actions={
              <a className={adminV2Styles.actionLink} href="/vocabulary/hub">
                <span>Xem phía học viên</span>
                <span aria-hidden="true">↗</span>
              </a>
            }
          />
          <AdminV2Section
            id="avv-workspaces-title"
            eyebrow="Công cụ vận hành"
            title="Chọn khu vực làm việc"
            aside={<p className={adminV2Styles.muted}>Mỗi bảng điều khiển giữ đúng một nhóm tác vụ để giảm thao tác nhầm.</p>}
          >
            <div className={cx('avv-grid', styles.grid)}>
              {destinations.map((item, index) => (
                <a
                  className={cx(
                    'avv-card',
                    'featured' in item && item.featured && 'avv-card--featured',
                    styles.card,
                    'featured' in item && item.featured && styles.cardFeatured,
                  )}
                  href={item.href}
                  key={item.href}
                >
                  <div className={styles.cardTop}>
                    <span className={styles.cardNum} aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>
                    <span
                      className={cx(
                        'adm-status-pill',
                        item.status === 'LIVE' ? 'is-live' : 'is-new',
                        adminV2Styles.pill,
                        item.status === 'LIVE' ? adminV2Styles.pillOk : adminV2Styles.pillWarn,
                      )}
                    >
                      {item.status === 'PILOT' ? <CuratedAvailabilityBadge /> : 'ĐANG CHẠY'}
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
