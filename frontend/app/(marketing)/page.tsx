// `/` — the public home page (PUBLICSITE-0059 G05-T03, FR-001..004; tờ
// TrangChuCongKhai.dc.html màn 1–3).
//
// - Server Component on PublicShell. Only the small client parts are client:
//   the session-aware frame and hero buttons, the FAQ, the band picker.
// - Six-course index and tuition table come from `GET /api/courses` and show
//   only while the build flag AVER_PUBLIC_COMMERCE is on (FR-029). A field with
//   no value is left out, never printed as 0 or as an empty cell.
// - Library counts and the sample come from the Library API; no number is
//   typed here. The testimonials block of the sheet (mục 4) is not drawn (no data
//   source yet, tasks.md T03 "Không làm"), so the sections after it number on.
// - The free-trial entry (G05-T21) is not wired: the secondary hero button is
//   the Library reading ("Đọc thử Thư viện miễn phí", FR-021 state (c)).
import type { Metadata } from 'next';
import { connection } from 'next/server';
import { Suspense, type ReactNode } from 'react';

import { Button } from '@/components/ui';
import { PUBLIC_HREF } from '@/components/ui/shell/public-links';
import { getCatalog } from '@/lib/commerce-api';
import type { CourseItem } from '@/lib/commerce-types';
import { homeCourseView, homeFaqs, sampleBands } from '@/lib/home-content.mjs';
import { getLibrarySummary } from '@/lib/home-data';
import { filledShelves, LIBRARY_SHELVES, shelvesWithCounts, type LibraryShelf } from '@/lib/library-shelves.mjs';
import { coursesHref, publicCommerceEnabled } from '@/lib/public-commerce.mjs';
import { routeFor } from '@/lib/route-registry.mjs';
import { getSiteInfo } from '@/lib/site-info';

import { HomeBandPicker } from './home-band-picker';
import { getHomeSample } from './home-sample';
import { HomeFaq } from './home-faq';
import { SiteOperatorFooterSlot } from '@/components/ui/shell/site-operator-footer-slot';
import { HomeFrame } from './home-frame';
import { HomeHeroActions } from './home-hero-actions';
import styles from './home.module.css';

export function generateMetadata(): Metadata {
  const commerce = publicCommerceEnabled();
  return {
    title: 'Aver Learning — Học tiếng Anh và IELTS theo từng kỹ năng',
    description: commerce
      ? 'Sáu khoá online dự kiến, mỗi khoá một kỹ năng: video bài giảng, bài đọc biên soạn kỹ và bài tập. Bài viết và bài nói được AI chấm, mỗi nhận xét trích đúng câu trong bài của bạn.'
      : 'Học tiếng Anh và IELTS theo từng kỹ năng: thư viện bài mẫu, ngữ pháp và từ vựng miễn phí, kèm luyện viết và nói có AI chấm theo bốn tiêu chí.',
    alternates: { canonical: '/' },
  };
}

/** Section ids and headings; numbers follow what is on the page, so they stay consecutive. */
function sectionsFor(commerce: boolean) {
  return [
    ...(commerce ? [{ id: 'lotrinh', title: 'Sáu khoá kỹ năng', short: 'Sáu khoá kỹ năng' }] : []),
    { id: 'baihoc', title: 'Một bài học trông như thế nào', short: 'Một bài học' },
    { id: 'thuvien', title: 'Thư viện miễn phí', short: 'Thư viện miễn phí' },
    ...(commerce ? [{ id: 'dangky', title: 'Cách đăng ký', short: 'Cách đăng ký' }] : []),
    { id: 'hoi', title: 'Câu hỏi thường gặp', short: 'Câu hỏi thường gặp' },
  ] as const;
}
type SectionId = ReturnType<typeof sectionsFor>[number]['id'];

function SectionHead({ id, sub, sections }: { id: SectionId; sub?: string; sections: ReturnType<typeof sectionsFor> }) {
  const num = sections.findIndex((s) => s.id === id) + 1;
  const title = sections.find((s) => s.id === id)?.title ?? '';
  return (
    <div className={styles.head}>
      <h2 id={`h-${id}`}><span className={styles.num}>{num} </span>{title}</h2>
      {sub ? <p className={styles.sub}>{sub}</p> : null}
    </div>
  );
}

function Section({ id, sub, sections, children }: { id: SectionId; sub?: string; sections: ReturnType<typeof sectionsFor>; children: ReactNode }) {
  return (
    <section id={`p-${id}`} aria-labelledby={`h-${id}`} className={styles.section}>
      <SectionHead id={id} sub={sub} sections={sections} />
      {children}
    </section>
  );
}

/** Hình 1: the sentence diagram, drawn here (no image). Colours from the palette variables, so it follows light/dark. */
function SentenceDiagram() {
  const label = { fontFamily: 'var(--av2-font-sans)', fontSize: 11, letterSpacing: 1 } as const;
  const serif = { fontFamily: 'var(--av2-font-serif)' } as const;
  return (
    <svg
      viewBox="0 0 420 300"
      role="img"
      aria-label="Sơ đồ câu: câu học viên viết có lỗi ở động từ make, bên dưới là câu đã sửa tách thành chủ ngữ, động từ, tân ngữ và bổ ngữ"
      className={styles.diagramSvg}
    >
      <text x="20" y="22" style={label} fill="var(--av2-muted)">CÂU BẠN VIẾT</text>
      <text x="20" y="54" style={{ ...serif, fontSize: 21 }} fill="var(--av2-ink)" lang="en">
        Technology <tspan fill="var(--av2-mark)" fontWeight="600" textDecoration="underline">make</tspan>
        <tspan dy="-9" dx="2" style={{ fontFamily: 'var(--av2-font-sans)', fontSize: 12 }} fontWeight="600" fill="var(--av2-mark)">1</tspan>
        <tspan dy="9"> some jobs disappear.</tspan>
      </text>
      <line x1="20" y1="84" x2="400" y2="84" stroke="var(--av2-rule)" strokeWidth="1" />
      <text x="20" y="110" style={label} fill="var(--av2-muted)">CÂU ĐÃ SỬA · MỖI PHẦN MỘT VAI</text>
      <text x="76" y="150" textAnchor="middle" style={label} fill="var(--av2-muted)">CHỦ NGỮ</text>
      <text x="182" y="150" textAnchor="middle" style={label} fill="var(--av2-accent)">ĐỘNG TỪ</text>
      <text x="268" y="150" textAnchor="middle" style={label} fill="var(--av2-muted)">TÂN NGỮ</text>
      <text x="356" y="150" textAnchor="middle" style={label} fill="var(--av2-muted)">BỔ NGỮ</text>
      <line x1="20" y1="196" x2="400" y2="196" stroke="var(--av2-ink)" strokeWidth="1.4" />
      <line x1="136" y1="164" x2="136" y2="216" stroke="var(--av2-ink)" strokeWidth="1.4" />
      <line x1="228" y1="170" x2="228" y2="196" stroke="var(--av2-ink)" strokeWidth="1.4" />
      <line x1="300" y1="170" x2="312" y2="196" stroke="var(--av2-ink)" strokeWidth="1.4" />
      <text x="76" y="187" textAnchor="middle" style={{ ...serif, fontSize: 19 }} fill="var(--av2-ink)" lang="en">Technology</text>
      <text x="182" y="187" textAnchor="middle" style={{ ...serif, fontSize: 19 }} fontWeight="600" fill="var(--av2-accent)" lang="en">makes</text>
      <text x="266" y="187" textAnchor="middle" style={{ ...serif, fontSize: 19 }} fill="var(--av2-ink)" lang="en">jobs</text>
      <text x="358" y="187" textAnchor="middle" style={{ ...serif, fontSize: 19 }} fill="var(--av2-ink)" lang="en">disappear</text>
      <line x1="246" y1="196" x2="262" y2="226" stroke="var(--av2-ink)" strokeWidth="1.1" />
      <text x="268" y="232" style={{ ...serif, fontSize: 16, fontStyle: 'italic' }} fill="var(--av2-muted)" lang="en">some</text>
      <text x="20" y="272" style={{ fontFamily: 'var(--av2-font-sans)', fontSize: 13 }} fill="var(--av2-ink)">
        <tspan fontWeight="600" fill="var(--av2-mark)">1</tspan>  Chủ ngữ số ít nên động từ thêm -s: <tspan fontWeight="600">makes</tspan>.
      </text>
      <text x="20" y="290" style={{ fontFamily: 'var(--av2-font-sans)', fontSize: 12 }} fill="var(--av2-muted)">Vạch dọc: chủ ngữ | vị ngữ · vạch xiên: trước bổ ngữ</text>
    </svg>
  );
}

const LESSON_PARTS = [
  { title: 'Video bài giảng', text: 'Giảng ngắn, có phụ đề, xem lại được trong thời hạn khoá.' },
  { title: 'Bài đọc', text: 'Phần giải thích viết thành bài, có ví dụ; đọc lại thay cho tua video.' },
  { title: 'Bài tập', text: 'Câu hỏi tự chấm ngay, có lời giải vì sao đúng, vì sao sai.' },
  { title: 'Chấm AI có dẫn chứng', text: 'Bài viết, bài nói được chấm theo tiêu chí IELTS; mỗi nhận xét trích đúng câu trong bài.' },
] as const;

const REVIEW_NOTES = [
  { crit: 'Grammatical Range and Accuracy', quote: 'Technology make', fix: 'makes', why: 'Chủ ngữ số ít, động từ cần thêm -s.' },
  { crit: 'Grammatical Range and Accuracy', quote: 'it also create', fix: 'creates', why: 'Cùng lỗi ở câu trước; xem lại hoà hợp chủ–vị trong cả bài.' },
  { crit: 'Lexical Resource', quote: 'sell things', fix: 'sell design services', why: 'Từ chung chung; nói rõ đó là việc gì để ví dụ có sức nặng.' },
  { crit: 'Grammatical Range and Accuracy', quote: 'other country', fix: 'other countries', why: 'Sau other dùng danh từ số nhiều.' },
] as const;

function LessonSection({ sections }: { sections: ReturnType<typeof sectionsFor> }) {
  return (
    <Section id="baihoc" sections={sections}>
      <p className={styles.lead}>Mỗi bài học gồm bốn phần, làm theo thứ tự trên cùng một trang.</p>
      <div className={styles.lessonGrid}>
        <ol className={styles.parts}>
          {LESSON_PARTS.map((part, i) => (
            <li key={part.title}>
              <span className={styles.partNo} aria-hidden="true">{i + 1}</span>
              <span>
                <strong>{part.title}</strong>
                <span className={styles.partText}>{part.text}</span>
              </span>
            </li>
          ))}
        </ol>
        <div className={styles.mock} role="group" aria-label="Ví dụ minh hoạ trang bài học">
          <p className={styles.eyebrow}>Mảnh giao diện · trang bài học</p>
          <p className={styles.mockTitle}>Chủ ngữ số ít và động từ thêm -s</p>
          <div className={styles.video}><span aria-hidden="true" className={styles.play} />Video bài giảng · có phụ đề</div>
          <p className={styles.eyebrow}>Bài đọc</p>
          <p>
            Chủ ngữ số ít đi với động từ thêm <em>-s</em> ở thì hiện tại đơn. Lỗi này hay xuất hiện khi chủ ngữ là danh từ
            không đếm được, như <em lang="en">technology</em> hay <em lang="en">information</em>.
          </p>
          <p className={styles.mockRow}><strong>Bài tập</strong> · tự chấm, không tốn lượt AI</p>
          <p className={styles.mockRow}><strong>Viết đoạn ngắn</strong> · AI chấm, dùng 1 lượt</p>
        </div>
      </div>
      <div className={styles.review}>
        <div className={styles.reviewHead}>
          <p className={styles.eyebrow}>Mảnh giao diện · phiếu nhận xét Writing Task 2 · trích đoạn</p>
          <p className={styles.muted}>Ví dụ minh hoạ, không phải bài của học viên</p>
        </div>
        <div className={styles.reviewBody}>
          <div>
            <p className={styles.eyebrow}>Đoạn thân bài 1 · bài bạn nộp</p>
            <p lang="en" className={styles.essayExcerpt}>
              Technology <mark>make</mark><sup>1</sup> some jobs disappear, but it also <mark>create</mark><sup>2</sup> many new
              jobs. For example, young people can sell <mark>things</mark><sup>3</sup> on the internet to customers in{' '}
              <mark>other country</mark><sup>4</sup>. This was not possible in the past.
            </p>
          </div>
          <aside aria-label="Chú thích bên lề">
            <p className={styles.eyebrow}>Chú thích bên lề</p>
            <ol className={styles.notes}>
              {REVIEW_NOTES.map((n, i) => (
                <li key={n.quote}>
                  <span className={styles.noteNo} aria-hidden="true">{i + 1}</span>
                  <span>
                    <span className={styles.noteCrit}>{n.crit}</span>
                    <span><q lang="en">{n.quote}</q> → <strong lang="en">{n.fix}</strong></span>
                    <span className={styles.partText}>{n.why}</span>
                  </span>
                </li>
              ))}
            </ol>
          </aside>
        </div>
        <p className={styles.muted}>
          Mỗi nhận xét trích đúng chữ trong bài, ghi tiêu chí chấm và cách sửa. Bạn đối chiếu được từng chỗ, không phải đoán vì sao bị trừ điểm.
        </p>
      </div>
    </Section>
  );
}

/** The catalogue, or null when it could not be read (the callers say so in words). */
async function readCourses(): Promise<CourseItem[] | null> {
  try {
    return (await getCatalog()).items ?? [];
  } catch (error) {
    console.error('[home] /api/courses failed', error);
    return null;
  }
}

function CourseCard({ item }: { item: CourseItem }) {
  const c = homeCourseView(item);
  const meta = [c.lessons, c.tuition ? `học phí ${c.tuition}` : null, c.expectedOpen ? `dự kiến mở ${c.expectedOpen}` : null].filter(Boolean).join(' · ');
  return (
    <li className={styles.courseCard}>
      <p className={styles.courseName}>{c.name}</p>
      {c.summary ? <p className={styles.courseText}>{c.summary}</p> : null}
      {meta ? <p className={styles.courseMeta}>{meta}</p> : null}
      {c.notOpen ? <p className={styles.courseState}>{c.notOpen}</p> : null}
      {c.notOpen ? <p className={styles.courseMeta}>Học phí công bố khi mở đăng ký.</p> : null}
    </li>
  );
}

async function CourseIndex() {
  await connection();
  const items = await readCourses();
  if (items === null) return <p className={styles.muted}>Danh sách khoá học tạm thời chưa tải được. Bạn tải lại trang sau ít phút nhé.</p>;
  if (items.length === 0) return null;
  return (
    <ul className={styles.courseGrid} aria-label="Các khoá kỹ năng dự kiến">
      {items.map((item) => <CourseCard key={item.slug} item={item} />)}
    </ul>
  );
}

async function TuitionTable() {
  await connection();
  const items = await readCourses();
  if (items === null) return <p className={styles.muted}>Bảng học phí tạm thời chưa tải được. Bạn tải lại trang sau ít phút nhé.</p>;
  if (items.length === 0) return null;
  const empty = <span className={styles.muted}>Chưa công bố</span>;
  return (
    <div className={styles.table} role="table" aria-label="Học phí và quyền lợi từng khoá">
      <p className={styles.eyebrow}>Học phí và quyền lợi từng khoá · dự kiến</p>
      <div role="row" className={`${styles.row} ${styles.rowHead}`}>
        {['Khoá', 'Trình độ phù hợp', 'Học phí', 'Thời hạn truy cập', 'Lượt chấm AI', 'Trang khoá'].map((h) => (
          <span key={h} role="columnheader">{h}</span>
        ))}
      </div>
      {items.map((item) => {
        const c = homeCourseView(item);
        const courseUrl = coursesHref(c.slug);
        return (
          <div role="row" className={styles.row} key={item.slug}>
            <span role="rowheader" className={styles.rowName}>{c.name}</span>
            <span role="cell" data-label="Trình độ phù hợp">{c.level ?? empty}</span>
            <span role="cell" data-label="Học phí">{c.tuition ?? (c.notOpen ? `${c.notOpen}${c.expectedOpen ? ` · dự kiến ${c.expectedOpen}` : ''}` : empty)}</span>
            <span role="cell" data-label="Thời hạn truy cập">{c.access ?? empty}</span>
            <span role="cell" data-label="Lượt chấm AI">{c.credits ?? empty}</span>
            <span role="cell">{courseUrl ? <a href={courseUrl}>Xem khoá</a> : null}</span>
          </div>
        );
      })}
    </div>
  );
}

async function ConfirmNote() {
  await connection();
  const sla = (await getSiteInfo()).enroll.confirm_sla;
  return <>{sla ? ` Thời gian xác nhận: ${sla}.` : ''}</>;
}

function CoursesSection({ sections }: { sections: ReturnType<typeof sectionsFor> }) {
  const catalogHref = coursesHref(undefined);
  return (
    <Section id="lotrinh" sections={sections} sub="Dự kiến · mỗi khoá có học phí, thời hạn truy cập và lượt chấm AI riêng">
      <p className={styles.lead}>
        Mỗi khoá dạy một kỹ năng, cùng một cách giảng và cùng hệ thuật ngữ. Các khoá độc lập với nhau: bạn đăng ký khoá mình cần,
        học riêng hay song song đều được.
      </p>
      <figure className={styles.figure}>
        <Suspense fallback={null}><CourseIndex /></Suspense>
        <figcaption><strong>Hình 2.</strong> Các khoá online dự kiến, không có thứ tự bắt buộc.</figcaption>
      </figure>
      {catalogHref ? (
        <p className={styles.after}>
          <Button href={catalogHref} variant="secondary">Xem danh mục khoá</Button>
          <span className={styles.muted}>Mỗi khoá có trang riêng: nội dung từng bài, học phí, thời hạn, lượt chấm AI.</span>
        </p>
      ) : null}
    </Section>
  );
}

function RegisterSection({ sections }: { sections: ReturnType<typeof sectionsFor> }) {
  const steps = [
    { title: 'Chọn khoá', text: 'Trang khoá ghi học phí, thời hạn truy cập và số lượt chấm AI trước khi bạn đăng ký.' },
    { title: 'Chuyển khoản', text: 'Đăng nhập để tạo đơn, rồi quét mã VietQR. Nội dung chuyển khoản có sẵn mã đơn, bạn không phải gõ.' },
  ];
  return (
    <Section id="dangky" sections={sections}>
      <p className={styles.lead}>
        Đăng ký theo từng khoá kỹ năng. Mỗi khoá kèm một thời hạn truy cập và một số lượt chấm AI. Thanh toán bằng chuyển khoản
        ngân hàng qua mã VietQR.
      </p>
      <ol className={styles.steps}>
        {steps.map((s, i) => (
          <li key={s.title}>
            <span className={styles.partNo} aria-hidden="true">{i + 1}</span>
            <span><strong>{s.title}</strong><span className={styles.partText}>{s.text}</span></span>
          </li>
        ))}
        <li>
          <span className={styles.partNo} aria-hidden="true">3</span>
          <span>
            <strong>Được mở khoá sau khi xác nhận</strong>
            <span className={styles.partText}>
              Chúng tôi đối chiếu khoản chuyển rồi mở khoá, báo cho bạn qua email.
              <Suspense fallback={null}><ConfirmNote /></Suspense>
            </span>
          </span>
        </li>
      </ol>
      <Suspense fallback={null}><TuitionTable /></Suspense>
    </Section>
  );
}

function ActivationRow() {
  return (
    <div className={styles.activation}>
      <span className={styles.activationTitle}>Bạn có mã kích hoạt từ lớp?</span>
      <span>
        Học viên lớp offline nhập mã giáo viên hoặc admin cấp để vào khoá của lớp (Course 1–5) và làm bài tập về nhà. Khoá của lớp không đăng ký trên web.
      </span>
      <Button href={PUBLIC_HREF.login} variant="secondary">Nhập mã kích hoạt</Button>
    </div>
  );
}

function isLive(href: string): boolean {
  return routeFor(href)?.status === 'live';
}

async function LibraryBody() {
  await connection();
  const [summary, sample] = await Promise.all([getLibrarySummary(), getHomeSample()]);
  return <LibraryShelves shelves={filledShelves(LIBRARY_SHELVES, summary)} summary={summary} sample={sample} />;
}

function LibraryShelves({ shelves, summary, sample }: { shelves: readonly LibraryShelf[]; summary: Awaited<ReturnType<typeof getLibrarySummary>>; sample: Awaited<ReturnType<typeof getHomeSample>> }) {
  const rows = shelvesWithCounts(shelves, summary);
  const bands = sampleBands(sample);
  const detailHref = sample ? `/library/writing-samples/${sample.slug}` : null;
  return (
    <>
      {rows.length > 0 ? (
        <ul className={styles.shelves}>
          {rows.map(({ shelf, countText }) => (
            <li key={shelf.id}>
              <a href={isLive(shelf.href) ? shelf.href : PUBLIC_HREF.library} className={styles.shelf}>
                <span className={styles.shelfName}>{shelf.title}</span>
                <span className={styles.shelfText}>{shelf.description}</span>
                {countText ? <span className={styles.shelfCount}>{countText}</span> : null}
                <span className={styles.shelfGo}>Vào kệ</span>
              </a>
            </li>
          ))}
        </ul>
      ) : (
        <p className={styles.muted}>Thư viện chưa có bài nào.</p>
      )}
      {bands && sample ? (
        <HomeBandPicker prompt={sample.prompt_text} bands={bands} detailHref={detailHref && isLive(detailHref) ? detailHref : null} />
      ) : null}
    </>
  );
}

function LibrarySection({ commerce, sections }: { commerce: boolean; sections: ReturnType<typeof sectionsFor> }) {
  return (
    <Section id="thuvien" sections={sections} sub="Không cần tài khoản">
      <p className={styles.lead}>
        Đọc và xem miễn phí. Muốn nộp bài để AI chấm thì cần {commerce ? 'đăng ký một khoá' : 'có khoá học'}.
      </p>
      {/* While the Library reads load: only the shelves that are never empty, so no row appears and then goes. */}
      <Suspense fallback={<LibraryShelves shelves={LIBRARY_SHELVES.filter((shelf) => shelf.shipped)} summary={null} sample={null} />}>
        <LibraryBody />
      </Suspense>
    </Section>
  );
}

function summaryTotal(entry: Record<string, unknown> | null | undefined): number | null {
  return typeof entry?.total === 'number' ? entry.total : null;
}

async function FaqBody({ commerce }: { commerce: boolean }) {
  await connection();
  const summary = await getLibrarySummary();
  return (
    <HomeFaq
      items={homeFaqs({
        commerce,
        writingSamples: summaryTotal(summary?.writing_samples),
        writingGuides: summaryTotal(summary?.writing_guides),
        speakingTotal: summaryTotal(summary?.speaking),
      })}
    />
  );
}

function FaqSection({ commerce, sections }: { commerce: boolean; sections: ReturnType<typeof sectionsFor> }) {
  return (
    <Section id="hoi" sections={sections}>
      <Suspense fallback={<HomeFaq items={homeFaqs({ commerce })} />}>
        <FaqBody commerce={commerce} />
      </Suspense>
    </Section>
  );
}

export default function HomePage() {
  const commerce = publicCommerceEnabled();
  const sections = sectionsFor(commerce);
  const coursesTarget = coursesHref(undefined);
  return (
    <HomeFrame operatorSlot={<Suspense fallback={null}><SiteOperatorFooterSlot /></Suspense>}>
      <div className={styles.page}>
        <section aria-labelledby="p-hero" className={styles.hero}>
          <div>
            <p className={styles.eyebrow}>{commerce ? 'Tiếng Anh và IELTS · sáu khoá kỹ năng' : 'Tiếng Anh và IELTS · Học theo từng kỹ năng'}</p>
            <h1 id="p-hero" className={styles.title}>Học tiếng Anh và IELTS theo từng kỹ năng, chữa bài có dẫn chứng.</h1>
            <p className={styles.heroText}>
              {commerce
                ? 'Sáu khoá online dự kiến, mỗi khoá một kỹ năng: Grammar, Listening, Reading, Writing, Speaking và Vocabulary Skills + Ideas. Bạn đăng ký khoá mình cần. '
                : 'Luyện tập theo từng kỹ năng: Grammar, Listening, Reading, Writing, Speaking và từ vựng theo chủ đề. '}
              Mỗi bài học có video bài giảng, bài đọc biên soạn kỹ và bài tập. Bài viết và bài nói được AI chấm;
              nhận xét nào cũng trích đúng câu trong bài của bạn và nói cách sửa. Dành cho người đi làm, học theo nhịp của mình.
            </p>
            <div className={styles.heroActions}>
              <HomeHeroActions coursesHref={coursesTarget} secondaryHref={PUBLIC_HREF.library} secondaryLabel="Đọc thử Thư viện miễn phí" />
            </div>
            <p className={styles.muted}>Thư viện mở cho mọi người, không cần tài khoản.</p>
          </div>
          <figure className={styles.figure}>
            <div className={styles.diagram}><SentenceDiagram /></div>
            <figcaption>
              <strong>Hình 1.</strong> Một nhận xét chấm bài: chỉ đúng chữ sai, rồi cho thấy câu đúng được dựng thế nào. Nguồn: Aver Learning biên soạn.
            </figcaption>
          </figure>
        </section>

        <nav aria-label="Trên trang này" className={styles.toc}>
          <span className={styles.eyebrow}>Trên trang này</span>
          {sections.map((s, i) => <a key={s.id} href={`#p-${s.id}`}>{i + 1} {s.short}</a>)}
        </nav>

        {commerce ? <CoursesSection sections={sections} /> : null}
        <LessonSection sections={sections} />
        <LibrarySection commerce={commerce} sections={sections} />
        {commerce ? <RegisterSection sections={sections} /> : null}
        <ActivationRow />
        <FaqSection commerce={commerce} sections={sections} />
      </div>
    </HomeFrame>
  );
}
