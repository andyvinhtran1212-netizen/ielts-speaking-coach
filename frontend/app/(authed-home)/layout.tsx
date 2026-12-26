// Route-group của trang chủ học viên (`/home`).
//
// Toàn bộ `<head>` + bootstrap nằm ở `components/authed-shell.tsx`, dùng chung
// với `(authed)`. Route-group này vẫn tách riêng vì `home.css` có LUẬT TOÀN CỤC
// (`* { box-sizing }`, `html, body`, `a`) còn `profile.css` thì KHÔNG — nạp
// home.css lên `/profile` là đổ ba luật đó lên một trang đang chạy. Nên khác
// biệt nằm ở DANH SÁCH STYLESHEET, không phải ở một bản chép layout thứ hai.
import type { ReactNode } from 'react';
import Script from 'next/script';

import { AuthedShell } from '@/components/authed-shell';

import { PrehydrateStatus } from './prehydrate-status';

export default function AuthedHomeLayout({ children }: { children: ReactNode }) {
  return (
    <AuthedShell
      // Mock hub: cùng MỘT nguồn với trang legacy (review #929).
      pageStylesheets={['/css/home.css', '/css/mock-hub.css']}
      // HOME-V2-PREHYDRATE-HINT-1: mark <html> before first paint when this
      // browser remembers learner_v2 'on' for its one signed-in account, so
      // home.css shows the waiting frame instead of the legacy tree.
      learnerV2Prehydrate
      extraScripts={
        // `speaking-debt.js` chỉ ĐỊNH NGHĨA `window.SpeakingDebt` — không tự gọi
        // API nào lúc nạp — nên nạp bằng Next Script sau hydration để nó chạy
        // cả khi route được mở bằng client navigation. `home-behavior.tsx`
        // gọi `retryAll()` sau khi home-summary trả về: practice.js chỉ nạp ở trang
        // luyện tập, nên học viên đóng tab hoàn thành rồi quay lại ĐÂY — đường về
        // bình thường sau kỳ thi — sẽ để lượt thi kẹt ở `speaking_pending` mãi mãi
        // (Codex review, PR #847).
        //
        // KHÔNG nạp `home-mock-tiles.js` ở đây, dù bản legacy có: nó TỰ CHẠY lúc
        // `DOMContentLoaded` và gọi ngay `/api/mock-exams/my-sittings` → 401 →
        // `api.js:130` đẩy sang `/login` và CẢ TRANG biến mất (cổng parity bắt
        // được ở PR #930). Logic đó đã port vào `home-behavior.tsx`.
        <>
          <Script src="/js/speaking-debt.js" strategy="afterInteractive" />
          {/* `window.showToast`: Today V2 says through it why a task did not open. */}
          <Script src="/js/toast.js" strategy="afterInteractive" />
        </>
      }
    >
      {/* HOME-PREHYDRATE-SR-STATUS-1: after the page stylesheets, so it is never
          painted unstyled; home.css keeps it display:none unless data-lv2-hint. */}
      <PrehydrateStatus />
      {children}
    </AuthedShell>
  );
}

// Per-request render for the CSP nonce (PC-J38); see components/authed-shell.tsx.
export const instant = false;
