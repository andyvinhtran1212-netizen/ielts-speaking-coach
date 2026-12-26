// The four Reading libraries, for the header of each v2 list. Plain links: some
// of the targets are still drawn by the old tree.
const LIBRARIES = [
  { label: 'Đề đầy đủ', href: '/reading/test' },
  { label: 'Đề ngắn', href: '/reading/mini-test' },
  { label: 'Luyện theo dạng', href: '/reading/skill' },
  { label: 'Đọc theo từ vựng', href: '/reading/vocab' },
] as const;

export const READING_PARENT = [{ label: 'Reading', href: '/reading?hub=1' }];

export function otherReadingLibraries(path: string) {
  return LIBRARIES.filter((library) => library.href !== path);
}
