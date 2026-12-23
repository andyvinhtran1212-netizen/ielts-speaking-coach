// Pure helpers for `/tests/mock/result` next-step and prior-sitting comparison
// (MOCK-RESULT-NEXT-1 / D-098 #60). Zero backend/DB/AI assumptions.

import { formatVnDate } from './account-model.mjs';
import { latestReleasedOverall } from './home-metrics.mjs';
import { SKILL_HUB_HREFS, SKILL_LABELS } from './skill-hub-model.mjs';

/** Fixed IELTS TRF tie-break order: Listening -> Reading -> Writing -> Speaking. */
export const MOCK_SKILL_ORDER = Object.freeze(['listening', 'reading', 'writing', 'speaking']);

/**
 * dd/mm in Vietnam time, or null for missing/invalid timestamps.
 * @param {string | null | undefined} iso
 * @returns {string | null}
 */
export function formatVnDayMonth(iso) {
  const full = formatVnDate(iso);
  if (!full) return null;
  const parts = full.split('/');
  return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null;
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function parseBand(value) {
  if (value == null || value === '' || typeof value === 'boolean') return null;
  const band = Number(value);
  if (!Number.isFinite(band) || band < 0 || band > 9) return null;
  return band;
}

/**
 * Skills with a valid band, limited to `assignedSkills` when given, in L-R-W-S order.
 * @param {Record<string, unknown> | null | undefined} finalBands
 * @param {readonly string[] | null | undefined} assignedSkills
 * @returns {Array<{ skill: 'listening' | 'reading' | 'writing' | 'speaking', band: number }>}
 */
function bandedSkills(finalBands, assignedSkills) {
  if (!finalBands || typeof finalBands !== 'object') return [];

  /** @type {Set<string> | null} */
  let allowed = null;
  if (Array.isArray(assignedSkills)) {
    allowed = new Set(
      assignedSkills
        .filter((s) => typeof s === 'string')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    );
  }

  /** @type {Array<{ skill: 'listening' | 'reading' | 'writing' | 'speaking', band: number }>} */
  const candidates = [];
  for (const skill of MOCK_SKILL_ORDER) {
    if (allowed && !allowed.has(skill)) continue;
    const band = parseBand(finalBands[skill]);
    if (band == null) continue;
    candidates.push({ skill, band });
  }
  return candidates;
}

/**
 * The one banded skill of a sitting that has exactly one, else null: it can be
 * practised, but there is nothing to call it the lowest of.
 * @param {Record<string, unknown> | null | undefined} finalBands
 * @param {readonly string[] | null | undefined} [assignedSkills]
 * @returns {{ skill: string, label: string, href: string } | null}
 */
export function onlyBandedSkill(finalBands, assignedSkills = null) {
  const banded = bandedSkills(finalBands, assignedSkills);
  if (banded.length !== 1) return null;
  const { skill } = banded[0];
  return { skill, label: SKILL_LABELS[skill], href: SKILL_HUB_HREFS[skill] };
}

/**
 * Pick the lowest-band eligible skill from `final_bands` to guide practice.
 *
 * Rules:
 * - Only considers skills in `MOCK_SKILL_ORDER` with a valid band in `finalBands`.
 * - When `assignedSkills` is an array (non-null), restricts candidates to skills
 *   listed in `assignedSkills`. When null/undefined, considers all banded skills.
 * - Requires at least 2 eligible banded skills; returns `null` otherwise.
 * - Breaks ties deterministically in L-R-W-S order. `tiedCount` is how many
 *   eligible skills share the lowest band (1 = no tie) and `allTied` says that
 *   every eligible skill does, so the copy never calls one of them the lowest.
 *
 * @param {Record<string, unknown> | null | undefined} finalBands
 * @param {readonly string[] | null | undefined} [assignedSkills]
 * @returns {{ skill: string, label: string, band: number, bandText: string, href: string, tiedCount: number, allTied: boolean } | null}
 */
export function weakestSkill(finalBands, assignedSkills = null) {
  const candidates = bandedSkills(finalBands, assignedSkills);
  if (candidates.length < 2) return null;

  let best = candidates[0];
  for (let i = 1; i < candidates.length; i += 1) {
    if (candidates[i].band < best.band) best = candidates[i];
  }
  const tiedCount = candidates.filter((candidate) => candidate.band === best.band).length;

  return {
    skill: best.skill,
    label: SKILL_LABELS[best.skill],
    band: best.band,
    bandText: best.band.toFixed(1),
    href: SKILL_HUB_HREFS[best.skill],
    tiedCount,
    allTied: tiedCount === candidates.length,
  };
}

/**
 * Build neutral prior-sitting comparison metadata when BOTH the current sitting
 * and a prior released sitting satisfy backend Overall readiness (`mockOverallReady`).
 * Returns `null` if either sitting lacks a ready Overall or no prior sitting exists.
 *
 * @param {{
 *   sittings?: unknown,
 *   currentSittingId?: string | null,
 *   currentReleasedAt?: string | null,
 *   currentOverall?: number | string | null,
 *   currentOverallReady?: boolean,
 * }} [params]
 * @returns {{
 *   priorSittingId: string | null,
 *   priorTitle: string,
 *   priorDate: string | null,
 *   priorOverall: number,
 *   currentOverall: number,
 *   text: string,
 * } | null}
 */
export function priorMockComparison({
  sittings = null,
  currentSittingId = null,
  currentReleasedAt = null,
  currentOverall = null,
  currentOverallReady = false,
} = {}) {
  if (!currentOverallReady) return null;
  const currentBand = parseBand(currentOverall);
  if (currentBand == null) return null;

  const prior = latestReleasedOverall(sittings, {
    excludeSittingId: currentSittingId,
    beforeReleasedAt: currentReleasedAt,
  });
  if (!prior) return null;

  const priorTitle = typeof prior.title === 'string' && prior.title.trim()
    ? prior.title.trim()
    : 'Bài thi thử';
  const priorDate = formatVnDayMonth(prior.released_at);
  const priorMeta = priorDate ? `${priorTitle}, ${priorDate}` : priorTitle;
  const priorBandText = prior.overall.toFixed(1);
  const currentBandText = currentBand.toFixed(1);

  return {
    priorSittingId: typeof prior.sitting_id === 'string' && prior.sitting_id ? prior.sitting_id : null,
    priorTitle,
    priorDate,
    priorOverall: prior.overall,
    currentOverall: currentBand,
    text: `Lần trước (${priorMeta}): Band ${priorBandText} · Lần này: Band ${currentBandText}`,
  };
}
