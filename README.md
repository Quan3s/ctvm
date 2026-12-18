# ctvm

**Claim trial VMOS** cho account có sẵn (`email|password`) qua API.

## Chạy

```bash
npm install
npm start
# mặc định port 3001
```

Cần Chromium/Chrome (`BROWSER_PATH`) hoặc để mặc định tìm trong hệ thống.

## Chế độ captcha-only (ít RAM nhất)

`{"captchaOnly":true}`: không load SPA VMOS – chỉ mở trang trắng chứa captcha Aliyun (`region: sgp`), auto-solver giải, lấy `captchaVerifyParam` rồi gọi `claimTrial` bằng HTTP. Đo thực tế: **~237MB RAM**, ~15s/lần với Chrome headless-shell single-process.

```bash
curl -X POST http://localhost:3001/claim-trial \
  -H "Content-Type: application/json" -H "x-api-key: asynctas" \
  -d '{"account":"email|password","captchaOnly":true}'
```

Lưu ý: `3316 Too many people are claiming` là giới hạn theo **IP** của VMOS. Đã test thực tế: cùng account, khi gọi `claimTrial` qua proxy Việt Nam thì claim **thành công code 200** (trial 360 phút). Đặt proxy cho riêng request claim:

```bash
export CLAIM_PROXY=socks4://118.70.131.249:1080
# hoặc trong body API: {"account":"...","captchaOnly":true,"claimProxy":"http://user:pass@host:port"}
```

Captcha vẫn giải trực tiếp (không qua proxy) cho nhanh; chỉ request claim đi qua proxy.

Có thể đưa cả danh sách để tự xoay vòng mỗi lần retry:

```bash
export CLAIM_PROXIES="socks4://ip1:1080,http://ip2:3128,socks5://ip3:1080"
```

Thu thập proxy free từ các nguồn công khai (ProxyScrape, TheSpeedX, monosans...) và test sống/chết:

```bash
node scripts/fetch-proxies.mjs --limit 300 --out proxies.txt
```

Lưu ý: proxy free tỉ lệ sống rất thấp (test thực tế: 2/160) và thường là datacenter nên dễ bị 3316. Với volume lớn nên dùng proxy residential trả phí hoặc chạy claim trên máy user.

## Web UI (dùng trên Android không cần cài gì)

Mở thẳng URL của service (ví dụ `https://ctvm-production.up.railway.app`) trên Chrome/Android:

1. Nhập API key (mặc định `asynctas`)
2. Nhập account `email|password`
3. Bấm **Claim trial**
4. Nếu captcha hiện, kéo slider cho khớp rồi **Xác nhận**

Không cần cài APK/extension. File: `public/index.html`, serve bởi chính API server.

## Share link stream (`/share`)

Sau khi claim (hoặc tự động ngay trong `/claim-trial`), tạo link xem máy không cần login account:

```bash
curl -X POST http://localhost:3001/share \
  -H "Content-Type: application/json" -H "x-api-key: asynctas" \
  -d '{"account":"email@example.com|password123","shareHours":12}'
# => { "ok": true, "equipmentId": "...", "padCode": "...", "shareToken": "...",
#      "shareUrl": "https://cloud.vmoscloud.com/screen/share/<token>", ... }
```

- Claim trial tự tạo share 12h (đổi bằng `shareHours`, tắt bằng `{"share":false}` hoặc `CTVM_AUTO_SHARE=0`).
- Máy đã có share thì tái dùng link cũ.
- Share dùng `POST /padManage/v2/share/devices/current` + `POST /padManage/v2/share/create`.

## API

Mặc định API key là `asynctas` nếu không set `API_KEY`/`API_KEYS`.

```bash
curl -X POST http://localhost:3001/claim-trial \
  -H "Content-Type: application/json" \
  -H "x-api-key: asynctas" \
  -d '{"account":"email@example.com|password123"}'
```

Body hỗ trợ:

- `{"account":"email|password"}`
- `{"email":"...","password":"..."}`
- `{"accounts":["a@x.com|pass1","b@x.com|pass2"]}` (hàng đợi)

Kết quả thành công:

```json
{
  "ok": true,
  "email": "user@example.com",
  "claimed": true,
  "alreadyClaimed": false,
  "claimResult": { "code": 200, "data": { "...": "..." } }
}
```

- `GET /health`: trạng thái queue + RAM + concurrency.

## Captcha thủ công (user tự giải qua API)

Khi auto-solve lỗi, user có thể tự kéo captcha qua API (browser vẫn chạy ẩn trên server, user không cần mở browser):

**1. Bắt đầu claim ở chế độ manual**

```bash
curl -X POST http://localhost:3001/claim-trial \
  -H "Content-Type: application/json" \
  -H "x-api-key: asynctas" \
  -d '{"account":"email@example.com|password123","manual":true}'
```

Trả về:

```json
{
  "ok": true,
  "status": "captcha_required",
  "id": "19ae60f0-...",
  "imageWidth": 300,
  "trackWidth": 260,
  "suggestedOffset": 150.35,
  "back": "<base64 png>",
  "shadow": "<base64 png>",
  "expiresInMs": 300000
}
```

- `back`: ảnh nền captcha (có gap)
- `shadow`: ảnh miếng puzzle
- `suggestedOffset`: offset solver gợi ý (px trên ảnh)
- `imageWidth`/`trackWidth`: kích thước ảnh và track thật

**2. User kéo slider trên web của mình rồi gửi offset**

```bash
curl -X POST http://localhost:3001/captcha/<id> \
  -H "Content-Type: application/json" \
  -d '{"offset": 150.35}'
# hoặc gửi tỉ lệ 0..1:
# -d '{"ratio": 0.5}'
```

API sẽ kéo slider thật trên server, chờ captcha verify + claim trial, rồi trả kết quả claim cuối cùng (giống claim thường).

**3. Huỷ (nếu cần)**

```bash
curl -X DELETE http://localhost:3001/captcha/<id>
```

`GET /captcha` để xem các phiên đang chờ; `GET /captcha/<id>` để lấy lại ảnh.

## Luồng claim (hybrid)

Mặc định: **login bằng API** (`POST /vcpcloud/api/user/login`, password md5) → nạp token vào browser → browser chỉ làm captcha + claim. Nếu API login lỗi/token bị từ chối thì tự fallback sang login bằng browser.

Tốc độ đo trên máy test (account đã claim, nên bỏ qua captcha):

| Luồng | Thời gian |
|---|---|
| Spawn Chrome | ~0.3–2.3s |
| API login | ~0.5s |
| Hybrid login + vào trang benefits | **~7s** |
| Full browser login + benefits | ~12s |

Claim đầy đủ (có captcha) cộng thêm ~15–25s cho captcha/verify/claim.

## Retry & hàng đợi

- Mỗi account được thử tối đa **3 lần** khi lỗi (`CLAIM_MAX_ATTEMPTS`).
- Hàng đợi tự spawn browser song song theo RAM còn trống:
  - `CLAIM_RAM_PER_BROWSER_MB` (mặc định `350`)
  - `CLAIM_RAM_RESERVE_MB` (mặc định `512`)
  - `CLAIM_MAX_CONCURRENCY` (mặc định `8`)
  - `CLAIM_CONCURRENCY` (giới hạn cứng thêm, tuỳ chọn)

## Proxy / VPN (WARP)

- Hỗ trợ proxy qua `PROXY_URL` (hoặc `HTTPS_PROXY`/`HTTP_PROXY`), áp dụng cho Chrome (`--proxy-server`) và Obscura (`--proxy`).
- Trên VPS/máy tự mua, có thể chạy script cài Cloudflare WARP + DNS 1.1.1.1 + proxy SOCKS5:

```bash
sudo bash scripts/setup-warp.sh
export PROXY_URL=socks5://127.0.0.1:40000
npm start
```

- Trên Railway không chạy được WARP (cần quyền mạng đặc biệt); dùng `PROXY_URL` trỏ tới proxy bên ngoài nếu cần.

## Env

| Biến | Mặc định | Ý nghĩa |
|---|---|---|
| `API_KEY` / `API_KEYS` | `asynctas` | API key (phân cách dấu phẩy) |
| `PORT` | `3001` | Port |
| `CLAIM_MAX_ATTEMPTS` | `3` | Số lần thử mỗi account |
| `CLAIM_RAM_PER_BROWSER_MB` | `350` | RAM mỗi browser |
| `CLAIM_RAM_RESERVE_MB` | `512` | RAM dự trữ |
| `CLAIM_MAX_CONCURRENCY` | `8` | Trần song song |
| `VMOS_BROWSER` | `chrome` | `chrome`, `obscura`, `lightpanda` |
| `CLAIM_HYBRID` | bật | `0` để tắt hybrid (login bằng browser thay vì API) |
| `BROWSER_PATH` | | Đường dẫn Chrome/Chromium |
| `OBSCURA_PATH` | `/opt/obscura/obscura` | Binary Obscura |
| `LIGHTPANDA_PATH` | `/opt/lightpanda/lightpanda` | Binary Lightpanda |
| `HEADLESS` | headless | `HEADLESS=0` để chạy headed |
| `VMOS_CHROME_ARGS` | | Extra flags cho Chrome |
| `PROXY_URL` / `HTTPS_PROXY` | | Proxy cho browser (http/socks5) |
| `CLAIM_PROXY` | | Proxy riêng cho request `claimTrial` (nên dùng IP sạch) |

## Proxy filter native (Go)

`proxyfilter/` là binary Go gom proxy đa nguồn + test song song, rất nhẹ:

```bash
cd proxyfilter && go build -o proxyfilter .
./proxyfilter --country VN --concurrency 128 --limit 600 --residential --out proxies.txt
```

Đo thực tế trên máy 2 CPU: **~38 MB RAM**, 128 luồng, 600 proxy trong ~25s (Node in-process ~119 MB, curl ~1.6 GB).

Dockerfile tải binary từ GitHub release `proxyfilter-v1`. Trong service, đặt `PROXY_FILTER_BIN` để ProxyPool dùng binary thay vì test bằng Node:

| Env | Ý nghĩa |
|---|---|
| `PROXY_FILTER_BIN` | Đường dẫn binary (mặc định `/usr/local/bin/proxyfilter` nếu có) |
| `PROXY_FILTER_LIMIT` | Số proxy tối đa mỗi lần lọc (mặc định 800) |
| `PROXY_FILTER_RESIDENTIAL=1` | Chỉ giữ ISP residential |

Lưu ý: proxy chỉ dùng cho claim trial / buy cloud, **không dùng cho bước reg account**.

## Docker / Railway

```bash
docker build -t ctvm .
docker run -p 3001:3001 -e API_KEY=asynctas ctvm
```

`railway.toml` đã cấu hình healthcheck `/health`.

## Userscript (không cần server/VPS)

`userscript/ctvm.user.js` chạy trực tiếp trên `cloud.vmoscloud.com` của user:

1. Cài Tampermonkey/Violentmonkey → thêm file `userscript/ctvm.user.js`.
2. Mở VMOS Cloud (đã login), panel **CTVM Claim Trial** hiện góc phải dưới.
3. Bấm **Claim trial**: script tự mở trang benefits, bấm Claim.
4. Captcha hiện ra → **user tự kéo giải**.
5. Script bắt response `claimTrial`, báo kết quả, tự retry tối đa 3 lần nếu VMOS trả `3316`.

Toàn bộ chạy trong browser của user, dùng chính IP/session của user – không cần VPS, không cần database.

Lưu ý: không thể tự động hoá captcha nếu không có solver chạy trong browser; userscript để user giải tay.

## Chrome extension (HTML/JS, không cần server)

`extension/` là Chrome MV3 extension – toàn bộ logic chạy trong browser của user:

1. Chrome → `chrome://extensions` → bật Developer mode → **Load unpacked** → chọn thư mục `extension/`.
2. Mở `cloud.vmoscloud.com` (đã login).
3. Bấm icon extension → **Claim trial**.

Cách hoạt động: content script chạy trên trang VMOS, mở trang benefits, bấm Claim, user giải captcha, script bắt response `claimTrial` và auto-retry `3316` tối đa 3 lần.

> Một trang HTML/JS thường (không phải extension) không thể claim: captcha param chỉ hợp lệ trong context captcha của chính trang VMOS, và same-origin policy chặn truy cập session.

## Bookmarklet (không cài gì, Android Firefox/PC)

`bookmarklet/index.html` chứa bookmarklet tạo từ `extension/content.js`:

1. Mở `bookmarklet/index.html` (có thể host trên GitHub Pages hoặc mở local).
2. Giữ link **CTVM Claim** → copy link → tạo bookmark mới.
3. Mở `cloud.vmoscloud.com`, chạy bookmark → panel hiện ra → bấm Claim.

Chrome Android không hỗ trợ bookmarklet; dùng Firefox. Chrome/Edge/Firefox trên PC đều chạy.
Regenerate: `node bookmarklet/build.mjs`.

## Android APK (HTML/JS trong WebView, không cần server)

`android/` là app WebView tối giản (không Gradle, build bằng SDK tools):

- APK có sẵn: `android/ctvm.apk` (signed debug key)
- Cài trực tiếp lên Android (cho phép "Install unknown apps")
- App mở `cloud.vmoscloud.com`, tự inject panel **CTVM Claim Trial** vào trang
- User login VMOS, bấm Claim, giải captcha; script auto-retry `3316`

Build lại:

```bash
cd android
./build.sh     # cần Android SDK (ANDROID_SDK_ROOT) + JDK
```

Toàn bộ chạy trên máy user, không VPS.

## Ghi chú

- Tool không bypass captcha/risk gate; captcha Aliyun được giải tự động bằng solver.
- Chrome là browser ổn định nhất cho bước claim. Obscura/Lightpanda nhẹ hơn nhưng chưa ổn định với captcha claim.
