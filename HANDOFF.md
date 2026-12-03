# Bàn giao & Trạng thái Sống (`HANDOFF.md`)

**Nguồn sự thật duy nhất (Single Source of Truth) cho trạng thái công việc, brainstorm, quyết định, backlog và DB/feature flags của toàn dự án Aver Learning đã được chuyển về repo tiến độ dùng chung [`aver-tien-do`](https://github.com/andyvinhtran1212-netizen/aver-tien-do)** (trên Mac mini: `/Volumes/Kingston SSD/Code/AVER-TIEN-DO`).

> Mục tiêu: mọi team (`Claude`, `Codex`, `Antigravity`, `Grok`) và Andy đọc/ghi cùng một chỗ, không phải mở PR code hay chạy `pytest` chỉ để cập nhật tài liệu bàn giao, và không xảy ra lệch bản giữa nhiều nơi.

## Thứ tự đọc khi bắt đầu ca (3 bước)

1. **`aver-tien-do/00-NOW.md`** — Trạng thái sống hiện tại (`main`, `staging`, số PR mở), các đội đang chạy/tạm ngưng, danh sách **ĐANG CHỜ ANDY**, top 3 việc tiếp theo.
2. **`aver-tien-do/02-DECISIONS.md`** & **`aver-tien-do/04-DB-AND-FLAGS.md`** — Quyết định chính thức của Andy (`D-xxx`) và bảng sự thật migration/feature flags có gắn nhãn `[ĐÃ ĐỌC DB]` / `[ĐỘI BÁO]` / `[CHƯA ÁP]`.
3. **`aver-tien-do/mang/<mảng>.md`** + kiến trúc ổn định tại [CONTEXT.md](CONTEXT.md), [AGENTS.md](AGENTS.md), [docs/AGENT_WORKFLOW.md](docs/AGENT_WORKFLOW.md).

## Liên kết nhanh sang `aver-tien-do`

- [Tổng quan & Bảng cấu trúc (`README.md`)](https://github.com/andyvinhtran1212-netizen/aver-tien-do/blob/main/README.md)
- [Trạng thái sống (`00-NOW.md`)](https://github.com/andyvinhtran1212-netizen/aver-tien-do/blob/main/00-NOW.md)
- [Sổ Brainstorm của Andy (`01-BRAINSTORM.md`)](https://github.com/andyvinhtran1212-netizen/aver-tien-do/blob/main/01-BRAINSTORM.md)
- [Nhật ký bàn giao theo ca (`handoffs/`)](https://github.com/andyvinhtran1212-netizen/aver-tien-do/tree/main/handoffs)
- [Gói Go, nghiệm thu & checklist promote (`releases/`)](https://github.com/andyvinhtran1212-netizen/aver-tien-do/tree/main/releases)
- [Quy trình vào ca / ra ca (`BAN-GIAO.md`)](https://github.com/andyvinhtran1212-netizen/aver-tien-do/blob/main/BAN-GIAO.md)
