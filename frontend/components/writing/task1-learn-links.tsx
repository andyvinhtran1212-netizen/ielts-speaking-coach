// Shared Task 1 Academic grammar links (WR-T1-MAP-WIKI-1; mục 157 · D-465).
// Pure inline row opening the three Task 1 articles in a new tab.
export const TASK1_LEARN_LABEL = '📘 Ngôn ngữ cho Task 1';

export const TASK1_LEARN_LINKS = [
  { href: '/grammar/grammar-for-writing/grammar-in-task1', label: 'Grammar in Task 1' },
  { href: '/grammar/grammar-for-writing/task1-trend-grammar', label: 'Mô tả xu hướng' },
  { href: '/grammar/grammar-for-writing/task1-map-grammar', label: 'Mô tả bản đồ' },
] as const;

export function Task1LearnLinks({ className }: { className?: string }) {
  return (
    <nav className={className} aria-label="Ngôn ngữ cho Task 1">
      <span>{TASK1_LEARN_LABEL}: </span>
      {TASK1_LEARN_LINKS.map((link, index) => (
        <span key={link.href}>
          {index > 0 ? ' · ' : null}
          <a href={link.href} target="_blank" rel="noopener noreferrer">
            {link.label}
          </a>
        </span>
      ))}
    </nav>
  );
}
