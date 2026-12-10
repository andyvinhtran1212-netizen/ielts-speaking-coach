// Markup tĩnh của trang Full Tests. `<aver-chrome>` do `page.tsx` dựng;
// behavior React sở hữu filter, request và các trạng thái động bên dưới.
import Link from 'next/link';
import type { ReactNode } from 'react';

interface ReadingTestShellProps {
  children: ReactNode;
  totalCount?: number | string;
  structureCount?: string;
  durationCount?: string;
}

export function ReadingTestShell({
  children,
  totalCount = '—',
  structureCount = '—',
  durationCount = '—',
}: ReadingTestShellProps) {
  return (
    <div className="shell">
      <main className="rv-shell">
        <header className="rv-header rv-header--test">
          <div className="rv-header__copy">
            <Link className="rv-back" href="/home">← Trang chủ</Link>
            <p className="rv-kicker">READING LAB · FULL TEST</p>
            <h1>Thi thử trọn bộ, <span>làm quen áp lực phòng thi.</span></h1>
            <p className="subtitle">Mô phỏng bài Academic Reading đầy đủ với giao diện làm bài, đồng hồ, bảng câu hỏi và phần chữa bài sau khi nộp.</p>
          </div>
          <dl className="rv-header__stats" aria-label="Cấu trúc Full Test">
            <div><dt id="rv-total-count">{totalCount}</dt><dd>đề thi</dd></div>
            <div><dt id="rv-structure-count">{structureCount}</dt><dd>cấu trúc theo đề</dd></div>
            <div><dt id="rv-duration-count">{durationCount}</dt><dd>thời lượng theo đề</dd></div>
          </dl>
        </header>

        {/* Library switcher: L1 ↔ L2 ↔ L3 (Sprint 20.6 adds the Full Test entry). Changed /pages/reading-vocab.html → /reading/vocab */}
        <nav className="rv-libnav" aria-label="Reading libraries">
          <Link className="rv-libnav__link" href="/reading/vocab">Đọc theo từ vựng</Link>
          <Link className="rv-libnav__link" href="/reading/skill">Luyện theo dạng</Link>
          <a className="rv-libnav__link is-active" aria-current="page">Đề đầy đủ</a>
          <Link className="rv-libnav__link" href="/reading/mini-test">Đề ngắn</Link>
        </nav>

        {children}
      </main>
    </div>
  );
}
