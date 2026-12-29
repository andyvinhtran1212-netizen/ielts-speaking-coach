'use client';

// G09-T37 PR 1: Unified 4-tab content workspace for Listening, Reading,
// Writing, and Speaking under ADMIN_FRAME_V2=1 (?tab=items|programs|batches|review).
// Bulk upload controls stay hidden here; manual import routes stay reachable
// by direct URL behind HiddenImportBanner.
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';

import { AdminListeningContent } from '@/app/(authed-admin-listening)/admin/listening/admin-listening-content';
import { AdminListeningTests } from '@/app/(authed-admin-listening)/admin/listening/tests/admin-listening-tests';
import { AdminReadingContent } from '@/app/(authed-admin-reading-content)/admin/reading/content/admin-reading-content';
import { AdminSpeakingTopics } from '@/app/(authed-admin)/(speaking-topics)/admin/speaking/topics/admin-speaking-topics';
import { AdminWritingPrompts } from '@/app/(authed-admin-writing-prompts)/admin/writing/prompts/admin-writing-prompts';
import { AdminWritingTips } from '@/app/(authed-admin-writing-tips)/admin/writing/tips/admin-writing-tips';
import {
  CONTENT_SKILL_TABS,
  contentSkillHref,
  normalizeContentSkillTab,
  normalizeContentSubType,
  preserveSkillQueryExtras,
} from '@/lib/admin-content-skill-model.mjs';

import styles from './content-skill-page.module.css';

export type ContentSkill = 'listening' | 'reading' | 'writing' | 'speaking';

const SKILL_META: Record<ContentSkill, {
  title: string;
  subtitle: string;
  learnerHref: string;
  secondaryLinks: ReadonlyArray<{ label: string; href: string }>;
}> = {
  listening: {
    title: 'Nội dung Listening',
    subtitle: 'Quản lý bài nghe, đề thi Listening, trạng thái phát hành và kiểm tra chất lượng.',
    learnerHref: '/listening/tests',
    secondaryLinks: [{ label: 'Audit chất lượng', href: '/admin/listening/audit' }],
  },
  reading: {
    title: 'Nội dung Reading',
    subtitle: 'Quản lý passage L1/L2, full test L3, quyền truy cập và theo dõi phản hồi học viên.',
    learnerHref: '/reading/test',
    secondaryLinks: [{ label: 'Thống kê làm bài', href: '/admin/dashboard/reading-attempts' }],
  },
  writing: {
    title: 'Nội dung Writing',
    subtitle: 'Quản lý kho đề lẻ, đáp án hình Task 1 và thư viện mẹo viết theo từng khóa học.',
    learnerHref: '/writing/dashboard',
    secondaryLinks: [{ label: 'Mở OCR chấm bài', href: '/admin/writing/new' }],
  },
  speaking: {
    title: 'Nội dung Speaking',
    subtitle: 'Quản lý chủ đề lẻ Part 1–3, bộ câu hỏi và theo dõi chất lượng audio.',
    learnerHref: '/speaking',
    secondaryLinks: [{ label: 'Kiểm bài nói', href: '/admin/speaking/sessions' }],
  },
};

const PROGRAMS_BY_SKILL: Record<ContentSkill, ReadonlyArray<{ title: string; detail: string; href: string; cta: string; secondaryHref?: string; secondaryCta?: string }>> = {
  listening: [
    { title: 'Bài nghe luyện tập', detail: 'Kho bài nghe theo CEFR, accent và bốn dạng bài tập.', href: '/admin/listening?tab=items', cta: 'Mở danh sách bài nghe' },
    { title: 'Đề thi Cambridge & Mock', detail: 'Các bộ test bundle và đề thi ẩn/công khai.', href: '/admin/listening?tab=items&type=tests', cta: 'Mở kho đề thi' },
  ],
  reading: [
    { title: 'L1 Vocab', detail: 'Bài đọc luyện từ vựng theo chủ đề.', href: '/admin/reading?tab=items&library=l1_vocab', cta: 'Lọc L1 Vocab' },
    { title: 'L2 Skill', detail: 'Bài luyện kỹ năng đọc theo dạng câu hỏi.', href: '/admin/reading?tab=items&library=l2_skill', cta: 'Lọc L2 Skill' },
    { title: 'L3 Test', detail: 'Full test và mini test Reading có khoá và chia sẻ.', href: '/admin/reading?tab=items&library=l3_test', cta: 'Lọc L3 Test' },
  ],
  writing: [
    { title: 'Đề theo Course 1–5', detail: 'Lọc và phân bổ đề Writing theo khoá học hoặc bài chưa phân bổ.', href: '/admin/writing?tab=items', cta: 'Mở kho đề Writing' },
    { title: 'Thư viện mẹo viết', detail: 'Mẹo Task 1, Task 2 và hướng dẫn Markdown.', href: '/admin/writing?tab=items&type=tips', cta: 'Mở mẹo viết' },
    {
      title: 'Giao bài theo lớp',
      detail: 'Chuyển sang quản lý lớp để giao bài viết cho học viên.',
      href: '/admin/classes',
      cta: 'Đi tới Lớp',
      secondaryHref: '/admin/writing/assignments?view=so-giao',
      secondaryCta: 'Bài Writing đã giao: đổi hạn, xoá',
    },
  ],
  speaking: [
    { title: 'Part 1 · Interview', detail: 'Chủ đề phỏng vấn ngắn và audio mẫu.', href: '/admin/speaking?tab=items&part=1', cta: 'Mở Part 1' },
    { title: 'Part 2 · Cue card', detail: 'Chủ đề cue card và câu hỏi mở rộng đi kèm.', href: '/admin/speaking?tab=items&part=2', cta: 'Mở Part 2' },
    { title: 'Part 3 · Discussion', detail: 'Chủ đề thảo luận nâng cao theo Part 3.', href: '/admin/speaking?tab=items&part=3', cta: 'Mở Part 3' },
  ],
};

export function ContentSkillPage({ skill }: { skill: ContentSkill }) {
  const params = useSearchParams();
  const tab = normalizeContentSkillTab(params?.get('tab')) as 'items' | 'programs' | 'batches' | 'review';
  const subType = normalizeContentSubType(skill, params?.get('type'));
  const preservedQuery = preserveSkillQueryExtras(skill, params);
  const meta = SKILL_META[skill];

  return (
    <div className={styles.shell}>
      <header className={styles.header}>
        <div>
          <p className={styles.eyebrow}>Nội dung · {skill.toUpperCase()}</p>
          <h1 className={styles.title}>{meta.title}</h1>
          <p className={styles.subtitle}>{meta.subtitle}</p>
        </div>
        <div className={styles.headerActions}>
          {meta.secondaryLinks.map((item) => (
            <a className="adm-btn-secondary" href={item.href} key={item.href}>
              {item.label}
            </a>
          ))}
          <a className="adm-btn-secondary" href={meta.learnerHref} target="_blank" rel="noreferrer">
            Xem phía học viên ↗
          </a>
        </div>
      </header>

      <nav className={styles.tabs} aria-label={`Mục ${meta.title}`}>
        {CONTENT_SKILL_TABS.map((item) => {
          const active = tab === item.id;
          return (
            <Link
              key={item.id}
              href={contentSkillHref(skill, item.id as 'items' | 'programs' | 'batches' | 'review', preservedQuery)}
              aria-current={active ? 'page' : undefined}
              className={active ? `${styles.tab} ${styles.tabActive}` : styles.tab}
            >
              {item.label}
            </Link>
          );
        })}
      </nav>

      {tab === 'items' && (
        <section className={styles.panel} aria-label="Đề và bài">
          {skill === 'listening' && (
            <>
              <div className={styles.subtabs} role="navigation" aria-label="Phân loại Listening">
                <Link
                  href={contentSkillHref('listening', 'items')}
                  aria-current={subType === 'content' ? 'page' : undefined}
                  className={subType === 'content' ? `${styles.subtab} ${styles.subtabActive}` : styles.subtab}
                >
                  Bài nghe
                </Link>
                <Link
                  href={contentSkillHref('listening', 'items', { type: 'tests' })}
                  aria-current={subType === 'tests' ? 'page' : undefined}
                  className={subType === 'tests' ? `${styles.subtab} ${styles.subtabActive}` : styles.subtab}
                >
                  Đề thi Listening
                </Link>
              </div>
              {subType === 'tests' ? <AdminListeningTests embedded /> : <AdminListeningContent embedded />}
            </>
          )}

          {skill === 'reading' && <AdminReadingContent embedded hideBulkImport />}

          {skill === 'writing' && (
            <>
              <div className={styles.subtabs} role="navigation" aria-label="Phân loại Writing">
                <Link
                  href={contentSkillHref('writing', 'items')}
                  aria-current={subType === 'prompts' ? 'page' : undefined}
                  className={subType === 'prompts' ? `${styles.subtab} ${styles.subtabActive}` : styles.subtab}
                >
                  Kho đề Writing
                </Link>
                <Link
                  href={contentSkillHref('writing', 'items', { type: 'tips' })}
                  aria-current={subType === 'tips' ? 'page' : undefined}
                  className={subType === 'tips' ? `${styles.subtab} ${styles.subtabActive}` : styles.subtab}
                >
                  Mẹo viết
                </Link>
              </div>
              {subType === 'tips' ? (
                <AdminWritingTips embedded hideBulkImport secondaryCreate />
              ) : (
                <AdminWritingPrompts embedded secondaryCreate />
              )}
            </>
          )}

          {skill === 'speaking' && <AdminSpeakingTopics embedded hideBulkImport secondaryCreate />}
        </section>
      )}

      {tab === 'programs' && (
        <section className={styles.panel} aria-label="Chương trình và bộ">
          <div className={styles.grid}>
            {PROGRAMS_BY_SKILL[skill].map((card) => (
              <article className={styles.gridCard} key={card.title}>
                <h3>{card.title}</h3>
                <p>{card.detail}</p>
                <Link className={styles.cardLink} href={card.href}>
                  {card.cta} →
                </Link>
                {card.secondaryHref && card.secondaryCta && (
                  <Link className={styles.cardLink} href={card.secondaryHref}>
                    {card.secondaryCta} →
                  </Link>
                )}
              </article>
            ))}
          </div>
        </section>
      )}

      {tab === 'batches' && (
        <section className={styles.panel} aria-label="Lô nhập">
          <div className={styles.emptyCard}>
            <h2>Chưa có lô nào. Nội dung nhập bằng script trên máy chủ.</h2>
            <p>
              Nhật ký lô nhập chỉ đọc từ script backend chưa được bật trong giai đoạn này. Trang nội dung không còn
              nhập hàng loạt trực tiếp từ trình duyệt.
            </p>
          </div>
        </section>
      )}

      {tab === 'review' && (
        <section className={styles.panel} aria-label="Câu cần kiểm">
          <div className={styles.emptyCard}>
            <h2>Hàng chờ câu cần kiểm</h2>
            <p>
              Hàng chờ tổng hợp theo từng câu sẽ hiển thị khi dịch vụ rà soát nội dung được kích hoạt. Hiện có thể
              xem phản hồi trực tiếp từ học viên tại Hộp thư sự cố.
            </p>
            <div className={styles.headerActions}>
              <a className="adm-btn-secondary" href="/admin/incidents?source=feedback">
                Mở phản hồi học viên
              </a>
              {skill === 'listening' && (
                <a className="adm-btn-secondary" href="/admin/listening/audit">
                  Mở audit Listening
                </a>
              )}
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
