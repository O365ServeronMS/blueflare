# Handoff: mức 1, render blocking (mobile LCP), 2026-12-17

Kế hoạch đang làm dở: xoá file này khi mức 1 đã ship và kiểm xong (CLAUDE.md: `docs/` chỉ chứa kế hoạch đang làm).

## Đã làm (nhánh `stevejobs/jolly-einstein-xrjs81`, tách từ `main` @ `a155a58`)

Phiên cloud thực hiện, **không** có quyền vào VPS (không có Docker, `/opt/stacks`, `~/.claude/reports`, memory
`blueflare-handoff-latest`, production). Vì vậy phiên này chưa đọc `handoff-2026-12-17.md` và `audit-structural.md`
trên VPS. Mọi kiểm tra dưới đây chạy trên bản build standalone cục bộ, gọi một API giả.

- Xoá `frontend/src/app/loading.tsx`.
- Thêm `export const instant = false;` (kèm một dòng lý do) vào `src/app/page.tsx`, `search/page.tsx`,
  `list/[type]/page.tsx`, `person/[slug]/page.tsx`, `movie/[slug]/page.tsx`. Suspense nội bộ của trang phim giữ nguyên.
  Theo tài liệu Next 16.4 (Context7): `instant = false` chỉ bỏ kiểm tra instant-navigation cho segment đó và
  cho phép render chặn. Layout gốc đã có sẵn `instant = false`.
- Sửa các comment và doc từng nhắc tới `loading.tsx`: `frontend/CLAUDE.md` (source map),
  `infra/CLOUDFLARE.md` (lý do TTL ngắn), `src/server/cluster.mjs` (flush), `e2e/fixtures.ts` `streamed()`,
  `e2e/resilience.spec.ts`, `e2e/journeys.spec.ts`. Logic test giữ nguyên: assertion `[200, 404]` + noindex vẫn đúng.

## Hệ quả HTTP (đo cục bộ: bản cũ `main` vs bản mới, cùng API giả)

| Trường hợp | Cũ | Mới |
| --- | --- | --- |
| movie/person/list không tồn tại | 200, noindex, `public … s-maxage=60`, trang 404 | **giống hệt** (vẫn 200, không thành 404 thật) |
| Lỗi API 500 (movie/person/list/search) | 200, Cache-Control như trên, error.tsx render phía client, HTML **không** có noindex | 200, như cũ, error.tsx vẫn hiện, nhưng **HTML thô có `noindex`** |
| Skeleton `aria-busy` trong HTML | có | không còn |
| Kích thước HTML | 83.7 / 64.8 / 46.3 KB (`/`, `/list/phim-le`, `/movie/…`) | 79.7 / 61.1 / 43.5 KB |
| TTFB | 2–6 ms; movie lạnh total ≈ 168 ms (độ trễ API giả 150 ms) | như cũ |

Lý do status không đổi: với `cacheComponents`, `list`/`movie`/`person` vẫn là Partial Prerender (◐ trong
`next build`). Shell tĩnh của root layout được gửi ngay, status đã chốt 200 trước khi `notFound()` chạy.
`instant = false` không tắt shell đó. Vì vậy invariant "Public HTML is HTTP 200…" trong `CLAUDE.md` gốc vẫn đúng.
Check 9 (soft 404) của `prod-tester` cũng không cần sửa.

**Thay đổi SEO, người dùng ĐÃ CHẤP NHẬN (2026-12-17):** khi API lỗi, HTML thô giờ có `<meta name="robots" content="noindex">`.
Lỗi lọt lên root vì không còn boundary `loading.tsx`. Nếu Googlebot crawl đúng lúc API lỗi, trang có thể tạm
rớt index, trong khi bản cũ để trang lỗi indexable. Cloudflare vẫn cache 200 đó tối đa 60 s, như trước.
Cloudflare không cache 5xx vì không có 5xx nào được trả.

## Lighthouse 12.8.2, cục bộ, đo xen kẽ cũ/mới (median; mobile 8 vòng, desktop 3 vòng)

| | score | FCP ms | LCP ms | TBT ms |
| --- | --- | --- | --- | --- |
| mobile `/` | 90 → 90.5 | 1208 → 1208 | 3295 → 3305 | 183 → 163 |
| mobile `/list/phim-le` | 96.5 → 95 | 1059 → 1063 | 2499 → 2430 | 106 → 162 |
| mobile `/movie/phim-1` | 93 → 92 | 1057 → 1060 | 2895 → 3078 | 160 → 164 |
| desktop (cả 3 trang) | 100 → 100 | ≈ 290 | 665–717, chênh ≤ 20 | ≤ 6 |

LCP mobile phân hai cụm (≈ 2.4 s / ≈ 3.1 s) ở cả hai bản, nên chênh lệch trên nằm trong nhiễu. Cục bộ không có lợi đo được.
Giới hạn: API giả nhanh, ảnh `/i/…` không tồn tại nên LCP rơi vào placeholder/chữ. Số thật phải đo image prod
vs bản mới trên VPS.

## Kiểm tra

- `scripts/verify.sh --changed --ci`: 7 pass, 0 fail (vitest, build, coverage, compose, docs…).
- **Chưa chạy:** `scripts/e2e.sh` (cần Docker), agent advisor, deploy, `prod-tester quick`, Lighthouse production.

## Prompt cho phiên tiếp theo (chạy trên VPS, repo `/home/ubuntu/blueflare`)

```text
Blueflare: tiếp "mức 1: render blocking". Đọc docs/handoff-2026-12-17-muc1.md trên nhánh
stevejobs/jolly-einstein-xrjs81 (git fetch origin stevejobs/jolly-einstein-xrjs81). Đọc thêm memory
blueflare-handoff-latest, ~/.claude/reports/blueflare/handoff-2026-12-17.md (mục "Mức 1") và
~/.claude/reports/blueflare/perf-2026-12-17/audit-structural.md. Kiểm lại git và container trước khi tin.

1. Chép handoff-2026-12-17.md và perf-2026-12-17/audit-structural.md vào docs/ của nhánh. Đọc trước,
   bỏ mọi secret/host nội bộ. Commit và push.
2. Đối chiếu kết luận "status vẫn 200 + noindex; HTML lỗi API thêm noindex" trên container thử dựng
   từ nhánh này (chặn api để có CatalogHttpError). Đọc header Cache-Control và CF-Cache-Status.
3. Lighthouse 12.8.2 xen kẽ image prod hiện tại vs bản mới: mobile 8 + desktop 3 vòng,
   `/`, `/list/phim-le`, `/movie/<slug thật>`. Báo số.
4. Việc noindex khi lỗi API: tôi đã chấp nhận. Báo số Lighthouse; nếu có hành vi người dùng/SEO
   đổi ngoài những gì file này ghi, CHỜ tôi duyệt.
5. Rồi: scripts/verify.sh --changed, scripts/e2e.sh, agent advisor. Xanh thì merge vào main,
   push, scripts/deploy.sh frontend, prod-tester quick, Lighthouse production (median 6, mobile+desktop),
   nhắc tôi purge Cloudflare. Xoá file handoff này khi xong.

Ràng buộc: ảnh giữ Q75. Không đề xuất lại ảnh chung domain, bớt preload font, Lighthouse trong CI,
mức 2/mức 3. Không sửa bug sendCached của api trừ khi tôi bảo.
```
