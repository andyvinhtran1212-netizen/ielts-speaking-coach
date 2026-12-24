// Luồng ghi của trang Bài viết: mở bài giao → gõ bài → dán → nộp.
//
// KHAI TRƯỚC, PORT SAU. Bản khai này được viết và làm-cho-xanh trên trang
// LEGACY trước khi có một dòng React nào (`WF_LEGACY=1`). Thứ tự đó quan trọng:
// nếu viết bản Next trước rồi mới khai, bản khai chỉ mô tả thứ tôi VỪA VIẾT, và
// một đường ghi bị bỏ sót trong lúc port sẽ bị bỏ sót y hệt trong bản khai. Khai
// từ legacy thì bản khai là hợp đồng độc lập.
//
// Trang này có năm đường ghi và chúng KHÔNG tương đương nhau về hậu quả:
//   · `/renderer-affinity` — chốt renderer canonical TRƯỚC khi đọc workspace
//                    hoặc mở lượt; thiếu claim thì hai renderer có thể cùng ghi.
//   · `/start`     — mở lượt làm bài, khởi động đồng hồ phía server. Gọi thiếu
//                    thì bài không tính giờ; gọi thừa thì lượt bị đặt lại.
//   · `/draft`     — tự lưu sau 3 giây ngừng gõ. Mất nó là mất bài của học viên.
//   · `/paste-log` — nhật ký dán. Ngưỡng: <50 ký tự im lặng, 50–200 ghi nhật ký,
//                    >200 CHẶN rồi ghi nhật ký kèm `blocked: true`.
//   · `/submit`    — nộp bài.
//
// Bước dán ở đây cố ý dùng 60 ký tự: rơi vào khoảng GIỮA (ghi nhật ký nhưng
// không chặn). Đó là khoảng dễ hỏng nhất khi port — chặn-hay-không là một câu
// `if` mà một bản port vội rất dễ đơn giản hoá thành "cứ dán là chặn".
const ASSIGNMENT = 'asg-1';
const ESSAY = 'Bài viết kiểm cổng ghi. '.repeat(6);
const PASTED = 'Đoạn dán dài sáu mươi ký tự để rơi vào khoảng ghi-nhật-ký.';

export default {
  name: 'writing — mở bài giao, tự lưu, dán, nộp',
  route: '/writing/dashboard',
  // Trang legacy nằm ở đường khác; cùng bản khai chạy được cả hai vế.
  legacyRoute: '/pages/writing-dashboard.html',

  canned: [
    [/\/api\/student\/permissions$/, { writing: true }],
    [/\/api\/writing\/my-assignments$/, {
      student: { display_name: 'Học Viên', student_code: 'HV-01', target_band: 6.5 },
      assignments: [{
        id: ASSIGNMENT,
        // `pending`/`in_progress` là HAI trạng thái duy nhất trang coi là đang
        // hoạt động (`ACTIVE_ASSIGNMENT_STATES`). Bản khai đầu tiên tôi viết
        // `active` — nghe hợp lý nhưng sai, và thẻ bị lọc sạch nên không bước
        // nào chạy. Chạy bản khai trên LEGACY lộ ra ngay; nếu port trước rồi
        // mới khai thì giá trị sai đã được đóng đinh vào cả hai vế.
        status: 'pending',
        name: 'Task 2 — kiểm cổng ghi',
        deadline: null,
        has_draft: false,
        draft_word_count: 0,
        is_timed: false,
        allow_soft_check: false,
        writing_prompts: {
          id: 'p1', title: 'Đề kiểm', task_type: 'task2',
          prompt_text: 'Viết một bài luận.', prompt_image_url: null,
        },
      }],
    }],
    [/\/api\/writing\/my-essays$/, { student: { display_name: 'Học Viên' }, essays: [] }],
    [/\/api\/writing\/prompt-bank$/, { enabled: false, prompts: [] }],
    [/\/api\/writing\/tips$/, { tips: [] }],
    // Claim phải đứng trước mẫu GET chi tiết tổng quát và trả renderer canonical
    // để client được phép tiếp tục tới `/start`.
    [/\/api\/writing\/my-assignments\/[^/]+\/renderer-affinity$/, {
      assignment_id: ASSIGNMENT,
      renderer_affinity: 'next',
    }],
    // GET chi tiết bài giao — CHÚ Ý thứ tự: mẫu này phải đứng SAU mẫu
    // `my-assignments$` ở trên, vì bộ chạy lấy mẫu khớp ĐẦU TIÊN.
    [/\/api\/writing\/my-assignments\/[^/]+$/, {
      assignment: {
        id: ASSIGNMENT, name: 'Task 2 — kiểm cổng ghi', instructions: '',
        allow_soft_check: false,
        writing_prompts: {
          id: 'p1', title: 'Đề kiểm', task_type: 'task2',
          prompt_text: 'Viết một bài luận.', prompt_image_url: null,
        },
      },
      draft: { draft_text: '' },
      timer: { is_timed: false, time_limit_minutes: null, time_remaining_seconds: null, is_expired: false },
    }],
  ],

  steps: [
    // Bấm đúng NÚT, không phải cả thẻ: bộ nghe gắn trên `.btn-start-assignment`
    // (uỷ quyền từ danh sách), nên bấm vào thẻ không mở modal và cũng không gửi
    // `/start`. Bản khai đầu tiên của tôi bấm cả thẻ và im lặng không làm gì.
    { click: `.assignment-card[data-assignment-id="${ASSIGNMENT}"] .btn-start-assignment` },
    { wait: 400 },
    { fill: ['#modal-essay-textarea', ESSAY] },
    // Tự lưu chờ 3 giây im lặng — chờ dài hơn thế mới chắc nó đã nổ.
    { wait: 3400 },
    { paste: ['#modal-essay-textarea', PASTED] },
    { wait: 300 },
    { click: '#modal-btn-submit' },
    // EXAMWRITE-0068 FR-002: with the exam-room flag on, `confirm()` is replaced
    // by in-page boxes: the short-essay box (this essay is under the minimum) and
    // the submit box. Flag off: neither exists and these steps do nothing; the
    // `writes` list below is identical on both branches.
    { wait: 400 },
    { clickIfPresent: '[data-exam-room-short-confirm]' },
    { wait: 400 },
    { clickIfPresent: '[data-exam-room-submit-confirm]' },
  ],

  ignoreWrites: ['/api/analytics/events'],

  writes: [
    {
      method: 'POST',
      path: `/api/writing/my-assignments/${ASSIGNMENT}/renderer-affinity`,
      body: { renderer_affinity: 'next' },
    },
    { method: 'POST', path: `/api/writing/my-assignments/${ASSIGNMENT}/start` },
    { method: 'PATCH', path: `/api/writing/my-assignments/${ASSIGNMENT}/draft`, body: { draft_text: ESSAY, base_updated_at: null } },
    // `char_count` là trường BẮT BUỘC của backend (`PasteLog`, `Field(..., ge=0)`),
    // nên bản port quên nó sẽ ăn 422 — nhưng cổng chỉ kiểm `blocked` thì vẫn
    // xanh. Ghim cả hai: `blocked: false` khoá đúng NHÁNH GIỮA (ghi nhật ký mà
    // không chặn), `char_count` khoá tín hiệu điều tra không bị rỗng hoá.
    {
      method: 'POST',
      path: `/api/writing/my-assignments/${ASSIGNMENT}/paste-log`,
      body: { blocked: false, char_count: PASTED.length },
    },
    // GHIM NGUYÊN VĂN BÀI NỘP. Backend để `essay_text` tuỳ chọn và khi thiếu thì
    // LẤY BẢN NHÁP đã lưu. Ở luồng này bản nháp được lưu TRƯỚC lúc dán, nên một
    // bản port quên gửi `essay_text` sẽ nộp bài THIẾU đoạn vừa dán — mà cổng chỉ
    // kiểm method/path thì không thấy gì cả. Đây đúng là loại sai "cổng xanh,
    // học viên mất chữ" mà cổng ghi sinh ra để chặn.
    {
      method: 'POST',
      path: `/api/writing/my-assignments/${ASSIGNMENT}/submit`,
      body: {
        essay_text: ESSAY + PASTED,
        request_id: (value) => typeof value === 'string' &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value),
      },
    },
  ],
};
