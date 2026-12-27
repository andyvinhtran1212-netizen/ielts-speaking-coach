'use client';

// The feedback of the v2 Writing sheet (KetQuaWriting): criteria, the fixes to
// make first, the annotated essay and the longer analysis.
import { useEffect, useMemo, useState, type ReactNode } from 'react';

import page from '@/components/learner/learner-page.module.css';
import sheet from '@/components/learner/learner-result.module.css';
import { ReviewVocabSaveButton } from '@/components/review-vocab-save';
import { AnnotatedText, type AnnotatedSegment, type AnnotationMark, type AnnotationNote } from '@/components/ui/annotated-text';
import { formatBand, isValidBand } from '@/components/ui/band-score';
import { fixLink } from '@/lib/fix-link-model.mjs';
import { useReviewVocabBank } from '@/lib/use-review-vocab-bank';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';
import { writingTopFixes, writingUpgradeSaveRows } from '@/lib/writing-result-model.mjs';

import styles from './writing-result-v2.module.css';

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');

export function mistakesOf(feedbackJson: any): any[] {
  return Array.isArray(feedbackJson?.mistakeAnalysis)
    ? feedbackJson.mistakeAnalysis.filter((item: unknown) => item && typeof item === 'object')
    : [];
}

function isEmpty(value: unknown): boolean {
  if (value == null) return true;
  if (typeof value === 'string') return !value.trim();
  return typeof value === 'object' && Object.keys(value as object).length === 0;
}

// Two empty lists are no "Điều cần nhớ" (mục 287).
function takeawaysEmpty(value: any): boolean {
  return isEmpty(value) || (!Array.isArray(value) && typeof value === 'object'
    && isEmpty(value.strengths) && isEmpty(value.areasForImprovement));
}

export function bandText(value: unknown): string {
  const band = typeof value === 'string' && value.trim() ? Number(value) : value;
  if (isValidBand(band)) return formatBand(band);
  return value == null || value === '' ? 'Chưa có' : String(value);
}

const CRITERIA = [
  ['mainCriterion', 'Task Response / Achievement'],
  ['coherenceCohesion', 'Coherence & Cohesion'],
  ['lexicalResource', 'Lexical Resource'],
  ['grammaticalRange', 'Grammatical Range'],
] as const;

/** Both shapes the grader has stored: an object by criterion, or a flat list. */
function criteriaRows(value: any): Array<{ name: string; band: unknown; notes: string[] }> {
  const rows = Array.isArray(value)
    ? value.filter(Boolean).map((row: any) => ({ name: row.criterion || row.title || '—', band: row.band ?? row.bandScore, notes: [row.summary || row.explanation, row.detailedFeedback || row.feedback] }))
    : value && typeof value === 'object'
      ? CRITERIA.map(([key, label]) => ({ name: value[key]?.title || label, band: value[key]?.bandScore, notes: [value[key]?.explanation, value[key]?.feedback] }))
      : [];
  return rows.map((row) => ({ ...row, notes: row.notes.map(text).filter(Boolean) }));
}

export function Criteria({ value }: { value: unknown }) {
  const rows = criteriaRows(value);
  if (!rows.length) return null;
  return (
    <section className={styles.criteria} aria-labelledby="wr-criteria">
      <h2 id="wr-criteria" className={page.groupTitle}>Band theo tiêu chí</h2>
      <dl className={styles.criteriaList}>
        {rows.map((row, index) => (
          <div key={`${row.name}:${index}`} className={styles.criterion}>
            <dt lang="en">{row.name}</dt>
            <dd className={sheet.band}>{bandText(row.band)}</dd>
            {row.notes.length ? <dd className={styles.criterionNote}>{row.notes.map((note, i) => <p key={i}>{note}</p>)}</dd> : null}
          </div>
        ))}
      </dl>
    </section>
  );
}

export function TopFixes({ feedbackJson, essayText }: { feedbackJson: unknown; essayText: unknown }) {
  const fixes = writingTopFixes(feedbackJson, text(essayText)) as Array<{ title: string; detail: string; example?: string; count: number }>;
  if (!fixes.length) return null;
  return (
    <section className={styles.fixes} aria-labelledby="wr-fixes">
      <h2 id="wr-fixes">{fixes.length} việc nên sửa trước</h2>
      <ol className={sheet.steps}>
        {fixes.map((fix) => {
          const link = fixLink({ title: fix.title }) as { href: string; label: string } | null;
          return (
            <li key={fix.title} className={sheet.step}>
              <div className={sheet.stepBody}>
                <p><strong>{fix.title}.</strong>{fix.count > 1 ? ` Lỗi này có ở ${fix.count} chỗ.` : ''}</p>
                {fix.example ? <p>Trong bài: <q lang="en">{fix.example}</q></p> : null}
                {fix.detail ? <p className={page.meta}>Gợi ý: {fix.detail}</p> : null}
                {link ? <p className={sheet.links}><a href={link.href}>{link.label}</a></p> : null}
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function markOf(mistake: any): AnnotationMark {
  const kind = `${text(mistake.criterion) || text(mistake.mistakeType || mistake.type)}`.toLowerCase();
  if (/lexical|vocab|từ vựng|spell|chính tả|collocation|word choice|^lr$/.test(kind)) return 2;
  if (/coher|cohes|mạch lạc|liên kết|task|response|achievement|^(cc|tr|ta)$/.test(kind)) return 3;
  return 1;
}

const mistakeName = (mistake: any) => text(mistake.mistakeType) || text(mistake.type) || 'Lỗi khác';

/** The essay with its mistakes numbered. The matcher is the one the old page uses: no sure place, no mark. */
export function AnnotatedEssay({ essayText, mistakes }: { essayText: string; mistakes: any[] }) {
  const [matcher, setMatcher] = useState<any>(null);
  const [selected, setSelected] = useState<number>();

  useEffect(() => {
    let dead = false;
    void whenGlobalReady(() => Boolean((window as any).WritingHighlight), 'WritingHighlight (writing result v2)')
      .then((ready) => { if (!dead && ready) setMatcher(() => (window as any).WritingHighlight); });
    return () => { dead = true; };
  }, []);

  const { segments, notes } = useMemo(() => {
    const marked: AnnotatedSegment[] = [];
    const margin: AnnotationNote[] = [];
    let spans: Array<{ rawStart: number; rawEnd: number; m: any }> = [];
    try {
      spans = matcher?.computeSpans?.(essayText, mistakes)?.spans ?? [];
    } catch (caught) {
      console.error('[writing-result] matching failed, plain essay shown', caught);
    }
    let position = 0;
    for (const span of spans) {
      if (span.rawStart > position) marked.push({ text: essayText.slice(position, span.rawStart) });
      const number = margin.length + 1;
      marked.push({ text: essayText.slice(span.rawStart, span.rawEnd), mark: markOf(span.m), note: number });
      margin.push({
        number,
        label: mistakeName(span.m),
        body: [text(span.m.suggestion) ? `Nên viết: ${text(span.m.suggestion)}` : '', text(span.m.explanation)].filter(Boolean).join('\n'),
      });
      position = span.rawEnd;
    }
    if (position < essayText.length) marked.push({ text: essayText.slice(position) });
    return { segments: marked, notes: margin };
  }, [essayText, matcher, mistakes]);

  if (!essayText) return <p className={page.meta}>Phiếu này không có nội dung bài viết.</p>;
  if (!notes.length) return <p className={styles.essayPlain} lang="en">{essayText}</p>;
  const missing = mistakes.length - notes.length;
  return (
    <>
      <p className={`${page.meta} ${styles.noPrint}`}>Bấm vào số chú thích để khoanh chỗ đó trong bài.</p>
      <AnnotatedText
        className={styles.essay}
        segments={segments}
        notes={notes}
        selected={selected}
        onSelect={(number) => setSelected((current) => (current === number ? undefined : number))}
      />
      {missing > 0 ? <p className={page.meta}>Còn {missing} lỗi chưa gắn được vào đúng chỗ trong bài. Xem ở mục Lỗi cần sửa.</p> : null}
    </>
  );
}

const SEVERITY: Record<string, string> = { high: 'ảnh hưởng nhiều', medium: 'ảnh hưởng vừa', low: 'ảnh hưởng ít' };

export function MistakeList({ mistakes }: { mistakes: any[] }) {
  if (!mistakes.length) return <p>Không có lỗi nào được ghi trong phiếu này.</p>;
  return (
    <ol className={sheet.steps}>
      {mistakes.map((mistake, index) => (
        <li key={index} className={sheet.step}>
          <div className={sheet.stepBody}>
            <p>
              <strong>{mistakeName(mistake)}</strong>
              <span className={page.meta}>
                {[text(mistake.criterion), SEVERITY[text(mistake.severity).toLowerCase()]].filter(Boolean).map((part) => ` · ${part}`).join('')}
              </span>
            </p>
            {text(mistake.original) ? <p>Bạn viết: <span lang="en" className={styles.wrong}>{mistake.original}</span></p> : null}
            {text(mistake.suggestion) ? <p>Nên viết: <strong lang="en">{mistake.suggestion}</strong></p> : null}
            {text(mistake.explanation) ? <p className={page.meta}>{mistake.explanation}</p> : null}
          </div>
        </li>
      ))}
    </ol>
  );
}

// Labels of the shared renderers start with an icon the new sheet does not use.
const LABEL_ICON = />(?:🎯|⭐|📝|📍|💡|⚠|✓|↻)\uFE0F? /gu;

/** A section drawn by the shared, escaping `WritingRenderers` (every stored shape), restyled by `.rendered`. */
function Rendered({ sectionKey, title, value }: { sectionKey: string; title: string; value: unknown }) {
  const html = useMemo(() => {
    const renderers = (window as any).WritingRenderers;
    try {
      return String(renderers?.SECTION_RENDERERS?.[sectionKey]?.(value) ?? '').replace(LABEL_ICON, '>');
    } catch (caught) {
      console.error('[writing-result] renderer failed for', sectionKey, caught);
      return '<p>Không hiển thị được mục này.</p>';
    }
  }, [sectionKey, value]);
  return (
    <Part title={title}>
      <div className={styles.rendered} dangerouslySetInnerHTML={{ __html: html }} />
    </Part>
  );
}

/** `onScreen`: a part with nothing to read on paper. */
function Part({ title, onScreen, children }: { title: string; onScreen?: boolean; children: ReactNode }) {
  return (
    <section className={onScreen ? `${styles.part} ${styles.noPrint}` : styles.part}>
      <h3>{title}</h3>
      {children}
    </section>
  );
}

const dataOf = (feedbackJson: any, sectionKey: string) => {
  const key = (window as any).WritingRenderers?.SECTION_KEYS?.[sectionKey];
  return key ? feedbackJson?.[key] : undefined;
};

export function RecurringMistakes({ feedbackJson }: { feedbackJson: any }) {
  const value = dataOf(feedbackJson, 'recurring');
  return isEmpty(value) ? null : <Rendered sectionKey="recurring" title="Lỗi lặp lại" value={value} />;
}

function UpgradeWords({ value, accountId }: { value: unknown; accountId: string }) {
  const rows = useMemo(() => writingUpgradeSaveRows(value), [value]);
  const bank = useReviewVocabBank(rows.length > 0, accountId);
  if (!bank || !rows.length) return null;
  return (
    <Part title="Lưu từ gợi ý vào sổ từ" onScreen>
      <ul className={page.list}>
        {rows.map((row) => (
          <li key={row.entry.headword.toLowerCase()} className={page.row}>
            <span className={page.rowText}>
              <span lang="en" className={page.itemTitle}>{row.entry.headword}</span>
              {row.original ? <span className={page.meta}>Thay cho <span lang="en">{row.original}</span></span> : null}
            </span>
            <span className={page.action}><ReviewVocabSaveButton bank={bank} entry={row.entry} contextSentence={null} /></span>
          </li>
        ))}
      </ul>
    </Part>
  );
}

const ANALYSIS = [
  ['key-takeaways', 'Điều cần nhớ'],
  ['overview', 'Tổng quan'],
  ['trajectory', 'Diễn biến band'],
  ['lexical', 'Từ vựng'],
  ['sentence-structure', 'Cấu trúc câu'],
  ['coherence', 'Mạch lạc'],
  ['idea-development', 'Phát triển ý'],
  ['counterargument', 'Ý kiến trái chiều'],
] as const;

export function DeepAnalysis({ feedbackJson, hideScores, accountId }: { feedbackJson: any; hideScores: boolean; accountId: string }) {
  const parts = ANALYSIS
    .map(([key, title]) => ({ key, title, value: dataOf(feedbackJson, key) }))
    .filter(({ key, value }) => !(key === 'key-takeaways' ? takeawaysEmpty(value) : isEmpty(value)))
    // The trajectory is made of bands: it goes with the bands the teacher hid.
    .filter(({ key }) => !(hideScores && key === 'trajectory'));
  if (!parts.length) return <p>Phiếu này chưa có phần phân tích sâu.</p>;
  return (
    <>
      {parts.map(({ key, title, value }) => (
        <div key={key} className={styles.parts}>
          <Rendered sectionKey={key} title={title} value={value} />
          {key === 'lexical' ? <UpgradeWords value={value} accountId={accountId} /> : null}
        </div>
      ))}
    </>
  );
}
