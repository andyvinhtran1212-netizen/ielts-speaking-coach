// D-450 READING-RESULT-BAND-DASH-REASON-1: the "Band ước lượng" cell on the
// Reading result says why there is no band instead of a bare "—".
// reading_test_grader.band_estimate converts only a full 40-question paper
// (reading_test_grader.py:446) and returns None under 4 correct; General
// Training papers show the raw score (no band table yet).

export const READING_FULL_PAPER_QUESTIONS = 40;
export const READING_MIN_BANDED_SCORE = 4;

export interface ReadingResultBandCell {
  label: string;
  value: string;
  note: string;
}

export function readingResultBandCell(input: {
  band: number | null | undefined;
  score: number;
  maxScore: number;
  isGeneralTraining: boolean;
}): ReadingResultBandCell {
  const { score, maxScore, isGeneralTraining } = input;
  const band = input.band == null || !Number.isFinite(Number(input.band)) ? null : Number(input.band);
  if (band !== null) return { label: 'Band ước lượng', value: band.toFixed(1), note: 'Kết quả luyện tập' };
  if (isGeneralTraining) return { label: 'Điểm thô', value: `${score}/${maxScore}`, note: 'General Training · chưa quy đổi band' };
  if (maxScore !== READING_FULL_PAPER_QUESTIONS) {
    return { label: 'Band ước lượng', value: '—', note: 'Đề rút gọn · không quy đổi band' };
  }
  if (score < READING_MIN_BANDED_SCORE) {
    return { label: 'Band ước lượng', value: 'Dưới 2.5', note: `Cần đúng từ ${READING_MIN_BANDED_SCORE}/${READING_FULL_PAPER_QUESTIONS} câu để quy đổi band` };
  }
  return { label: 'Band ước lượng', value: '—', note: 'Chưa có band ước lượng cho lượt này' };
}
