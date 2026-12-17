# Audit: "đổi cấu trúc" để mobile Lighthouse ổn định ≥ 90 (2026-12-17)

Bản chép (đã bỏ đường dẫn nội bộ) từ báo cáo VPS, để phiên ship mức 1 có bối cảnh; xoá cùng `handoff-2026-12-17-muc1.md`.

Bối cảnh: prod `a155a58`, mobile trung vị 6 lần: home 89, list 84–90, movie 88–89 (trôi ±3–5 giữa các lô).

## Thời gian đi đâu (prod, median 6 lần, mobile giả lập ×4 CPU)

| trang | TTFB | Load Delay | Load Time | Render Delay | main thread |
|---|---|---|---|---|---|
| home | 487 | 476 | 313 | **2455** | Script Evaluation 621 ms, Other 514 |
| list | 470 | **1558** | 860 | 1283 | Script Evaluation 513 ms |
| movie | 479 | **1560** | 651 | 1342 | Script Evaluation 570 ms |

- Script nặng nhất: `13qw…js` (react-dom + RSC client, 230 KB thô) ~500 ms; `2iil…js` (router Next, 165 KB) ~200 ms.
  Framework tổng ~455 KB thô; JS của app còn ~70 KB.
- RSC payload trong HTML trang chủ: 49 KB (giải mã); synopsis chỉ 7 KB.
- Cả 3 trang stream qua `src/app/loading.tsx`: nội dung nằm trong `<div hidden id="S:0">` rồi được script inline đổi vào;
  bản HTML Cloudflare cache được render lúc origin "lạnh" nên preload ảnh LCP nằm ở byte 21K/68K/36K, sau script.

## Giới hạn trên đã đo (prod, 4 vòng)

| bỏ… | home | list | movie |
|---|---|---|---|
| (hiện tại) | 87 | 89 | 89 |
| JS của app (giữ framework) | 90 | 88 | 90 |
| toàn bộ JS | 96 | 93 | 97 |

## Các mức thay đổi

### Mức 1: vẫn Next App Router, đổi cách render (đã đo một phần)
- **S1 Render blocking:** xoá `src/app/loading.tsx`, `export const instant = false` ở 5 page dùng `connection()`.
  Local xen kẽ 6 vòng: home 91→93 (SI 1,62→0,92 s), list 89→89, movie 91→92; TTFB +20–40 ms; mất skeleton khi tải.
  Làm HTML ổn định (preload LCP luôn trong `<head>`, không còn segment ẩn).
- Đã làm/đo: bỏ tailwind-merge, hoãn 3 rail (+1); bớt preload font (−3, bỏ).
- **Chất lượng ảnh LCP** (`backend/src/images.js` quality 75): pha Load Time 0,65–0,86 s; chưa đo; ước +1–2;
  phải tái tạo cache ảnh, không đổi invariant (vẫn 2 biến thể).

### Mức 2: đổi runtime phía client (không khuyến nghị)
- **Hoãn khởi động Next tới tương tác/idle** (balancer viết lại thẻ script): Lighthouse ≈ mức "không JS" (93–97),
  nhưng menu/tìm kiếm/hero/yêu thích chết tới khi chạm; INP xấu; không được Next hỗ trợ, vỡ khi nâng Next;
  bản chất là làm đẹp số lab.
- **Pages Router / Preact:** Pages Router vẫn hydrate cả trang (lợi nhỏ, viết lại lớn); Preact không chạy với App Router (RSC cần React 19).

### Mức 3: đổi kiến trúc trang public
- **Islands:** home/list/movie/person trả HTML server (React chỉ render phía server, không bootstrap client) + vài script
  nhỏ cho menu, tìm kiếm, hero, nút yêu thích, mũi tên rail; player trang phim nạp khi bấm Phát.
  Trần ~93–97. Phải viết lại phần tương tác (GlobalNav, SearchSuggest, HeroSlider, LocalMovieActions, đồng bộ
  localStorage/tài khoản), hai mô hình song song, đổi invariant "Next 16 + React 19 App Router" ở CLAUDE.md.
  Rủi ro và chi phí bảo trì cao nhất.

## Đo lường
- Lab mobile trôi ±3–5 giữa các lô dù median 6 → mục tiêu "≥ 90 ổn định" nằm sát nhiễu khi trung bình ~89–92.
- Không có số người dùng thật (`no-transform` chặn RUM Cloudflare). DESIGN.md đặt mục tiêu theo Web Vitals thật
  (LCP < 2,5 s, CLS < 0,1, INP < 200 ms); một beacon web-vitals nhỏ về API sẽ cho số đó.
