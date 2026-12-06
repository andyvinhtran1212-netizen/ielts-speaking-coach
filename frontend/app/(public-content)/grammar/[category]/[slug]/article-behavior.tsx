'use client';

import { useEffect } from 'react';

import { grammarArticleExerciseHref } from '../../../../../lib/grammar-navigation-context.mjs';
import { whenGlobalReady } from '../../../../../lib/when-global-ready.mjs';

interface ArticleBehaviorProps {
  slug: string;
  category: string;
}

/**
 * ArticleBehavior — browser-only parts of the Grammar article (LIBRARY-0061
 * T014 PR (a)): hash scroll with pulse, view tracking, the quick-check link and
 * Grammar Lab checks. The "đang đọc" contents highlight belongs to
 * ReadingLayout and "Lưu bài" to SaveControl. The old reading-progress bar,
 * sticky guest bar and guest modal are gone: the page has exactly one way to
 * the courses, at the end, never a pop-up (FR-003).
 */
export function GrammarCheckBehavior({
  scopeId,
  scopeKey = '',
}: {
  scopeId?: string;
  scopeKey?: string;
}) {
  // ── Grammar Lab checks (cluster batch grading + standalone prechecks + open answers) ──
  useEffect(() => {
    const root: ParentNode = (scopeId ? document.getElementById(scopeId) : null) ?? document;
    const cleanups: Array<() => void> = [];

    const clusters = Array.from(root.querySelectorAll<HTMLElement>('.gw-check-cluster'));
    for (const cluster of clusters) {
      const checks = Array.from(cluster.querySelectorAll<HTMLElement>('.gw-check'));
      const submitBtn = cluster.querySelector<HTMLButtonElement>('.gw-cluster-submit');
      const retryBtn = cluster.querySelector<HTMLButtonElement>('.gw-cluster-retry');
      const statusEl = cluster.querySelector<HTMLElement>('.gw-cluster-status');

      for (const check of checks) {
        const options = Array.from(check.querySelectorAll<HTMLButtonElement>('.gw-check-option'));
        const onSelect = (event: Event) => {
          if (check.dataset.answered === '1') return;
          const button = event.currentTarget as HTMLButtonElement;
          const idx = button.dataset.optionIndex ?? '';
          check.dataset.selectedIndex = idx;
          delete check.dataset.missing;
          check.closest('.gw-lab')?.classList.remove('is-missing');
          for (const opt of options) {
            const selected = opt === button;
            opt.classList.toggle('is-selected', selected);
            opt.setAttribute('aria-pressed', selected ? 'true' : 'false');
          }
        };
        options.forEach((option) => option.addEventListener('click', onSelect));
        cleanups.push(() => options.forEach((option) => option.removeEventListener('click', onSelect)));
      }

      if (submitBtn) {
        const onSubmit = () => {
          const missing: number[] = [];
          checks.forEach((check, i) => {
            const hasSelection = check.dataset.selectedIndex !== undefined && check.dataset.selectedIndex !== '';
            check.closest('.gw-lab')?.classList.toggle('is-missing', !hasSelection);
            if (hasSelection) delete check.dataset.missing;
            else {
              check.dataset.missing = '1';
              missing.push(i + 1);
            }
          });
          if (missing.length > 0) {
            if (statusEl) {
              statusEl.textContent = `Còn câu ${missing.join(', ')} chưa chọn đáp án.`;
              statusEl.classList.remove('is-graded');
              statusEl.classList.add('is-warning');
            }
            return;
          }

          let correctCount = 0;
          const recorded: MicrocheckOutcome[] = [];
          for (const check of checks) {
            const selected = Number(check.dataset.selectedIndex);
            const isCorrect = _gradeCheckCard(check, selected);
            if (isCorrect) correctCount += 1;
            recorded.push({ check, correct: isCorrect });
          }
          if (statusEl) {
            statusEl.textContent = `Kết quả: ${correctCount}/${checks.length} câu đúng.`;
            statusEl.classList.remove('is-warning');
            statusEl.classList.add('is-graded');
          }
          submitBtn.hidden = true;
          if (retryBtn) retryBtn.hidden = false;
          // Only record KP mastery evidence on the first graded attempt per cluster
          // before answers are revealed; Làm lại stays pure practice.
          if (cluster.dataset.masteryRecorded !== '1') {
            cluster.dataset.masteryRecorded = '1';
            _recordMicrochecks(recorded);
          }
        };
        submitBtn.addEventListener('click', onSubmit);
        cleanups.push(() => submitBtn.removeEventListener('click', onSubmit));
      }

      if (retryBtn) {
        const onRetry = () => {
          for (const check of checks) {
            _resetCheckCard(check);
          }
          if (statusEl) {
            statusEl.textContent = '';
            statusEl.classList.remove('is-warning', 'is-graded');
          }
          retryBtn.hidden = true;
          if (submitBtn) submitBtn.hidden = false;
        };
        retryBtn.addEventListener('click', onRetry);
        cleanups.push(() => retryBtn.removeEventListener('click', onRetry));
      }
    }

    const standaloneChecks = Array.from(root.querySelectorAll<HTMLElement>('.gw-check'))
      .filter((check) => !check.closest('.gw-check-cluster'));
    for (const check of standaloneChecks) {
      const options = Array.from(check.querySelectorAll<HTMLButtonElement>('.gw-check-option'));
      const handleClick = (event: Event) => {
        const button = event.currentTarget as HTMLButtonElement;
        if (check.dataset.answered === '1') return;
        const selected = Number(button.dataset.optionIndex);
        const isCorrect = _gradeCheckCard(check, selected);
        _recordMicrochecks([{ check, correct: isCorrect }]);
      };
      options.forEach((option) => option.addEventListener('click', handleClick));
      cleanups.push(() => options.forEach((option) => option.removeEventListener('click', handleClick)));
    }

    const openAnswers = Array.from(root.querySelectorAll<HTMLElement>('.gw-open-answer'));
    for (const wrap of openAnswers) {
      const toggle = wrap.querySelector<HTMLButtonElement>('.gw-open-answer-toggle');
      const body = wrap.querySelector<HTMLElement>('.gw-open-answer-body');
      if (!toggle || !body) continue;
      const onToggle = () => {
        const willOpen = body.hidden;
        body.hidden = !willOpen;
        toggle.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
        toggle.textContent = willOpen ? 'Ẩn đáp án' : 'Xem đáp án';
      };
      toggle.addEventListener('click', onToggle);
      cleanups.push(() => toggle.removeEventListener('click', onToggle));
    }

    return () => cleanups.forEach((cleanup) => cleanup());
  }, [scopeId, scopeKey]);

  return null;
}

export function ArticleBehavior({
  slug,
  category,
}: ArticleBehaviorProps) {
  // ── Hash-based scroll to anchor with pulse ────────────────────────
  useEffect(() => {
    const scrollToHashAnchor = () => {
      const hash = window.location.hash;
      if (!hash || hash === '#') return;

      let anchorId: string;
      try {
        anchorId = decodeURIComponent(hash.substring(1));
      } catch (_) {
        anchorId = hash.substring(1);
      }
      if (!anchorId) return;

      requestAnimationFrame(() => {
        const el = document.getElementById(anchorId);
        if (!el) {
          console.warn('Grammar deep-link: anchor not found', anchorId);
          window.scrollTo({ top: 0, behavior: 'smooth' });
          return;
        }
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        _pulseAnchorHeading(el);
      });
    };

    const handleHashChange = () => scrollToHashAnchor();

    // Scroll on mount if hash exists
    scrollToHashAnchor();

    window.addEventListener('hashchange', handleHashChange);
    return () => window.removeEventListener('hashchange', handleHashChange);
  }, []);

  // ── View tracking ─────────────────────────────────────────────────
  useEffect(() => {
    _trackArticleView(slug);
  }, [slug]);

  // ── Exercise CTA ───────────────────────────────────────────────────
  useEffect(() => {
    _initExerciseCTA(category, slug);
  }, [category, slug]);

  return <GrammarCheckBehavior scopeKey={slug} />;
}

type MicrocheckOutcome = { check: HTMLElement; correct: boolean };

function _gradeCheckCard(check: HTMLElement, selected: number): boolean {
  const options = Array.from(check.querySelectorAll<HTMLButtonElement>('.gw-check-option'));
  const feedback = check.querySelector<HTMLElement>('.gw-check-feedback');
  const correct = Number(check.dataset.correctIndex);
  const isCorrect = selected === correct;
  check.dataset.answered = '1';
  delete check.dataset.missing;
  check.closest('.gw-lab')?.classList.remove('is-missing');
  const chosen = options.find((opt) => Number(opt.dataset.optionIndex) === selected);
  options.forEach((option, index) => {
    option.disabled = true;
    option.classList.remove('is-selected');
    option.classList.toggle('is-correct', index === correct);
    option.classList.toggle('is-incorrect', index === selected && !isCorrect);
  });
  if (feedback) {
    const explanation = chosen?.dataset.feedback || '';
    feedback.textContent = `${isCorrect ? 'Chính xác.' : 'Chưa đúng.'}${explanation ? ` ${explanation}` : ''}`;
    feedback.classList.add(isCorrect ? 'is-correct' : 'is-incorrect');
  }
  return isCorrect;
}

function _resetCheckCard(check: HTMLElement) {
  const options = Array.from(check.querySelectorAll<HTMLButtonElement>('.gw-check-option'));
  const feedback = check.querySelector<HTMLElement>('.gw-check-feedback');
  delete check.dataset.answered;
  delete check.dataset.selectedIndex;
  delete check.dataset.missing;
  check.closest('.gw-lab')?.classList.remove('is-missing');
  for (const option of options) {
    option.disabled = false;
    option.setAttribute('aria-pressed', 'false');
    option.classList.remove('is-selected', 'is-correct', 'is-incorrect');
  }
  if (feedback) {
    feedback.textContent = '';
    feedback.classList.remove('is-correct', 'is-incorrect');
  }
}

async function _recordMicrochecks(items: readonly MicrocheckOutcome[]) {
  if (typeof window === 'undefined' || items.length === 0) return;
  const answers = items
    .map(({ check, correct }) => {
      const anchor = check.dataset.kpAnchor;
      const articleSlug = check.dataset.articleSlug;
      if (!anchor || !articleSlug) return null;
      return {
        kp: { type: 'grammar', slug: articleSlug, anchor },
        correct,
        context: {
          surface: 'grammar-wiki',
          block_id: check.closest('[data-learning-block]')?.getAttribute('data-learning-block'),
        },
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
  if (answers.length === 0) return;
  try {
    if (!await whenGlobalReady(
      () => !!(window as any).getSupabase && !!(window as any).api?.post,
      'window.api (Grammar Lab micro-check)',
    )) return;
    const sb = (window as any).getSupabase?.();
    const session = await sb?.auth.getSession();
    if (!session?.data?.session) return;
    await (window as any).api.post('/api/kp/microcheck-answers', { answers });
  } catch (_) {
    // Interaction remains useful offline; evidence recording is best-effort.
  }
}

// ──────────────────────────────────────────────────────────────────────
// Helper functions (from legacy grammar.js)
// ──────────────────────────────────────────────────────────────────────

/**
 * Pulse highlight on the heading immediately after the anchor.
 * The anchor itself is empty (no visual); its next sibling is the heading.
 */
function _pulseAnchorHeading(anchorEl: HTMLElement) {
  const heading = anchorEl.nextElementSibling;
  if (!heading) return;
  const tag = heading.tagName;
  if (!tag || !/^H[1-6]$/.test(tag)) return;

  heading.classList.remove('grammar-anchor-pulse');
  // Force reflow to restart animation
  void (heading as HTMLElement).offsetWidth;
  heading.classList.add('grammar-anchor-pulse');
  setTimeout(() => {
    heading.classList.remove('grammar-anchor-pulse');
  }, 3100); // 3000ms animation + 100ms buffer
}

/**
 * Track article view (fire-and-forget, auth optional).
 * Only tracks for authenticated users.
 */
async function _trackArticleView(slug: string) {
  if (typeof window === 'undefined') return;
  if (!await whenGlobalReady(() => !!(window as any).getSupabase, 'window.getSupabase (đếm lượt xem)')) return;

  try {
    const sb = (window as any).getSupabase?.();
    if (!sb) return;

    const sessionResult = await sb.auth.getSession();
    if (!sessionResult.data?.session) return; // anonymous — skip

    // Call API if available
    if ((window as any).api?.post) {
      await (window as any).api.post(
        `/api/grammar/articles/${encodeURIComponent(slug)}/view`,
        { viewed_from: 'direct' }
      );
    }
  } catch (_) {
    // Network error — ignore
  }
}

/**
 * Initialize exercise CTA (show when a published grammar quiz bank exists).
 */
async function _initExerciseCTA(category: string, slug: string) {
  if (typeof window === 'undefined') return;

  try {
    if (!await whenGlobalReady(() => !!window.api?.getWith, 'window.api (Grammar exercise CTA)')) return;
    const info = await window.api.getWith<{ available?: boolean; bank_id?: string; questions?: number }>(
      `/api/grammar/article/${encodeURIComponent(category)}/${encodeURIComponent(slug)}/exercise`,
    );
    if (!info?.available || !info?.bank_id) return;

    const link = document.getElementById('exercise-cta-link');
    const sub = document.getElementById('exercise-cta-sub');

    if (!link) return;

    link.setAttribute(
      'href',
      grammarArticleExerciseHref(info.bank_id, category, slug, window.location.search),
    );
    if (sub && info.questions) {
      sub.textContent = ` · ${info.questions} chủ điểm ngữ pháp`;
    }

    const line = document.getElementById('exercise-cta');
    if (line) line.hidden = false;
  } catch (_) {
    // no bank or offline — keep hidden
  }
}

