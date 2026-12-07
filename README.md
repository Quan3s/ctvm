# ctvm

**Claim trial VMOS** cho account có sẵn (`email|password`) qua API.

## Chạy

```bash
npm install
npm start
# mặc định port 3001
```

Cần Chromium/Chrome (`BROWSER_PATH`) hoặc để mặc định tìm trong hệ thống.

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
| `BROWSER_PATH` | | Đường dẫn Chrome/Chromium |
| `OBSCURA_PATH` | `/opt/obscura/obscura` | Binary Obscura |
| `LIGHTPANDA_PATH` | `/opt/lightpanda/lightpanda` | Binary Lightpanda |
| `HEADLESS` | headless | `HEADLESS=0` để chạy headed |
| `VMOS_CHROME_ARGS` | | Extra flags cho Chrome |
| `PROXY_URL` / `HTTPS_PROXY` | | Proxy cho browser (http/socks5) |

## Docker / Railway

```bash
docker build -t ctvm .
docker run -p 3001:3001 -e API_KEY=asynctas ctvm
```

`railway.toml` đã cấu hình healthcheck `/health`.

## Ghi chú

- Tool không bypass captcha/risk gate; captcha Aliyun được giải tự động bằng solver.
- Chrome là browser ổn định nhất cho bước claim. Obscura/Lightpanda nhẹ hơn nhưng chưa ổn định với captcha claim.
