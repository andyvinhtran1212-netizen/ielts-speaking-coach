// Khung `<head>` + bootstrap dùng chung cho MỌI route-group cần đăng nhập.
//
// VÌ SAO TÁCH RA: `(authed)` (profile) và `(authed-home)` (trang chủ) trước đây
// là hai tệp gần như trùng nhau — khác ĐÚNG danh sách stylesheet của trang và
// một thẻ script. Nợ đó đã ghi trong chính hai tệp ấy. Đến trang thứ ba
// (`/speaking`) thì chép lần nữa là sai hẳn: mỗi bài học sau này (thứ tự script
// `defer`, reporter phải đứng trước api.js, lucide đua với hydrate…) sẽ phải
// vá ở ba chỗ, và chỉ cần quên một chỗ là trang đó âm thầm khác các trang kia.
//
// VÌ SAO KHÔNG GỘP CẢ STYLESHEET VÀO MỘT DANH SÁCH CỐ ĐỊNH: `home.css` có LUẬT
// TOÀN CỤC (`* { box-sizing }`, `html, body`, `a`) còn `profile.css` và
// `speaking.css` thì KHÔNG (đếm được: 0). Nạp home.css lên `/profile` là đổ ba
// luật đó lên một trang đang chạy. Nên stylesheet-của-trang là THAM SỐ, còn
// THỨ TỰ cascade thì cố định ở đây: tokens → components → ds → <trang> →
// tailwind LAST (P0-3 C-3.4, để utilities/.hidden thắng).
//
// VÌ SAO KHÔNG DÙNG React 19 `<link precedence>` TỪ TRANG: cách đó gộp được
// triệt để hơn, nhưng nó đổi thứ tự cascade của những trang ĐANG SỐNG. Để sau,
// làm có chủ đích, có ảnh chụp so sánh.
//
// HỢP ĐỒNG: component này phải phát ra markup Y HỆT bản chép tay trước đó —
// `tests/authed-shell.test.mjs` ghim điều đó, và bản refactor đã được kiểm bằng
// cách so BYTE HTML của `/profile` và `/home` trước/sau.
import { isAdminFrameV2 } from '@/lib/admin-frame-redirect';
import { MaintenanceGate } from '@/components/maintenance-gate';
import { SessionExpiredGate } from '@/components/session-expired-gate';
import type { ReactNode } from 'react';
import { headers } from 'next/headers';
import Script from 'next/script';

import { BodyClassBridge } from '@/components/body-class-bridge';
import { NextPageViewBeacon } from '@/components/next-page-view-beacon';
import { RedirectNotice } from '@/components/redirect-notice';
import { StaffQuickSearch, type QuickSearchDoor } from '@/components/staff-quick-search';
import { SupabaseRuntimeBoundary } from '@/components/supabase-runtime-boundary';
import { AuthProvider } from '@/lib/auth/auth-provider';
// ADMINIA-0074 G09-T08: a tiny client loader; AdminFrame and its CSS load
// only in the browser and only when the flag is on.
import { AdminFrameLoader } from '@/components/admin/admin-frame-loader';
import { BOOT_FAILURE_SCRIPT } from '@/lib/boot-failure-script.mjs';
import { LV2_PREHYDRATE_SCRIPT } from '@/lib/auth/learner-v2-prehydrate-script.mjs';

type PageStylesheet =
  | string
  | {
      href: string;
      /** Prevents aver-admin-chrome from appending this stylesheet again. */
      dataAverAdminSurface?: boolean;
    };

// Bootstrap chống nháy theme (DESIGN_SYSTEM §13) — phải chạy TRƯỚC mọi
// stylesheet để `[data-theme]` có mặt trên <html> trước lượt vẽ đầu tiên.
const ANTI_FLASH = `
(function () {
  try {
    var stored = localStorage.getItem('av-theme');
    var prefersDark = window.matchMedia &&
                      window.matchMedia('(prefers-color-scheme: dark)').matches;
    var theme = (stored === 'light' || stored === 'dark')
                ? stored
                : (prefersDark ? 'dark' : 'light');
    document.documentElement.setAttribute('data-theme', theme);
  } catch (e) {
    document.documentElement.setAttribute('data-theme', 'light');
  }
})();
`.trim();

// PAGE-BOOT-FILE-FAIL-1: same tag and nonce; still two inline scripts.
const HEAD_SCRIPT = `${ANTI_FLASH}\n${BOOT_FAILURE_SCRIPT}`;

// SEC-CSP-NONCE step 1 (PC-J38): proxy.ts puts a per-request nonce in
// `x-nonce` and a Report-Only `script-src 'nonce-…' 'strict-dynamic'` on these
// routes. Reading the header renders every AuthedShell route per request, which
// is why each of their layouts exports `instant = false` (cacheComponents
// otherwise rejects request data outside <Suspense>, and a Suspense shell would
// be prerendered without the nonce). When the flag is off for this build
// (production by default; next.config.ts inlines the flag) nothing is read and
// the routes stay static.
async function requestNonce() {
  if (process.env.AVER_CSP_NONCE_REPORT_ONLY !== '1') return undefined;
  return (await headers()).get('x-nonce') ?? undefined;
}

const SUPABASE_URL = 'https://huwsmtubwulikhlmcirx.supabase.co';
const SUPABASE_ANON = 'sb_publishable_hvevBST9lgIWRd5ITHtUpA_SYjiX6Ao';

type ShellProps = {
  /**
   * `'v1'` (default): the legacy cascade above, byte for byte. `'v2'`: the
   * "Bản in" tree (UIBASE-0056 FR-002, plan 5.7.1). No legacy `<link>`, no
   * `aver-chrome.js` / `aver-admin-chrome.js`, no Lucide runtime; the meta,
   * anti-flash script, runtime boundary, body-class script and AuthProvider
   * stay, so the page still has exactly two inline scripts. The v2 layout
   * imports `styles/av2/*.css` itself and wraps its children in `.av2-root`.
   * Moving between the trees is a full reload (ChromeNavigationBridge,
   * `isV2Path`), because the two cascades must never share a document.
   */
  design?: 'v1' | 'v2';
};

type LegacyProps = {
  design?: 'v1';
  /**
   * CSS riêng của trang, chèn giữa `ds.css` và `tailwind.build.css`.
   * Nhiều tệp thì theo đúng thứ tự trang legacy nạp chúng.
   */
  pageStylesheets: PageStylesheet[];
};

type V2Props = {
  design: 'v2';
  /** The v2 tree loads no legacy stylesheet. */
  pageStylesheets?: never;
};

export async function AuthedShell({
  design = 'v1',
  pageStylesheets = [],
  extraScripts,
  utilityLayer = true,
  tailwindLayer = utilityLayer,
  chrome = 'student',
  quickSearch = chrome === 'admin' ? 'admin' : undefined,
  authGated = true,
  lucideRuntime = false,
  bodyClass = design === 'v2' ? 'av2-body' : 'av-page font-sans min-h-screen',
  learnerV2Prehydrate = false,
  children,
}: ShellProps & (LegacyProps | V2Props) & {
  /**
   * Thẻ script thêm cho riêng route-group. CHỈ dùng cho script KHÔNG tự gọi
   * API lúc nạp — một script tự-khởi-động-và-gọi-API sẽ bắn request trước khi
   * phiên sẵn sàng → 401 → `api.js:130` đẩy sang `/login` và CẢ TRANG biến
   * mất (đã xảy ra thật với `home-mock-tiles.js`, cổng parity bắt được ở PR
   * #930). Loại đó phải port vào tầng behavior, chạy sau khi xác nhận đăng nhập.
   */
  extraScripts?: ReactNode;
  /**
   * Nạp `ds.css` + `tailwind.build.css` hay không. MẶC ĐỊNH có, vì ba trang
   * port trước đều cần utilities.
   *
   * ĐẶT `false` cho trang legacy KHÔNG nạp hai tệp đó. Không phải chuyện gọn
   * gàng — lớp reset của Tailwind ĐỔI GIAO DIỆN: `h1 { font-weight: inherit }`,
   * `a { text-decoration: inherit }`, `h1,p { margin: 0 }`. Đo trên
   * `/reading/vocab`: tiêu đề thành 400 thay vì 700, link mất gạch chân, và 2
   * chỗ lề khác đi — 5 phần tử lệch tổng cộng. Không phép so DOM nào bắt được
   * vì cấu trúc y hệt, chỉ style tính ra khác (Codex nêu h1 ở #951; bốn cái
   * còn lại tìm ra khi quét toàn trang bằng `getComputedStyle`).
   */
  utilityLayer?: boolean;
  /**
   * Tailwind utilities can be retained without `ds.css` for legacy admin
   * surfaces whose measured cascade is tokens → components → page CSS →
   * Tailwind. Defaults to `utilityLayer` so every existing route is byte-stable.
   */
  tailwindLayer?: boolean;
  /** Shared coexistence chrome. Admin routes use the canonical admin component. */
  chrome?: 'student' | 'admin' | 'none';
  /**
   * Staff quick search, Ctrl/⌘K (ADMINIA-0074 FR-075, G09-T19). On by default
   * for `chrome="admin"`; teacher layouts pass `"instructor"`.
   */
  quickSearch?: QuickSearchDoor;
  /**
   * Whether the whole route requires a signed-in account. Hybrid surfaces can
   * still consume AuthProvider while leaving their public modes accessible.
   */
  authGated?: boolean;
  /**
   * Load the 402 KB DOM-mutation runtime only for remaining legacy consumers.
   * Native React trees render stable SVG and must leave this disabled.
   */
  lucideRuntime?: boolean;
  /**
   * Class gắn vào `<body>`. Mặc định giữ nguyên chuỗi cũ để ba trang đã port
   * không đổi. Trang legacy có body class KHÁC NHAU (`reading-vocab` chỉ có
   * `av-page`, `speaking` có tận sáu class) nên nó phải là tham số; ghi cứng
   * một chuỗi là ép mọi trang giống nhau bất kể bản gốc.
   */
  bodyClass?: string;
  /**
   * HOME-V2-PREHYDRATE-HINT-1: append the learner_v2 pre-hydration check to
   * the anti-flash script (same tag, same nonce; still two inline scripts).
   * Only the `/home` route group sets it; every other route's HTML is unchanged.
   */
  learnerV2Prehydrate?: boolean;
  children: ReactNode;
}) {
  const nonce = await requestNonce();
  // G09-T08 (plan 5.2): server env, read per request (these routes are
  // dynamic). On → AdminFrame draws the frame and the body class tells
  // <aver-admin-chrome> to render only its slot; off → nothing changes.
  // The class and the wrapper are applied to the props themselves so the
  // markup below (pinned by tests) is the same element tree either way.
  if (design === 'v1' && chrome === 'admin' && isAdminFrameV2()) {
    bodyClass = `${bodyClass} av-admin-frame-v2`;
    children = <AdminFrameLoader>{children}</AdminFrameLoader>;
  }
  // Each legacy element keeps its own `v1 &&` guard (no wrapping fragment), so
  // the v1 element tree and its HTML stay exactly as before (FR-003).
  const v1 = design === 'v1';
  return (
    <>
      {/* Route-scoped hint for the adaptive student chrome. Without it the
          Vocabulary target waits on a second Supabase poll and can briefly
          disagree with an authenticated native page. */}
      {authGated && <meta name="aver-auth-gated" content="1" />}
      <script
        nonce={nonce}
        dangerouslySetInnerHTML={{ __html: learnerV2Prehydrate ? `${HEAD_SCRIPT}\n${LV2_PREHYDRATE_SCRIPT}` : HEAD_SCRIPT }}
        suppressHydrationWarning
      />

      {/* Cascade của Aver Design System (tokens trước components trước CSS
          trang; Tailwind tĩnh CUỐI CÙNG để utilities/.hidden thắng — P0-3 C-3.4) */}
      {v1 && <link rel="stylesheet" href="/css/aver-design/tokens.css" />}
      {v1 && <link rel="stylesheet" href="/css/aver-design/components.css" />}
      {v1 && utilityLayer && <link rel="stylesheet" href="/css/ds.css" />}
      {v1 && pageStylesheets.map((stylesheet) => {
        const href = typeof stylesheet === 'string' ? stylesheet : stylesheet.href;
        const dataAverAdminSurface = typeof stylesheet === 'string'
          ? undefined
          : stylesheet.dataAverAdminSurface
            ? '1'
            : undefined;
        return (
          <link
            key={href}
            rel="stylesheet"
            href={href}
            data-aver-admin-surface={dataAverAdminSurface}
          />
        );
      })}
      {v1 && tailwindLayer && <link rel="stylesheet" href="/css/tailwind.build.css" />}

      {/* Next Script executes on hard load and App Router client navigation.
          Lucide is independent; auth/API globals below remain strictly
          ordered and fail closed before route-specific scripts are exposed. */}
      {v1 && lucideRuntime && <Script src="/vendor/lucide.min.js" strategy="afterInteractive" />}
      {/* U-21 — the student header must not wait for runtime-config → client →
          api.js (4–8s on slow mobile, hamburger dead meanwhile). The chrome
          renders on its own and fills the account pill once the boundary
          announces `aver:supabase-runtime-ready`. crossOrigin makes the SSR
          preload match the module fetch, so the file downloads once. */}
      {v1 && chrome === 'student' && (
        <Script type="module" src="/js/components/aver-chrome.js" strategy="afterInteractive" crossOrigin="anonymous" />
      )}
      <SupabaseRuntimeBoundary
        supabaseUrl={SUPABASE_URL}
        supabaseAnonKey={SUPABASE_ANON}
      >
        {extraScripts}
        <NextPageViewBeacon />
        {v1 && chrome === 'admin' && (
          <Script type="module" src="/js/components/aver-admin-chrome.js" strategy="afterInteractive" />
        )}
      </SupabaseRuntimeBoundary>

      {/* CSS trang / ds.css bọc luật dưới class của <body> — React KHÔNG được
          sở hữu thuộc tính của <body> (root layout mới sở hữu), nên class được
          gắn trước lượt vẽ bằng đúng kỹ thuật script nội tuyến của khối
          anti-flash (dựng ở pilot 2, review #741). Danh sách class đúng như
          trang legacy: `<body class="av-page font-sans min-h-screen">`. */}
      {/* Browsers hide `nonce` from the DOM after parsing, hence the hydration
          warning suppression (the anti-flash script above already has it). */}
      <script
        nonce={nonce}
        dangerouslySetInnerHTML={{
          __html: `document.body.className += ' ${bodyClass}';`,
        }}
        suppressHydrationWarning
      />
      <BodyClassBridge className={bodyClass} />
      {/* W-03 — fully signed-in layouts also require an ACTIVATED account,
          staff consoles included (Q-13); the provider exempts only /login
          itself. Hybrid (authGated=false) layouts keep their public modes
          reachable. */}
      <AuthProvider activationGate={authGated}>
        {children}
        {quickSearch && <StaffQuickSearch door={quickSearch} />}
        {/* G02-T11: the parent page's "đưa về trang cha" strip (`?notice=`). */}
        <RedirectNotice />
        <MaintenanceGate />
        <SessionExpiredGate />
      </AuthProvider>
    </>
  );
}
