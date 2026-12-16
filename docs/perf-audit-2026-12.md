# Audit hiệu năng trang chủ phim.bluesia.net (2026-12-16)

> Vị trí file: `CLAUDE.md` gốc ghi "không có thư mục `docs/`; nếu có thì chỉ chứa kế hoạch đang
> thực hiện". Báo cáo này nằm ở `docs/` vì Steve yêu cầu đúng đường dẫn này (`verify.sh` cảnh báo
> "not in the CLAUDE.md documentation map", là cảnh báo đã biết). Sau khi deploy xong, chuyển phần
> cần giữ vào doc chủ đề rồi xoá file này.

Branch `perf/home-audit-20261216` (worktree `/home/ubuntu/blueflare-perf`), tách từ `f19cd06`, đúng
bản đang chạy production. Chưa push, chưa merge, chưa deploy. Production không bị đụng tới (xem
[Dọn dẹp](#dọn-dẹp-và-production)).

## Tóm tắt

- **Nguyên nhân gốc của Speed Index 13–14 s:** khách vãng lai nhận 401 từ `/api/me`, và hai nơi gọi
  (`useAccount` của GlobalNav, `movie-store.refresh()`) bỏ body không đọc. Chrome không coi request
  đó là xong, nên Lighthouse chờ tới trần 45 s. Trong 45 s đó hero xoay 6 lần, SI đọc 14 s. Lỗi này có
  từ `45da65d` (2026-09-30), khớp lúc điểm tụt. Sửa bằng cách đọc body: trace kết thúc ở 2,9 s
  thay vì 45 s.
- **Trước → sau** (bản thử, median): mobile **67 → 82**, desktop **87 → 98**; SI mobile
  **14,35 → 1,89 s**; FCP mobile 1,67 → 0,94 s; dung lượng tải mobile 1121 → 464 KB; CLS
  0,048 → 0. Cảnh báo "page loaded too slowly": 10/10 → 0/13.
- **Giữ 4 commit:** sửa đọc body (A), hero autoplay trì hoãn (B, theo quyết định của Steve), nén
  br/gzip trong balancer (C; HTML trang chủ giảm từ 190 KB xuống 23,6 KB), và ở đợt 2 là gộp
  `/api/me` (một request mỗi trang thay vì hai).
- **Đã thử và bỏ 2 thay đổi:** preconnect `img.bluesia.net` và bỏ preload font. Đo theo khối thì
  có vẻ mỗi thay đổi +4 điểm, nhưng đo xen kẽ 8 vòng thì không hơn (chi tiết ở dưới).
- Điểm mobile giờ bị giới hạn bởi TBT, không còn bởi SI. Đợt 2 cho thấy TBT đến từ runtime
  Next/React chứ không phải code ứng dụng; xem [Đợt 2](#đợt-2-các-đề-xuất-steve-duyệt-2026-12-16).

## Phương pháp đo

- **Bản thử:** image `bf-perf:<tag>` build từ đúng cây mã của từng bước, chạy container `bf-perf-app`
  trên `127.0.0.1:3300` (3100 là frontend production). Container cùng mạng `blueflare_backend` với
  API production (chỉ đọc), env là bản sao các key frontend không bí mật của production. Ảnh vẫn lấy
  từ `https://img.bluesia.net` thật (qua Cloudflare), như người dùng thật.
- **Lighthouse:** 12.8.2 + Chromium 156 trong container `bf-lighthouse:tmp`, cấu hình mặc định
  (mobile: Moto G Power, 4G chậm giả lập, CPU ×4; desktop: `--preset=desktop`), chỉ hạng mục
  performance. Không sniff UA, không nhận diện Lighthouse.
- **Hai kiểu đo:**
  - *Theo khối*: 5 mobile + 5 desktop liên tiếp cho mỗi bản, lấy median.
  - *Xen kẽ*: mỗi vòng chạy 1 lần cho từng bản (khởi động lại container giữa các lần), 5–8 vòng,
    lấy median.

  Hai cách cho kết quả khác nhau ±4–5 điểm vì máy đo và mạng tới `img.bluesia.net` trôi theo thời
  gian (`benchmarkIndex` 1650–1850). Vì vậy mọi kết luận về thay đổi nhỏ đều dựa trên đo xen kẽ.
- **Dữ liệu thô:** JSON nằm ở `/tmp/bf-lh/out/<cấu hình>/{mobile,desktop}-N.json` (`il*-` là đo xen
  kẽ, `diag-*` là lần chạy có `--save-assets` kèm trace). Bảng ở báo cáo này tính bằng
  `node /tmp/bf-lh/agg.mjs`. Filmstrip lưu ở `~/.claude/reports/blueflare/perf-2026-12-16/`.
  Lưu ý `/tmp` mất khi reboot.

## Nguyên nhân gốc: Speed Index 13–14 s

### Triệu chứng

Mọi lần đo trên `f19cd06` (bản thử 10/10, production qua Cloudflare 5/5) đều có cảnh báo "The page
loaded too slowly to finish within the time limit", và trace chạy tới trần 45 s (`observedTraceEnd`
= 45,0 s). Trong 45 s đó hero xoay mỗi 7 s, mỗi lần tải một backdrop mới và vẽ lại vùng lớn nhất
màn hình. Ảnh chụp cuối của Lighthouse vì thế là một phim khác hẳn phim lúc mở trang. Speed Index là
diện tích "chưa xong" theo thời gian, nên một trang không đứng yên suốt 45 s cho SI 14 s dù FCP chỉ
1,7 s. CLS 0,048 cũng đến từ các lần đổi slide đó.

### Vì sao trace không kết thúc

Lighthouse chỉ dừng ghi khi không còn request quan trọng nào đang chạy (`resolveOnCriticalNetworkIdle`).
Log `--verbose` cho thấy load, FCP và network-idle đều đến ở khoảng 1 s, **riêng critical-network-idle
không bao giờ đến**. Devtools log có hai `fetch /api/me` (ưu tiên High), khách nhận 401, và **không có
`loadingFinished` hay `loadingFailed`**:

```
f19cd06:      /api/me 401 gửi +980 ms  không bao giờ kết thúc
              /api/me 401 gửi +1138 ms không bao giờ kết thúc
sau sửa (A):  /api/me 401 gửi +366 ms  loadingFinished +392 ms
              /api/me 401 gửi +427 ms  loadingFinished +451 ms
```

Server không có lỗi: `curl --raw` nhận đủ body chunked 24 byte cùng chunk kết thúc `0\r\n\r\n`
trong 16 ms. Lỗi nằm ở phía trình duyệt: Chrome chỉ báo một `fetch()` là xong khi body đã được đọc.
Cả hai nơi gọi đều bỏ body khi `!res.ok`:

- `components/useAccount.ts` (GlobalNav): `if (!res.ok) return { next: "guest" … }`.
- `lib/movie-store.ts`, hàm `refresh()` (thư viện cục bộ): `res.ok ? await res.json() : null`.

Hai request đến từ hai module, mỗi module gọi một lần, chứ không phải một module gọi trùng. Gộp hai
lần gọi thành một là một đề xuất ở cuối báo cáo.

### Bằng chứng: mỗi yếu tố tự nó đủ để sửa SI

Lần chạy có `--save-assets` (mobile) và đo theo khối:

| bản | /api/me | trace kết thúc | last visual change | cảnh báo | SI mobile | điểm mobile/desktop |
|---|---|---|---|---|---|---|
| `f19cd06` | treo | 45,0 s | 43,3 s | 5/5 | 14,37 s | 69 / 87 |
| chỉ tắt xoay hero (thí nghiệm, không commit) | treo | 45,0 s | 2,1 s | 5/5 | 2,01 s | 81 / 97 |
| chỉ sửa đọc body (bước A) | xong ở +0,4 s | 2,9 s | 0,4–2,2 s | 0/5 | 2,06 s | 79 / 97 |

SI chỉ sụp khi **có cả hai yếu tố cùng lúc**: request treo kéo trace ra 45 s, và hero xoay biến 45 s
đó thành "trang vẫn đang thay đổi".

### Dòng thời gian

Lịch sử cũ nằm ở `~/backups/blueflare-history-2026-12-14/blueflare-github-mirror.git`.

| commit | ngày | thay đổi |
|---|---|---|
| `376dbd9` | 2026-05-30 | hero tự xoay 7 s |
| `b4a5320` | 2026-09-06 | crossfade `bf-hero-layer`/`is-active` |
| `45da65d` | 2026-09-30 | PLAN-006: `useAccount` và `movie-store` gọi `/api/me` |

Điểm vẫn tốt ngày 11/9 và 25/9, tức là sau khi đã có xoay và crossfade. Điểm tụt từ 2/10, ngay sau
`45da65d`. Giả thuyết "hero xoay làm hỏng SI" vì thế chỉ đúng một nửa: xoay làm SI phình ra, nhưng
chỉ từ khi `/api/me` khiến trace không dừng. Trước đó trace kết thúc ở khoảng 3 s, trước lần xoay
đầu tiên.

## Trước / sau

| cấu hình | chế độ | n | điểm (min–max) | FCP | LCP | TBT | SI | CLS | trace kết thúc | cảnh báo chậm | tải KB |
|---|---|---|---|---|---|---|---|---|---|---|---|
| production qua Cloudflare (f19cd06) | mobile | 5 | 69 (66–73) | 2,35 s | 4,64 s | 175 ms | 13,65 s | 0,027 | 45,0 s | 5/5 | 1127 |
| production qua Cloudflare (f19cd06) | desktop | 5 | 86 (86–87) | 0,62 s | 1,43 s | 13 ms | 4,89 s | 0,008 | 45,0 s | 5/5 | 1337 |
| bản thử f19cd06 | mobile | 10 | 67 (62–72) | 1,67 s | 4,69 s | 229 ms | 14,35 s | 0,048 | 45,0 s | 10/10 | 1121 |
| bản thử f19cd06 | desktop | 10 | 87 (86–88) | 0,38 s | 1,27 s | 14 ms | 5,00 s | 0,014 | 45,0 s | 10/10 | 1326 |
| **bản thử HEAD (A+B+C)** | mobile | 13 | **82** (77–89) | 0,94 s | 3,95 s | 200 ms | **1,89 s** | 0,000 | 3,0 s | 0/13 | 464 |
| **bản thử HEAD (A+B+C)** | desktop | 5 | **98** (98–99) | 0,26 s | 1,13 s | 7 ms | **0,73 s** | 0,000 | 3,0 s | 0/5 | 653 |

Filmstrip (`~/.claude/reports/blueflare/perf-2026-12-16/filmstrip.png`) lấy khung hình từ trace ở
các mốc 0,25 / 0,5 / 1 / 1,5 / 2 / 3 / 7,5 / 15 / 30 / 44 s:

- Bản trước để màn hình trắng tới 0,5 s; bản sau đã có khung trang tối ngay từ 0,25 s.
- Từ 1 s trở đi, bố cục, font và hero của hai bản giống hệt nhau. Không có thay đổi hình ảnh ngoài ý
  muốn.
- Bản trước đổi phim ở 15 / 30 / 44 s, nên ảnh chụp cuối là một phim khác. Bản sau dừng trace ở
  3 s, và ảnh chụp cuối trùng với khung hình ở 1 s.

Dự đoán cho Cloudflare Synthetic sau deploy: hết cảnh báo, SI mobile khoảng 2 s, mobile khoảng
78–88, desktop khoảng 97–99. FCP qua Cloudflare sẽ cao hơn bản thử khoảng 0,5–0,7 s như trước giờ
(TTFB thêm chặng edge).

## Kết quả từng bước

### Đo theo khối (median 5 lần, chạy nối tiếp nhau)

| bước | chế độ | điểm (min–max) | FCP | LCP | TBT | SI | trace kết thúc | tải KB |
|---|---|---|---|---|---|---|---|---|
| f19cd06 (base2) | mobile | 69 (67–72) | 1,67 s | 4,77 s | 156 ms | 14,37 s | 45,0 s | 1124 |
| f19cd06 (base2) | desktop | 87 (86–88) | 0,38 s | 1,27 s | 12 ms | 4,98 s | 45,0 s | 1325 |
| A: + đọc body /api/me | mobile | 79 (75–82) | 1,67 s | 4,77 s | 239 ms | 2,06 s | 2,9 s | 617 |
| A | desktop | 97 (89–98) | 0,38 s | 1,22 s | 9 ms | 0,73 s | 3,0 s | 818 |
| B: + hero trì hoãn | mobile | 80 (67–83) | 1,67 s | 4,54 s | 152 ms | 2,11 s | 2,9 s | 615 |
| B | desktop | 97 (91–98) | 0,39 s | 1,18 s | 18 ms | 0,75 s | 3,0 s | 816 |
| C: + nén | mobile | 84 (79–88) | 0,92 s | 3,87 s | 217 ms | 1,69 s | 3,0 s | 453 |
| C | desktop | 98 (92–99) | 0,26 s | 1,10 s | 15 ms | 0,69 s | 3,0 s | 653 |
| D: + preconnect (đã bỏ) | mobile | 88 (83–89) | 1,22 s | 3,74 s | 158 ms | 1,24 s | 2,8 s | 453 |
| D | desktop | 98 (97–99) | 0,27 s | 1,13 s | 8 ms | 0,67 s | 3,0 s | 653 |
| E: + bỏ preload font (đã bỏ) | mobile | 92 (85–93) | 0,92 s | 2,97 s | 181 ms | 1,73 s | 3,0 s | 447 |
| E | desktop | 99 (97–99) | 0,35 s | 0,98 s | 2 ms | 0,73 s | 3,2 s | 647 |

### Đo xen kẽ (mobile, median), dùng để quyết giữ hay bỏ

| so sánh | vòng | điểm | FCP | LCP | TBT | SI | tải KB |
|---|---|---|---|---|---|---|---|
| B | 8 | 82 (71–84) | 1,68 s | 4,35 s | 177 ms | 2,09 s | 628 |
| HEAD = B + nén | 8 | 82 (77–86) | 0,94 s | 4,08 s | 315 ms | 1,93 s | 464 |
| C | 8 | 87 (79–89) | 0,94 s | 3,73 s | 174 ms | 1,83 s | 464 |
| D = C + preconnect | 8 | 84 (76–91) | 0,95 s | 3,99 s | 216 ms | 1,76 s | 464 |
| E = D + bỏ preload font | 8 | 87 (60–90) | 0,93 s | 3,75 s | 200 ms | 1,78 s | 458 |

LCP quan sát (không giả lập), median 8 vòng: C 590 ms, D 609 ms, E 609 ms.

### Đọc số

- **A** là thay đổi quyết định: SI 14,4 → 2,1 s, +10 điểm mobile, +10 desktop.
- **B** không đổi điểm khi đã có A, vì trace dừng ở 2,9 s, trước lần xoay đầu tiên (7 s). B vẫn được
  giữ vì ba lý do:
  - Đó là quyết định của Steve.
  - Nó chặn các trace dài bất thường. Một lần đo có poster bị nghẽn mạng 22 s giữ trace tới 25 s, và
    với độ trễ autoplay 15 s thì hero xoay ở giây 20,5 (desktop còn 92 điểm). Vì vậy độ trễ được nâng
    lên 30 s.
  - Người dùng thật không tốn băng thông tải backdrop khi tab ẩn hoặc hero đã cuộn khỏi màn hình.
- **C** giảm FCP 0,74 s, LCP 0,27 s và 164 KB mỗi lần xem, nhưng **điểm không tăng** (xen kẽ 82 → 82).
  Lý do: TBT chỉ đếm long task trong cửa sổ FCP→TTI. FCP đến sớm hơn thì cửa sổ mở sớm hơn, trong khi
  lượng việc main thread không đổi (2,10 so với 2,21 s, cùng số long task; TTI còn sớm hơn,
  4,70 → 4,22 s). Lợi ích của C là cho người dùng chứ không phải cho điểm.
- **D và E** chỉ có vẻ tốt khi đo theo khối (84 → 88 → 92). Đo xen kẽ cho 87 / 84 / 87, và LCP quan
  sát không khác nhau, nên mức tăng ở đo theo khối là do drift. Vì thế bỏ cả hai (xem
  [Đã thử, không giữ](#đã-thử-không-giữ)).

## Các thay đổi trên branch

| commit | nội dung |
|---|---|
| `a07176f` fix(frontend) | `discardBody()` trong `lib/utils.ts`; đọc body ở mọi nhánh `!res.ok` trên đường tải trang (`useAccount`, `movie-store`: me, danh sách, import, cards). Có test chứng minh `bodyUsed` (fail khi bỏ fix). |
| `e1aaa3e` perf(hero) | `HeroSlider`: autoplay bắt đầu ở tương tác đầu tiên (pointer, phím, chạm, wheel, cuộn) hoặc 30 s sau `load` + idle. Dừng khi tab ẩn hoặc hero ra khỏi khung nhìn (IntersectionObserver). Ảnh kế tiếp được tải và `decode()` 2 s trước khi đổi slide, chưa xong thì chờ. Reduced motion vẫn không xoay. 7 test jsdom. `frontend/DESIGN.md`: thêm 1 dòng. |
| `4ae9c80` perf(frontend) | `cluster.mjs` nén br q5 / gzip 6 các response văn bản chưa nén: flush mỗi chunk để không giữ shell stream; `Vary: Accept-Encoding` cả với bản không nén; ETag yếu. Bỏ qua HEAD, 204/206/304, body đã encode (JS/CSS Next tự gzip), kiểu nhị phân, body < 1 KB. Client bỏ đi giữa chừng thì huỷ encoder và request upstream. Thêm 7 test. `frontend/CLAUDE.md` và `infra/CLOUDFLARE.md`: mỗi file 1 chỗ. |
| `e631fb0` perf(frontend) | đợt 2, #2: một request `/api/me` mỗi lần tải trang (`lib/account-me.ts`); 5 test mới. |
| (commit docs) | báo cáo này |

Kích thước response qua balancer (bản HEAD):

| route | không nén | br |
|---|---|---|
| `/` | 191,8 KB | 23,6 KB (nén một lần q5: 23,2 KB, nên flush theo chunk chỉ tốn khoảng 1,5%) |
| `/movie/<slug>` | 89,3 KB | 13,6 KB |
| `/list/phim-le` | 102,7 KB | 11,9 KB |

TTFB không đổi (8–11 ms). Vì sao làm ở balancer: `Cache-Control: no-transform` (đặt để chặn
Cloudflare chèn RUM) làm Next, Caddy `encode` và Cloudflare đều bỏ qua nén. Docs Cloudflare
(Compression; Cache-Control "Interaction with other Cloudflare features") xác nhận rằng khi có
`no-transform`, Cloudflare không tự nén, nhưng body đã nén từ origin thì được chuyển nguyên tới khách.
Cloudflare luôn xin origin với `accept-encoding: br, gzip`.

## Đã thử, không giữ

Hai commit này vẫn lấy lại được qua reflog của worktree cho tới khi git gc.

| thay đổi | ref | đo theo khối (mobile) | đo xen kẽ (mobile) | lý do bỏ |
|---|---|---|---|---|
| `preconnect(img.bluesia.net)` trong layout (Next gửi thành header `Link: <…>; rel=preconnect`) | `e4b47e2` | 84 → 88 | C 87 → D 84; LCP quan sát 590 → 609 ms | Không có lợi đo được. Khi HTML đã nén, thẻ preload hero nằm trong khoảng 3 KB đầu nên kết nối tới host ảnh đã mở sớm. |
| `preload: false` cho Be Vietnam Pro (bỏ 8 thẻ preload, ~74 KB) | `17f0527` | 88 → 92 | D 84 → E 87 (bằng C) | Không hơn C, mà có giá: trên mạng chậm, chữ sẽ hiện font fallback một nhịp rồi mới đổi font. |

Thí nghiệm "tắt hẳn xoay" (`/tmp/bf-lh/src-norotate`) chỉ để kiểm chứng nguyên nhân, không commit.

## Đợt 2: các đề xuất (Steve duyệt 2026-12-16)

Steve duyệt làm #1, #2, #4, #5 và bỏ #3 (biến thể ảnh thứ ba: chỉ lợi băng thông desktop, khoảng
240 KiB ở màn hình đầu, gần như không đổi điểm; cần +0,6 GB đĩa và phải sửa invariant). Mỗi thay đổi
được đo xen kẽ 8 vòng, mobile (`/tmp/bf-lh/out/il4-*`):

| bản | điểm (min–max) | LCP | TBT | SI | việc main thread | LCP quan sát | request /api/me | HTML br |
|---|---|---|---|---|---|---|---|---|
| h0 = HEAD trước đợt 2 | 85 (81–89) | 3,76 s | 217 ms | 1,85 s | 2,31 s | 611 ms | 2 | 23,6 KB |
| #2 gộp /api/me | 85 (70–90) | 3,70 s | 228 ms | 1,92 s | 2,24 s | 621 ms | **1** | 23,6 KB |
| #2 + #1 SectionRow render ở server | 83 (76–89) | 3,81 s | 269 ms | 1,90 s | 2,28 s | 631 ms | 1 | 27,1 KB |
| #2 + #1 + #4 `experimental.inlineCss` | 82 (76–87) | 3,38 s | 365 ms | 1,43 s | 2,69 s | 416 ms | 1 | 37,3 KB |

- **#2: giữ (`e631fb0`).** `lib/account-me.ts` cho GlobalNav và movie-store dùng chung câu trả lời
  của lần tải trang. Lần hỏi lại (focus cửa sổ, đổi đường dẫn phía client) vẫn gửi request mới. Điểm
  không đổi, nhưng mỗi trang bớt một round trip và một lượt proxy + API.
- **#1: không giữ.** Đã thử tách `SectionRow` thành phần server (tiêu đề và thẻ phim) cộng một island
  client `RailScroller`, để khoảng 100 `MovieCard` không phải hydrate dưới dạng component client.
  - Kết quả: việc main thread không giảm (2,24 → 2,28 s), còn HTML tăng 192 → 331 KB thô (br
    +3,5 KB), vì thẻ phim nằm trong RSC payload dưới dạng cây phần tử.
  - Phân tích long task cho thấy TBT đến từ runtime của framework: chunk router App Router của Next
    khoảng 300 ms và React DOM khoảng 530 ms (giả lập CPU ×4), không phải từ component của ứng dụng.
  - Trang có 1408 phần tử DOM. Muốn giảm TBT thật sự thì phải bớt nội dung (ít rail hoặc ít thẻ hơn ở
    lần tải đầu), và đó là quyết định sản phẩm.
- **#4: không giữ.** `experimental.inlineCss` cho LCP thật nhanh hơn 0,2 s và SI giả lập 1,9 → 1,4 s,
  nhưng có nhiều cái giá:
  - CSS bị nhân đôi (một bản trong `<style>`, một bản trong RSC): HTML thô 331 → 467 KB, br +10 KB mỗi
    trang, và không cache riêng được cho khách quay lại.
  - Main thread +0,4 s, TBT 269 → 365 ms; điểm không tăng (83 → 82).
  - Tính năng vẫn là experimental.
- **#5: để nguyên `browserslist`.** Build thử với target mặc định của Next 16 (chrome 111 / safari
  16.4) thì các polyfill bị Lighthouse đánh dấu (`Array.prototype.at`, `Object.hasOwn`, `flat`…) vẫn
  còn, vì đó là polyfill luôn-bật của Next. Tổng JS gzip chỉ giảm 1,7 KB (0,5%), trong khi sẽ mất hỗ trợ
  iOS 14–16.3. `browserslist` hiện tại có từ commit đầu (`376dbd9`), giữ nguyên.

## Còn lại (chưa làm)

1. **TBT** chỉ còn giảm được bằng cách bớt DOM ở lần tải đầu, chẳng hạn ít rail hơn hoặc ít thẻ mỗi
   rail hơn (`HOME_SECTION_LIMIT`, giới hạn 12 cho các rail sau), hoặc render các rail dưới màn hình đầu
   sau tương tác. Đây là quyết định về nội dung trang chủ.
2. **Biến thể ảnh thứ ba:** Steve đã quyết không làm (2026-12-16).
3. **Nghẽn ảnh lẻ tẻ:** khoảng 2/150 lần đo có một ảnh `img.bluesia.net` mất 7–22 s, dù Cloudflare
   báo HIT (age 4–5 ngày). Nhiều khả năng do mạng giữa VPS và edge, không phải code.

## Kiểm tra đã chạy

- **Unit test:**
  - `npx vitest run` cho các file liên quan; `npm test` toàn bộ: **42 file, 573 test pass**.
  - Test mới: HeroSlider 7, cluster 7, GlobalNav 1, movie-store 1.
  - Hai test đọc body đã được chạy với mã cũ để chắc chắn chúng fail khi chưa có fix.
- **Build:** `npm run build` pass. Mỗi image bước (norotate, a–e, final, final2) cũng đã chạy
  `next build` thành công trong Docker.
- **`scripts/verify.sh --changed`:** 9 pass, 0 fail, 1 warn (docs map, chính file này). Lần chạy này
  diễn ra trên cây mã còn có D/E; sau khi bỏ D/E đã chạy lại `npm test` và `npm run build`.
- **E2E:** `scripts/e2e.sh` (container Playwright đã pin, trên bản HEAD): **90 pass, 1 skip** (skip có
  chủ đích, test tab nav chỉ chạy trên desktop). Gồm cả 14 baseline visual. Lần chạy đầu fail vì thiếu
  `backend/node_modules` (`pg`); đã `npm ci` trong `backend/` của worktree rồi chạy lại.
- **curl trên :3300 (bản HEAD):** mọi route trả mã đúng, và đều nhận br khi client gửi
  `accept-encoding: br`:
  - 200: `/`, `/movie/ngay-toi-te`, `/list/phim-le`, `/list/phim-bo?page=2`, `/search?keyword=a`,
    `/person/jake-szymanski-1061773`, `/favorites`, `/login`; RSC `/list/phim-le?_rsc`
    (`text/x-component`, br 6,4 KB).
  - 401: `/api/me`. 404: `/no-such-page`.
  - `/manifest.webmanifest` (443 B) không nén, đúng ngưỡng 1 KB.
  - JS/CSS `/_next/static` vẫn là gzip do Next tự nén, balancer chuyển nguyên.
- **Log:** `docker logs bf-perf-app` không có dòng error/warn/unhandled ở bất kỳ bản nào đã chạy.
- **Filmstrip trước/sau:** xem [Trước / sau](#trước--sau).
- **Đợt 2 (`e631fb0`):**
  - `scripts/verify.sh --changed`: 8 pass, 0 fail (vitest kèm coverage, build, smoke).
  - `scripts/e2e.sh`: 90 pass, 1 skip. Hai lần thử đầu bị cơ chế bảo vệ RAM của script từ chối
    (MemAvailable < 2,5 GB vì production và các phiên khác dùng chung host); chạy được khi RAM trống lại.
  - Test mới: `lib/account-me.test.ts` (4) và một test movie-store dùng chung request với GlobalNav.

## Deploy và rollback (Steve làm tay)

1. **Đợi phiên tái cấu trúc docs** (đang sửa `main` trong thư mục live) commit xong.
2. **Merge vào `main`:**
   `git -C /home/ubuntu/blueflare merge perf/home-audit-20261216`. Có thể **conflict ở 3 file docs**
   vì phiên kia đã viết lại chúng. Khi gặp conflict, giữ bản mới của phiên docs, rồi thêm lại đúng ý
   sau vào chỗ tương ứng:
   - `frontend/CLAUDE.md`, dòng `src/server/cluster.mjs` trong bảng: "br/gzip-compresses text
     responses that arrive uncompressed (`no-transform` makes Next, Caddy and Cloudflare skip it)".
   - `infra/CLOUDFLARE.md`, phần Cache boundaries cạnh `no-transform`: "`no-transform` also stops
     Next, Caddy's `encode` and Cloudflare from compressing these documents, so the frontend balancer
     sends them br/gzip itself; Cloudflare passes an origin-encoded body through unchanged."
   - `frontend/DESIGN.md`, cạnh dòng reduced motion của hero: "Hero rotation (7 s) starts only after
     the first interaction, or 30 s after `load` plus idle; it pauses while the tab is hidden or the
     hero is off screen, and each next backdrop is fetched and decoded 2 s before it shows."
3. **Push `main`** và chờ CI xanh (verify, worker-cycle, E2E).
4. **Deploy:** `scripts/deploy.sh frontend`. Script tự đợi CI của HEAD, build, recreate, chạy health
   gate, và tự rollback nếu gate fail. Không có migration và không có key env mới.
5. **Purge Cloudflare:** hostname `phim.bluesia.net` (Caching > Configuration > Purge Cache > Custom
   Purge), theo dòng `ACTION (by hand)` mà script in ra.
6. **Kiểm tra nén.** Dùng GET chứ không dùng `curl -I`, vì balancer cố ý không nén HEAD:
   ```
   # origin (frontend trực tiếp): phải có content-encoding: br và vary ... Accept-Encoding
   curl -s -o /dev/null -D - -H 'accept-encoding: br' http://127.0.0.1:3100/ | grep -iE 'content-encoding|vary'
   # qua Caddy:
   curl -s -o /dev/null -D - --resolve phim.bluesia.net:443:127.0.0.1 -H 'accept-encoding: br' https://phim.bluesia.net/ | grep -iE 'content-encoding'
   # qua Cloudflare:
   curl -s -o /dev/null -D - -H 'accept-encoding: br' https://phim.bluesia.net/ | grep -iE 'content-encoding|cf-cache-status'
   # client KHÔNG gửi Accept-Encoding phải nhận HTML thô (Cloudflare cache bản br; nó phải tự giải nén):
   curl -s https://phim.bluesia.net/ | head -c 15        # mong đợi: <!DOCTYPE html>
   curl -s -H 'accept-encoding: gzip' https://phim.bluesia.net/ | file -   # gzip hoặc HTML, không phải dữ liệu br
   ```
   Nếu một trong hai lệnh cuối trả về dữ liệu nhị phân thì rollback ngay (bước 9).
7. **Chạy agent `prod-tester` chế độ `quick`.**
8. **Cloudflare Synthetic:**
   - Vào Dashboard → zone → Speed → Observatory → Synthetic Monitoring.
   - URL `https://phim.bluesia.net/`, chọn **Browser** test, region gần người dùng, run **once**.
   - Trang kết quả có cả mobile và desktop. Mong đợi: không còn "page loaded too slowly", SI mobile
     khoảng 2 s (trước 13–14 s), mobile khoảng 78–88, desktop khoảng 97–99.
   - Chạy 2–3 lần, vì một lần đơn lẻ dao động ±5 điểm.
9. **Rollback:** `scripts/rollback.sh frontend` (đổi về image `:prev`, cùng health gate), rồi purge
   Cloudflare lần nữa. Chỉ có image frontend thay đổi, không có gì khác cần hoàn tác.

## Dọn dẹp và production

- Đã xoá container `bf-perf-app`, 9 image `bf-perf:*` (`f19cd06`, `norotate`, `a`–`e`, `final`,
  `final2`) và `bf-lighthouse:tmp`.
- Build cache của Docker chưa dọn, vì `builder prune` sẽ đụng cả cache build của production (ràng
  buộc: không prune).
- **`docker ps -a` sau giống hệt trước:** 13 container, cùng ID đầy đủ, tên, image và thời điểm tạo.
  So sánh giữa `/tmp/bf-lh/docker-ps-before.txt` và `docker-ps-after.txt`.
- `blueflare-frontend`, `blueflare-api` và `blueflare-worker` vẫn chạy image `:latest` từ 16:20
  (+08), trước khi audit bắt đầu, `RestartCount` 0. Image `:prev` không đổi.
- Không có `docker compose up/down/build/restart`, không reload Caddy, không đổi Cloudflare hay DNS.
  Phía production chỉ nhận GET đọc từ bản thử (API qua mạng Docker, ảnh qua `img.bluesia.net`) và 5
  lần Lighthouse tới `https://phim.bluesia.net/` ở phiên trước.
- Hai thư mục `/tmp/bf-test-e2e.gdcpxz` và `/tmp/bf-test-e2e.nM2mZU` (tạo lúc 17:49 và 19:07) có từ
  trước phiên này, nên không đụng tới.
- Đợt 2: đã xoá `bf-perf:h0`, `s2`, `s1`, `s4` và `bf-lighthouse:tmp` (dựng lại cho đợt này), cùng bản
  sao build thử browserslist. `docker ps -a` vẫn giống hệt bản chụp ban đầu (không tính container
  `bf-test-*` tạm thời của E2E, đã tự xoá). Frontend, api và worker production vẫn chạy từ 16:20,
  restarts 0.
- Giữ lại: worktree `/home/ubuntu/blueflare-perf` (có `node_modules` ở `frontend/` và `backend/`),
  branch `perf/home-audit-20261216`, dữ liệu `/tmp/bf-lh/` (JSON, script, cây mã từng bước).
