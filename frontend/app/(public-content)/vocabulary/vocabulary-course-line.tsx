import { CourseLinkLine } from '@/components/library/course-link-line';
import { coursesHref } from '@/lib/public-commerce.mjs';

export function VocabularyCourseLine() {
  return (
    <CourseLinkLine href={coursesHref(undefined, { fallback: '/' }) ?? '/'} linkLabel="Xem các khoá học">
      Đọc và nghe ở đây luôn miễn phí. Muốn tự viết câu với từ mới và được AI chấm, cần một khoá học:
    </CourseLinkLine>
  );
}
