// Các lỗi cài sẵn cho mục 1212, bật bằng LOI=doi-ten|mat-ghi|mat-xoa|mat-tra-bai|mat-tra-ve-lam-tiep|mat-duyet-don|mat-luu-tru|mat-publish|mat-thu-phan|mat-cong-bo-mock|mat-nut|lo-diem|sai-duong|sai-so.
// Chỉ sửa lời giữa trình duyệt và máy chủ, không sửa mã hay bảng.
// Mỗi lỗi phải làm hành trình đỏ ở một dòng so sánh (bảng, chữ trên màn, nút), không phải ở dòng "ĐỨT GIỮA CHỪNG".
const LOI = process.env.LOI || '';
const API_PORT = process.env.API_PORT || '8100';
const GATEWAY_PORT = process.env.GATEWAY_PORT || '3000';

export async function caiLoi(c, daCai) {
  if (!LOI) return;
  const sua = async (q, f) => {
    const r = await q.fetch({ maxRedirects: 0 }).catch(() => null);
    if (!r) return q.abort().catch(() => {});
    if (r.status() >= 300) return q.fulfill({ response: r });
    const cu = await r.text();
    const moi = f(cu);
    if (moi !== cu) daCai.push(new URL(q.request().url()).pathname);
    return q.fulfill({ response: r, body: moi });
  };
  const may = (u) => u.port === API_PORT;
  const kieu = ['document', 'script', 'fetch', 'xhr'];
  const cors = {
    'access-control-allow-origin': `http://localhost:${GATEWAY_PORT}`,
    'access-control-allow-credentials': 'true',
  };

  if (LOI === 'doi-ten') {
    // Máy chủ đổi tên một trường trong câu trả lời bài giao.
    await c.route(
      (u) => may(u) && /\/(assignments|my-assignments|attempts|my-essays\/|result)/.test(u.pathname),
      (q) => (q.request().method() === 'OPTIONS'
        ? q.fallback()
        : sua(q, (t) => t
          .replaceAll('"due_at":', '"dueAt":')
          .replaceAll('"user_answer":', '"userAnswer":')
          .replaceAll('"essay_text":', '"essayBody":'))),
    );
  } else if (LOI === 'mat-xoa') {
    // Màn báo đã xoá nhưng máy chủ không xoá gì.
    await c.route(
      (u) => may(u) && /\/cohorts\/[^/]+\/assignments\/[^/]+$/.test(u.pathname),
      (q) => {
        if (q.request().method() !== 'DELETE') return q.fallback();
        daCai.push(new URL(q.request().url()).pathname);
        return q.fulfill({ status: 204, headers: cors });
      },
    );
  } else if (LOI === 'mat-tra-bai') {
    // Màn báo đã trả bài nhưng máy chủ không ghi gì (trúng thao tác chính của Hành trình #3).
    await c.route(
      (u) => may(u) && /\/admin\/writing\/essays\/[^/]+\/mark-delivered$/.test(u.pathname),
      (q) => {
        if (q.request().method() !== 'POST') return q.fallback();
        daCai.push(new URL(q.request().url()).pathname);
        return q.fulfill({
          status: 200,
          headers: cors,
          contentType: 'application/json',
          body: JSON.stringify({ status: 'delivered', delivered_at: new Date().toISOString() }),
        });
      },
    );
  } else if (LOI === 'mat-tra-ve-lam-tiep') {
    // Màn báo đã trả bài về làm tiếp nhưng máy chủ bỏ qua không đổi DB (trúng thao tác chính của Hành trình #4).
    await c.route(
      (u) => may(u) && /\/cohorts\/[^/]+\/assignments\/[^/]+\/return\/[^/]+$/.test(u.pathname),
      (q) => {
        if (q.request().method() !== 'POST') return q.fallback();
        daCai.push(new URL(q.request().url()).pathname);
        return q.fulfill({
          status: 200,
          headers: cors,
          contentType: 'application/json',
          body: JSON.stringify({ draft_restored: 1, audit_logged: true }),
        });
      },
    );
  } else if (LOI === 'mat-duyet-don') {
    // Màn báo đã duyệt đơn nhưng máy chủ bỏ lệnh ghi (trúng thao tác chính của Hành trình #5).
    await c.route(
      (u) => may(u) && /\/admin\/enrollment-orders\/[^/]+\/confirm$/.test(u.pathname),
      (q) => {
        if (q.request().method() !== 'POST') return q.fallback();
        daCai.push(new URL(q.request().url()).pathname);
        return q.fulfill({
          status: 200,
          headers: cors,
          contentType: 'application/json',
          body: JSON.stringify({ status: 'confirmed', confirmed_at: new Date().toISOString() }),
        });
      },
    );
  } else if (LOI === 'mat-luu-tru') {
    // Màn báo đã lưu trữ hồ sơ nhưng máy chủ trả 204 giả (trúng thao tác chính của Hành trình #6).
    await c.route(
      (u) => may(u) && /\/admin\/students\/[^/]+$/.test(u.pathname),
      (q) => {
        if (q.request().method() !== 'DELETE') return q.fallback();
        daCai.push(new URL(q.request().url()).pathname);
        return q.fulfill({ status: 204, headers: cors });
      },
    );
  } else if (LOI === 'mat-publish') {
    // Máy chủ báo đã publish kỳ thi nhưng không ghi (bước chuẩn bị của Hành trình #7).
    await c.route(
      (u) => may(u) && /\/admin\/mock-exams\/[^/]+$/.test(u.pathname),
      (q) => {
        if (q.request().method() !== 'PATCH') return q.fallback();
        const { pathname } = new URL(q.request().url());
        daCai.push(pathname);
        return q.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify({ id: pathname.split('/').pop(), status: 'published' }) });
      },
    );
  } else if (LOI === 'mat-thu-phan') {
    // Màn báo đã thu phần nhưng máy chủ bỏ lệnh ghi (trúng thao tác chính của Hành trình #7).
    await c.route(
      (u) => may(u) && /\/admin\/mock-exams\/[^/]+\/collect$/.test(u.pathname),
      (q) => {
        if (q.request().method() !== 'POST') return q.fallback();
        const u = new URL(q.request().url());
        daCai.push(u.pathname);
        return q.fulfill({
          status: 202,
          headers: cors,
          contentType: 'application/json',
          body: JSON.stringify({
            section: u.searchParams.get('from_section') || 'listening',
            queued: true,
          }),
        });
      },
    );
  } else if (LOI === 'mat-cong-bo-mock') {
    // Màn báo đã công bố kết quả mock nhưng máy chủ bỏ lệnh ghi (trúng thao tác chính của Hành trình #8).
    await c.route(
      (u) => may(u) && /\/admin\/mock-reviews\/[^/]+\/release$/.test(u.pathname),
      (q) => {
        if (q.request().method() !== 'POST') return q.fallback();
        daCai.push(new URL(q.request().url()).pathname);
        return q.fulfill({
          status: 200,
          headers: cors,
          contentType: 'application/json',
          body: JSON.stringify({
            status: 'released',
            released_at: new Date().toISOString(),
            release_channel: 'in_app',
          }),
        });
      },
    );
  } else if (LOI === 'mat-ghi') {
    // Màn báo xong nhưng máy chủ bỏ lệnh ghi bài giao / đổi hạn.
    await c.route(
      (u) => may(u) && /\/(cohorts\/[^/]+\/assignments|answers|draft)(\/[^/]+)?$/.test(u.pathname),
      (q) => {
        const r = q.request();
        if (!['POST', 'PATCH', 'DELETE'].includes(r.method())) return q.fallback();
        daCai.push(new URL(r.url()).pathname);
        return q.fulfill({
          status: 200,
          headers: cors,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, id: '00000000-0000-4000-8000-00000000dead', updated_at: new Date().toISOString() }),
        });
      },
    );
  } else if (LOI === 'mat-nut') {
    // Làm mất nút hành động trên màn nhân viên.
    await c.addInitScript(() => {
      const hide = () => {
        for (const btn of document.querySelectorAll('button')) {
          if (/^(Giao bài lớp|Đổi hạn|Thêm học viên|Xóa)$/.test((btn.textContent || '').trim())) btn.remove();
        }
      };
      new MutationObserver(hide).observe(document, { childList: true, subtree: true });
      document.addEventListener('DOMContentLoaded', hide);
    });
    daCai.push('dom:hide-staff-buttons');
  } else if (LOI === 'lo-diem') {
    // Học viên thấy điểm/band trước khi nhân viên trả bài.
    await c.route(
      (u) => may(u) && /\/(my-assignments|my-essays|result)/.test(u.pathname),
      (q) => (q.request().method() === 'OPTIONS'
        ? q.fallback()
        : sua(q, (t) => t
          .replaceAll('"overall_band":null', '"overall_band":7.5')
          .replaceAll('"overall_band_score":null', '"overall_band_score":7.5'))),
    );
    // Trang kết quả Writing (hành trình #3): bài chưa trả mà máy chủ gửi như đã trả.
    await c.route(
      (u) => may(u) && /\/writing\/my-essays\/[^/]+$/.test(u.pathname),
      (q) => (q.request().method() === 'OPTIONS'
        ? q.fallback()
        : sua(q, (t) => {
          const body = JSON.parse(t);
          if (!body.essay || body.essay.status === 'delivered') return t;
          body.essay.status = 'delivered';
          body.essay.delivered_at = new Date().toISOString();
          body.feedback = { overallBandScore: 6.5 };
          return JSON.stringify(body);
        })),
    );
  } else if (LOI === 'sai-duong') {
    await c.route(
      (u) => may(u) || u.port === GATEWAY_PORT,
      (q) => (kieu.includes(q.request().resourceType()) && q.request().method() === 'GET'
        ? sua(q, (t) => t
          .replaceAll('/core-player/launch', '/core-player/lanch')
          .replaceAll('/writing/dashboard?view=all&assignment_id', '/writing/dashbord?view=all&assignment_id'))
        : q.fallback()),
    );
  } else if (LOI === 'sai-so') {
    await c.route(
      (u) => may(u) && /\/attempts|\/my-essays\/|\/result/.test(u.pathname),
      (q) => (q.request().method() === 'OPTIONS'
        ? q.fallback()
        : sua(q, (t) => t.replace(/"score":\s*(36|37)\b/g, (_, n) => `"score":${n - 1}`))),
    );
  } else {
    throw new Error('LOI lạ: ' + LOI);
  }
}
