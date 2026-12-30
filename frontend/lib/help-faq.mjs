// Static content of /help (LEARNERCORE-0063 FR-062, sheet TroGiupLanDau
// screen 1): six fixed groups. Copy follows the sheet; every "XXX" of the
// sheet (numbers the owner has not given yet) is left out rather than guessed.
// `href` is a planned route: the page shows the link only while that route is
// live (`liveHref`), so no answer points at a 404.

/**
 * @typedef {{ id: string, q: string, a: string, keys?: string, link?: string, href?: string }} HelpItem  `keys`: search words, never shown
 * @typedef {{ id: string, name: string, items: readonly HelpItem[] }} HelpGroup
 */

/** @type {readonly HelpGroup[]} */
export const HELP_GROUPS = Object.freeze([
  {
    id: 'khoa-hoc',
    name: 'Khoá học và đăng ký',
    items: [
      {
        id: 'khoa-online-va-khoa-lop',
        q: 'Khoá online và khoá của lớp khác nhau thế nào?',
        a: 'Khoá online bạn đăng ký trên web: AI chấm và trả nhận xét ngay; mỗi khoá có học phí, thời hạn và lượt chấm AI riêng. Khoá của lớp dành cho học viên lớp offline, mở bằng mã admin cấp kèm số lượt chấm AI. Bài của lớp dùng lượt lớp cấp cho bạn; Writing được AI chấm, giáo viên duyệt rồi mới trả, Speaking AI chấm và trả ngay.',
      },
      {
        id: 'dang-ky-khoa-online',
        q: 'Đăng ký khoá online thế nào?',
        a: 'Chọn khoá, tạo đơn đăng ký, rồi chuyển khoản theo số tài khoản, số tiền và mã đơn hiện trên trang đơn (mỗi dòng có nút Sao chép). Admin đối chiếu rồi mở khoá cho bạn; trang đơn hiện khoá đã mở khi admin xác nhận xong.',
        link: 'Xem các khoá',
        href: '/courses',
      },
      {
        id: 'chon-khoa-theo-trinh-do',
        q: 'Khoá nào hợp với trình độ của tôi?',
        a: 'Xem bảng ở trang Các khoá: mỗi khoá ghi trình độ đầu vào và mục tiêu, nếu khoá có ghi. Chọn khoá có trình độ đầu vào gần với trình độ hiện tại của bạn.',
        link: 'Xem các khoá',
        href: '/courses',
      },
      {
        id: 'hoc-vien-lop-co-can-mua',
        q: 'Tôi học lớp của Aver, có cần mua khoá online không?',
        a: 'Học viên lớp học bằng mã lớp, không cần đăng ký khoá online; muốn học thêm khoá online thì đăng ký như mọi người.',
      },
      {
        id: 'da-chuyen-khoan-chua-mo',
        keys: 'đơn chờ xác nhận bao lâu thì mở chưa vào được khoá',
        q: 'Đã chuyển khoản mà khoá chưa mở?',
        a: 'Mở “Đơn đăng ký của tôi” để xem đơn đang ở bước nào. Chuyển sai số tiền hoặc sai nội dung thì đơn chuyển sang “Cần bổ sung” kèm hướng dẫn.',
        link: 'Đơn đăng ký của tôi',
        href: '/account/orders',
      },
      {
        id: 'het-han-gia-han',
        keys: 'gia hạn khoá thêm hạn khoá hết hạn',
        q: 'Khoá hết hạn thì sao? Đăng ký lại ở đâu?',
        a: 'Khi khoá hết hạn, bạn cần đăng ký lại để học tiếp bài trong lộ trình; tiến độ của bạn được giữ. Vào trang của khoá: nếu có nút "Đăng ký lại", bấm và chuyển khoản như lần đầu, khoá mở lại thì bạn học tiếp từ bài đang dở. Nếu không có nút này thì khoá chưa nhận đăng ký lại; đừng chuyển khoản khi chưa tạo được đơn. Nếu không đăng ký lại thì số lượt chấm AI còn lại hết hiệu lực.',
      },
      {
        id: 'gia-han-co-ly-do',
        keys: 'gia hạn khoá bảo lưu tạm nghỉ',
        q: 'Bận việc, có tạm dừng khoá được không?',
        a: 'Khoá không tự tạm dừng. Nếu bạn ốm, đi thi hoặc bận việc gia đình, hãy nhắn cho chúng tôi, tốt nhất trước ngày hết hạn; mỗi khoá được gia hạn một lần, tối đa 14 ngày.',
        link: 'Liên hệ',
        href: '/contact',
      },
      {
        id: 'doi-khoa',
        q: 'Muốn đổi sang khoá khác thì làm thế nào?',
        a: 'Hệ thống không đổi khoá trực tiếp. Khi còn đủ điều kiện hoàn tiền ở Điều 4.1, bạn có thể xin hoàn tiền rồi mua khoá khác. Lượt của khoá cũ không chuyển sang khoá mới.',
        link: 'Điều khoản hoàn tiền',
        href: '/terms#hoan-tien',
      },
      {
        id: 'chuyen-nhuong',
        q: 'Cho người khác dùng khoá của tôi được không?',
        a: 'Khoá và tài khoản dành cho một người, không chuyển nhượng cho người khác.',
      },
      {
        id: 'hoan-tien',
        keys: 'lấy lại tiền trả lại tiền',
        q: 'Hoàn tiền thế nào?',
        a: 'Trong 7 ngày kể từ ngày đơn được xác nhận, nếu bạn chưa nộp bài Writing hoặc Speaking nào để AI chấm kể từ ngày đó, bạn được hoàn 100% số tiền chúng tôi đã nhận cho đơn. Nếu bạn đăng ký lại khi khoá cũ còn hạn, 7 ngày và điều kiện chưa nộp bài được tính từ ngày kỳ mới bắt đầu. Khoá của lớp offline và khoá mở bằng mã kích hoạt do admin cấp không thuộc chính sách này. Gửi yêu cầu qua trang Liên hệ, ghi mã đơn (AVER-…); đừng gửi số tài khoản trong yêu cầu đầu tiên. Chi tiết xem Điều khoản, mục Hoàn tiền.',
        link: 'Đọc mục Hoàn tiền',
        href: '/terms#hoan-tien',
      },
      {
        id: 'mua-cho-nguoi-khac',
        q: 'Đăng ký khoá cho người khác được không, ví dụ mua cho con hay mua hộ bạn?',
        a: 'Khoá được mở trên tài khoản tạo đơn, nên hãy để người học đăng nhập bằng tài khoản của chính họ rồi tạo đơn. Người học gửi hướng dẫn chuyển khoản trên trang đơn cho người trả tiền; ai chuyển cũng được, miễn ghi đúng nội dung là mã đơn. Bạn không tự chuyển khoá sang tài khoản khác được. Nếu lỡ tạo đơn bằng tài khoản khác, hãy liên hệ chúng tôi kèm mã đơn. Khoá học online hiện chỉ dành cho người học từ đủ 18 tuổi trở lên; cha mẹ vẫn có thể chuyển khoản hộ, nhưng đơn phải tạo trên tài khoản của chính người học.',
        link: 'Xem các khoá',
        href: '/courses',
      },
    ],
  },
  {
    id: 'luot-cham',
    name: 'Lượt chấm AI',
    items: [
      {
        id: 'mot-luot-la-gi',
        q: 'Một lượt chấm AI là gì?',
        a: '1 lượt = 1 bài Writing, hoặc 1 bài Speaking Part 2, hoặc 1 cụm Part 1 gồm 2–3 câu (Part 3 tính như Part 1). Lượt của khoá nào chỉ dùng cho kỹ năng có trong khoá đó; khoá có cả Writing và Speaking thì hai kỹ năng dùng chung. Bài của lớp dùng lượt lớp cấp cho bạn kèm mã. Luyện Listening, Reading, từ vựng, ngữ pháp không tính lượt.',
      },
      {
        id: 'cham-cau-khoa-viet-cau',
        q: 'Chấm câu trong khoá luyện viết câu có trừ lượt không?',
        a: 'Chấm câu trong khoá luyện viết câu không trừ lượt chấm AI; mỗi người có giới hạn số lần chấm mỗi ngày.',
      },
      {
        id: 'cham-loi-mat-luot',
        q: 'Chấm lỗi có mất lượt không?',
        a: 'Không. Nếu hệ thống chấm lỗi, lượt được hoàn tự động và hiện thành dòng “Hoàn lượt” trong lịch sử lượt.',
        link: 'Xem lịch sử lượt',
        href: '/account',
      },
      {
        id: 'het-luot',
        keys: 'mua thêm lượt chấm thêm lượt',
        q: 'Hết lượt thì sao?',
        a: 'Bạn vẫn học bài giảng và luyện các phần không tính lượt. Lượt của khoá online đi kèm khoá và có hạn dùng; không đăng ký lại thì số lượt còn lại hết hiệu lực theo hạn dùng lượt ghi ở trang khoá (không muộn hơn ngày khoá hết hạn). Học viên lớp offline: liên hệ giáo viên để được cấp thêm.',
      },
    ],
  },
  {
    id: 'lam-bai',
    name: 'Làm bài và nộp bài',
    items: [
      {
        id: 'tu-luu-bai',
        keys: 'mất bài đang viết lưu nháp thoát giữa chừng',
        q: 'Bài đang viết có tự lưu không?',
        a: 'Có. Bài Writing tự lưu nháp khi bạn gõ.',
      },
      {
        id: 'nop-nham',
        q: 'Nộp nhầm bài thì sao?',
        a: 'Bài đã nộp không sửa được. Nếu phiếu Writing có nút “Viết lại bài này”, bạn viết lại được cùng đề; đó là một bài mới và dùng thêm 1 lượt nếu khoá tính lượt. Với Speaking, bạn mở một phiên luyện mới. Với bài được giao của lớp, hãy báo giáo viên lớp.',
      },
      {
        id: 'thi-thu',
        q: 'Thi thử gồm những gì?',
        a: 'Đề bạn tự chọn có full test từng kỹ năng và mini test: làm lúc nào cũng được, làm lại được. Mock test nhiều kỹ năng chỉ có khi giáo viên hoặc admin giao; mỗi phần làm một lần. Overall band chỉ có ở mock test được giao.',
        link: 'Mở Thi thử',
        href: '/tests',
      },
    ],
  },
  {
    id: 'ket-qua',
    name: 'Kết quả và chấm lại',
    items: [
      {
        id: 'band-co-phai-diem-that',
        q: 'Band trên phiếu nhận xét có phải điểm thi thật không?',
        a: 'Không. Đó là band ước lượng từ bài luyện để bạn biết nên sửa gì trước.',
      },
      {
        id: 'bai-lop-chua-co-diem',
        keys: 'bao lâu có điểm bao giờ có kết quả chưa thấy điểm chờ chấm trả bài',
        q: 'Vì sao bài của lớp chưa có điểm?',
        a: 'Bài Writing của lớp offline được AI chấm rồi giáo viên duyệt mới trả. Trong lúc đó phiếu ghi “Chờ giáo viên duyệt” và không hiện điểm. Bài Speaking của lớp được AI chấm và trả ngay.',
      },
      {
        id: 'yeu-cau-cham-lai',
        keys: 'chấm lại bài điểm sai khiếu nại phúc khảo chấm nhầm sai điểm không đúng',
        q: 'Gửi yêu cầu chấm lại thế nào?',
        a: 'Bài Writing gửi được, sau khi bài đã được trả. Trên phiếu kết quả, bấm “Yêu cầu chấm lại” (bài của lớp) hoặc “Gửi thắc mắc về điểm cho Aver” (bài khoá online) rồi ghi lý do (từ 50 ký tự). Mỗi bài gửi được 1 lần; kết quả xem xét hiện trên phiếu. Bài Speaking hiện chưa có nút này.',
      },
    ],
  },
  {
    id: 'tai-khoan',
    name: 'Tài khoản',
    items: [
      {
        id: 'bi-dang-xuat',
        keys: 'tự thoát đăng nhập hai máy hai thiết bị 2 máy 2 thiết bị đổi điện thoại máy tính',
        q: 'Vì sao tôi bị đăng xuất?',
        a: 'Mỗi tài khoản học viên chỉ dùng trên một thiết bị tại một thời điểm. Khi đăng nhập ở thiết bị mới, bạn được hỏi trước; chọn “Tiếp tục ở đây” thì thiết bị cũ đăng xuất. Nếu thiết bị cũ đang làm bài có giờ, thiết bị mới phải chờ bài kết thúc; bạn không bị đẩy ra giữa bài.',
      },
      {
        id: 'nhap-ma-kich-hoat',
        keys: 'mã lớp không vào được lớp code không có mã chưa có mã',
        q: 'Nhập mã kích hoạt của lớp ở đâu?',
        a: 'Mã của lớp được nhập ở lần đăng nhập đầu tiên, khi tài khoản chưa kích hoạt. Nếu tài khoản đã kích hoạt mà bạn cần thêm khoá của lớp, hãy nhắn giáo viên.',
      },
      {
        id: 'quen-mat-khau',
        keys: 'mất mật khẩu đổi mật khẩu lấy lại đặt lại',
        q: 'Quên mật khẩu thì làm thế nào?',
        a: 'Aver không dùng mật khẩu riêng: bạn đăng nhập bằng tài khoản Google. Nếu quên mật khẩu Google, bạn lấy lại ở trang đăng nhập của Google, rồi quay lại đây đăng nhập như thường.',
      },
      {
        id: 'doi-email',
        keys: 'đổi gmail đổi tài khoản google',
        q: 'Đổi email đăng nhập được không?',
        a: 'Hiện bạn chưa tự đổi được email đăng nhập trên web. Nếu không đăng nhập được, hãy liên hệ chúng tôi.',
        link: 'Liên hệ',
        href: '/contact',
      },
    ],
  },
  {
    id: 'ky-thuat',
    name: 'Kỹ thuật: micro, âm thanh',
    items: [
      {
        id: 'khong-nhan-micro',
        keys: 'mic không hoạt động không nghe không nói được không thu âm được không ghi âm được cho phép quyền micro bị lỗi hỏng điện thoại máy tính',
        q: 'Trình duyệt không nhận micro',
        a: 'Bấm biểu tượng ổ khoá cạnh thanh địa chỉ, cho phép micro rồi tải lại trang. Dùng Chrome, Edge hoặc Safari bản mới; đóng ứng dụng khác đang dùng micro như Zoom, Meet.',
      },
      {
        id: 'khong-nghe-listening',
        keys: 'audio không phát được mất tiếng không có tiếng file nghe không chạy',
        q: 'Không nghe được âm thanh bài Listening',
        a: 'Kiểm tra âm lượng máy và tai nghe, rồi tải lại trang. Mạng chậm thì chờ thanh tải đầy rồi mới bấm phát.',
      },
      {
        id: 'ghi-am-re',
        keys: 'thu âm nhỏ ồn mic tiếng không rõ',
        q: 'Ghi âm Speaking bị rè hoặc quá nhỏ',
        a: 'Để micro cách miệng khoảng một gang tay, tránh quạt và chỗ ồn. Thử ghi một câu ngắn rồi nghe lại trước khi vào bài.',
      },
    ],
  },
]);
