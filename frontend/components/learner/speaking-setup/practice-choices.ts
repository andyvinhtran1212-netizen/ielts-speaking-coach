export type PracticeMode = 'test_part' | 'practice';

export const PART_OPTIONS = [
  { value: '1', label: 'Part 1' }, { value: '2', label: 'Part 2' }, { value: '3', label: 'Part 3' },
];

/** `tab`: the address of the old page that opens this way of practising. */
export const MODES: ReadonlyArray<{ value: PracticeMode; label: string; tab: string; scope: string }> = [
  { value: 'test_part', label: 'Theo Part, nhận xét cuối buổi', tab: 'partbpart', scope: 'practice_part' },
  { value: 'practice', label: 'Từng câu, nhận xét ngay', tab: 'practice', scope: 'practice_single' },
];
