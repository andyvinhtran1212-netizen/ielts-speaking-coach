import { writingTopFixes } from '@/lib/writing-result-model.mjs';

type TopFix = { kind: 'mistake' | 'area'; title: string; detail: string; example?: string; count: number };

// R3 — "N việc cần sửa trước" (CM-TEXT 30/10). Band-free on purpose, so it
// also renders when the instructor hides scores.
export function WritingTopFixes({ feedbackJson, essayText, mistakesTabLabel, linkFor }: {
  feedbackJson: unknown;
  essayText?: string | null;
  mistakesTabLabel: string;
  /** Learn link of a row (RESULTSHEET-0065 FR-056); omitted → no links, the legacy list. */
  linkFor?: (fix: TopFix) => { href: string; label: string } | null;
}) {
  const fixes = writingTopFixes(feedbackJson, essayText ?? '') as TopFix[];
  if (!fixes.length) return null;
  return (
    <section id="top-fixes" className="top-fixes" aria-labelledby="top-fixes-title">
      <h2 id="top-fixes-title">{fixes.length} việc cần sửa trước</h2>
      <p className="top-fixes__hint">Ưu tiên sửa những điểm này ở bài tiếp theo. Xem chi tiết ở tab {mistakesTabLabel}.</p>
      <ol className="top-fixes__list">
        {fixes.map((fix, index) => {
          const link = linkFor ? linkFor(fix) : null;
          return (
          <li className="top-fixes__item" key={index}>
            <p className="top-fixes__kind">{fix.kind === 'mistake' ? 'Lỗi cần sửa' : 'Cần cải thiện'}</p>
            <p className="top-fixes__title">
              {fix.title}
              {fix.count > 1 ? <span className="top-fixes__count"> ({fix.count} chỗ)</span> : null}
            </p>
            {fix.detail ? <p className="top-fixes__detail">{fix.detail}</p> : null}
            {fix.example ? <p className="top-fixes__example"><q>{fix.example}</q></p> : null}
            {link ? <p className="top-fixes__learn"><a href={link.href}>{link.label}</a></p> : null}
          </li>
          );
        })}
      </ol>
    </section>
  );
}
