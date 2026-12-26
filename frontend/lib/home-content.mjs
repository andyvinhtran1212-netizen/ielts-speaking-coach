// PUBLICSITE-0059 G05-T03 (TrangChuCongKhai.dc.html) — pure content rules of the
// public home page. No React, no fetch: node --test checks them.
//
// Rule of the sheet: a field with no value is not shown as 0, as an empty cell
// or as a placeholder. Every number on the page comes from course data or the
// Library summary; nothing here holds a price, a count or a course name.
import { COURSE_ROW_LABELS, formatViDate, formatVnd } from './commerce-model.mjs';

/** @param {unknown} v @returns {v is number} */
function positive(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

/** @param {unknown} v @returns {string | null} */
function text(v) {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

/**
 * "A2" or "A2 – B1"; null when the course has neither bound.
 * @param {{ level_from?: unknown, level_to?: unknown } | null | undefined} item
 */
export function levelRange(item) {
  const from = text(item?.level_from);
  const to = text(item?.level_to);
  if (from && to) return from === to ? from : `${from} – ${to}`;
  return from ?? to;
}

/**
 * The status words of a course that is not open for registration: "Sắp mở"
 * (Andy 23/11: a closed course reads "Tạm đóng đăng ký"). Null for an open one.
 * @param {{ status?: unknown } | null | undefined} item
 */
export function notOpenLabel(item) {
  if (item?.status === 'open') return null;
  return item?.status === 'closed' ? COURSE_ROW_LABELS.closed : COURSE_ROW_LABELS.upcoming;
}

/**
 * One course as the home page shows it, in the card of the six-course index
 * and the row of the tuition table. Every field is null when the data has no
 * value, so the page can leave the cell or the clause out.
 * @param {Record<string, any>} item a G04 catalogue item
 */
export function homeCourseView(item) {
  return {
    slug: String(item?.slug ?? ''),
    name: String(item?.title ?? ''),
    summary: text(item?.summary),
    level: levelRange(item),
    lessons: positive(item?.lesson_count) ? `${Math.round(item.lesson_count)} bài` : null,
    // FR-004: a course not open for registration shows no tuition, whatever the API sends.
    tuition: item?.status === 'open' && positive(item?.tuition_vnd) ? formatVnd(item.tuition_vnd) : null,
    expectedOpen: item?.status === 'open' ? null : formatViDate(item?.expected_open_on),
    access: positive(item?.access_days) ? `${Math.round(item.access_days)} ngày` : null,
    credits: positive(item?.ai_credits) ? `${Math.round(item.ai_credits)} lượt` : null,
    notOpen: notOpenLabel(item),
  };
}

/**
 * Frequently asked questions. Questions whose answer would need a number or a
 * policy the data does not hold are not here; the questions about registering
 * or about a course page are left out while public commerce is off, because
 * they would point to pages that answer 404.
 * @param {{ commerce: boolean, writingSamples?: number | null, writingGuides?: number | null, speakingTotal?: number | null }} opts
 * @returns {{ q: string, a: string }[]}
 */
export function homeFaqs({ commerce, writingSamples = null, writingGuides = null, speakingTotal = null }) {
  const registration = [
    {
      q: 'Đăng ký khoá học thế nào?',
      a: 'Chọn khoá ở danh mục, đăng nhập để tạo đơn, rồi chuyển khoản bằng mã VietQR hiện trên màn hình. Sau khi chúng tôi xác nhận khoản chuyển, khoá được mở và bạn nhận email báo. Hiện chưa nhận thanh toán bằng thẻ.',
    },
    {
      q: 'Nên bắt đầu từ khoá nào?',
      a: 'Các khoá độc lập, không bắt buộc học theo thứ tự. Bạn chọn kỹ năng đang cần nhất; trang danh mục khoá có mục gợi ý theo nhu cầu.',
    },
    {
      q: 'Thời hạn truy cập bao lâu?',
      a: 'Mỗi khoá có thời hạn riêng, ghi trên trang khoá. Thời hạn tính từ ngày khoá được mở cho bạn.',
    },
  ];
  const trialItems = [
    ...(positive(writingSamples) ? ['bài mẫu Writing (mỗi đề ba bài 7.5, 7.0 và 6.0)'] : []),
    ...(writingGuides === 0 ? [] : ['kiến thức Writing']),
    ...(speakingTotal === 0 ? [] : ['đề Speaking có câu trả lời mẫu']),
    'ngữ pháp và từ vựng',
  ];
  return [
    ...(commerce ? registration : []),
    {
      q: 'Lượt chấm AI là gì?',
      a: commerce
        ? 'Mỗi lần bạn nộp một bài Writing hoặc một lượt nói Speaking để AI chấm và nhận xét là một lượt. Xem video, đọc bài và làm bài tập tự chấm không tốn lượt. Số lượt kèm mỗi khoá ghi trên trang khoá.'
        : 'Mỗi lần bạn nộp một bài Writing hoặc một lượt nói Speaking để AI chấm và nhận xét là một lượt. Xem video, đọc bài và làm bài tập tự chấm không tốn lượt.',
    },
    {
      q: 'Có học thử trước khi đăng ký không?',
      a: `Có. Thư viện miễn phí mở cho mọi người, không cần tài khoản: ${trialItems.join(', ')}.`,
    },
    {
      q: 'Tôi học ở lớp offline, có cần đăng ký khoá không?',
      a: 'Không. Giáo viên hoặc admin cấp mã để bạn vào khoá của lớp (Course 1–5) và làm bài tập về nhà; giáo viên có thể cấp thêm quyền vào một vài khoá để bạn luyện lại. Bài Writing được AI chấm, giáo viên duyệt rồi mới trả; bài Speaking AI chấm và trả ngay. Muốn học thêm kỹ năng khác thì đăng ký khoá online như mọi người.',
    },
  ];
}

/**
 * First paragraph of an essay, or null.
 * @param {unknown} value
 */
export function firstParagraph(value) {
  const para = String(value ?? '').split(/\n\s*\n/).map((p) => p.trim()).find(Boolean);
  return para || null;
}

/**
 * Mức điểm → what the sample block shows under it (same mapping as the Library
 * hub `/library`: 7.5 explains the step up from 7.0, the other two the step up
 * from 6.0). Bands without text are left out; null when there is no 7.5 text.
 * @param {{ essays?: Record<string, { text?: string | null } | undefined>, delta_75_70?: any[], delta_70_60?: any[] } | null | undefined} sample
 * @returns {{ band: string, text: string, title: string, notes: string[] }[] | null}
 */
export function sampleBands(sample) {
  if (!firstParagraph(sample?.essays?.['7.5']?.text)) return null;
  return ['7.5', '7.0', '6.0']
    .map((band) => {
      const paragraph = firstParagraph(sample?.essays?.[band]?.text);
      if (!paragraph) return null;
      const deltas = band === '7.5' ? sample?.delta_75_70 : sample?.delta_70_60;
      const notes = (Array.isArray(deltas) ? deltas : [])
        .map((d) => text(d?.why))
        .filter((w) => w !== null)
        .slice(0, 3);
      return { band, text: paragraph, title: band === '7.5' ? 'Từ 7.0 lên 7.5' : 'Từ 6.0 lên 7.0', notes };
    })
    .filter((b) => b !== null);
}
