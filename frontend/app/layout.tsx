// Root layout — deliberately minimal during coexistence (plan §4.2/ADR-004):
// no auth, no cookies/headers reads (keeps the public tree static), no
// providers until the first real migrated route needs them.
import type { Metadata } from 'next';
import { JetBrains_Mono, Lora, Plus_Jakarta_Sans } from 'next/font/google';
import { Suspense, type ReactNode } from 'react';

import { ChromeNavigationBridge } from '@/components/chrome-navigation-bridge';
import { ExamLanguageBridge } from '@/components/exam-language-bridge';
import { NextWebVitals } from '@/components/next-web-vitals';
import { API_BASE } from '@/lib/backend';
import { allowsTelemetryTarget } from '@/lib/telemetry-target.mjs';

// Thẻ chia sẻ (fan page → web). Facebook/Zalo/LinkedIn đọc og:*; thiếu
// og:image thì thẻ preview về dạng text nhỏ, CTR thấp hơn hẳn thẻ ảnh lớn.
//
// CHỈ đặt ở đây những gì đúng cho MỌI route. Ba field từng nằm ở đây —
// `og:url`, `og:title`, `og:description` — đã bị bỏ ra (review #1054 P2):
// merge metadata của Next là SHALLOW, nên một `openGraph` khai ở root sẽ được
// các segment KHÔNG tự khai openGraph kế thừa NGUYÊN KHỐI. `grammar/[category]/
// [slug]` sinh title/description riêng cho từng bài nhưng không khai openGraph
// ⇒ share một bài ngữ pháp sẽ mang og:url trang chủ và tiêu đề trang chủ, tức
// mọi bài gộp danh tính xã hội về `/`. Đúng thứ fan page đem đi share nhất.
//
// Bỏ `og:url` thay vì khai đúng từng route: không khai thì crawler dùng chính
// URL nó fetch — đúng cho mọi route mà không phải bảo trì gì. Muốn ghim
// canonical thì dùng `alternates.canonical` ở TỪNG page.
//
// og:title / og:description để Next tự dẫn từ `title` / `description` của mỗi
// page (đã kiểm bằng curl, xem phần Kiểm chứng của PR) — nhờ vậy mỗi route tự
// nói về mình, không cần page nào khai openGraph và cũng không đụng bẫy shallow.
//
// og:image KHÔNG khai ở đây: `app/opengraph-image.jpg` là file-based metadata,
// vốn có ưu tiên CAO HƠN object này và tự sinh og:image + twitter:image kèm
// width/height. Khai tay ở đây chỉ tạo hai nguồn sự thật rồi lệch nhau.
export const metadata: Metadata = {
  // metadataBase: bắt buộc để `opengraph-image.jpg` nở thành URL tuyệt đối.
  // Không có nó, Next build lỗi với đường dẫn tương đối, hoặc rơi về
  // localhost/VERCEL_URL — tức preview trên Facebook trỏ vào deployment
  // preview thay vì domain thật.
  metadataBase: new URL('https://www.averlearning.com'),
  applicationName: 'Aver Learning',
  icons: { icon: '/favicon.svg', apple: '/icons/apple-touch-icon-180-v1.png' },
  manifest: '/manifest.webmanifest',
  title: 'Aver Learning',
  description:
    '6 kỹ năng IELTS — Speaking, Writing, Reading, Listening, Grammar và Từ vựng — trên một nền tảng. Phản hồi chi tiết theo từng tiêu chí sau mỗi buổi luyện.',
  openGraph: {
    type: 'website',
    siteName: 'Aver Learning',
    locale: 'vi_VN',
  },
  twitter: {
    card: 'summary_large_image',
  },
};

// DEBT-2026-07-30-N — dấu vết release ĐI CÙNG TÀI LIỆU.
//
// `release` mà telemetry gửi lên đọc từ `/js/runtime-config.js`, tức một file
// RỜI: nếu client chạy bản cache cũ thì thẻ đó nói dối, và quy kết một-biến của
// ADR-012 mất chỗ dựa. Đợt pilot 2 gặp đúng ca này — 2 mẫu vitals mang release
// của 13 ngày trước — mà không kết luận được vì hai giả thuyết (asset bị cache
// / tab mở lâu) cùng khớp dữ liệu.
//
// Giá trị dưới đây được nướng vào CHÍNH tài liệu lúc build, nên nó luôn khớp
// deployment đã sinh ra trang. So `doc_release` (ở đây) với `release` (từ
// runtime-config) là phép thử phân biệt: khác nhau ⇒ asset rời bị cache cũ.
const DOC_RELEASE = process.env.VERCEL_GIT_COMMIT_SHA || null;

// Q-89: a local/dev/test server that resolves API_BASE to production (e.g. an
// explicit AVER_API_BASE) collects no Web Vitals instead of reporting to prod.
const VITALS_API_BASE = allowsTelemetryTarget(API_BASE, { environment: process.env.VERCEL_ENV })
  ? API_BASE
  : null;

const plusJakarta = Plus_Jakarta_Sans({
  subsets: ['latin', 'vietnamese'],
  display: 'swap',
  variable: '--font-plus-jakarta',
});
const jetBrainsMono = JetBrains_Mono({
  subsets: ['latin', 'vietnamese'],
  display: 'swap',
  preload: false,
  variable: '--font-jetbrains-mono',
});
const lora = Lora({
  subsets: ['latin', 'vietnamese'],
  display: 'swap',
  preload: false,
  variable: '--font-lora',
});

export default function RootLayout({ children }: { children: ReactNode }) {
  // suppressHydrationWarning: route-group layouts mutate <html>/<body>
  // attributes BEFORE hydration by design (anti-flash [data-theme] IIFE,
  // pre-paint legacy body classes — pilot 2 review #741). React must not
  // flag those as mismatches; it never patches attributes anyway. Standard
  // next-themes pattern.
  return (
    <html
      lang="vi"
      data-release={DOC_RELEASE ?? undefined}
      className={`${plusJakarta.variable} ${jetBrainsMono.variable} ${lora.variable}`}
      suppressHydrationWarning
    >
      <body suppressHydrationWarning>
        <NextWebVitals apiBase={VITALS_API_BASE} release={DOC_RELEASE} />
        <ChromeNavigationBridge />
        <Suspense fallback={null}><ExamLanguageBridge /></Suspense>
        {children}
      </body>
    </html>
  );
}
