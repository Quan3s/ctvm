import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const code = fs.readFileSync(path.join(here, '..', 'extension', 'content.js'), 'utf8');
const wrapped = `(function(){if(window.__ctvmBmLoaded)return;window.__ctvmBmLoaded=true;${code}})();`;
const href = 'javascript:' + encodeURIComponent(wrapped);

const html = `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>CTVM Bookmarklet</title>
<style>
  body { margin:0; padding:20px; font:15px/1.5 system-ui, sans-serif; background:#0f1115; color:#e8e8ea; }
  .wrap { max-width:560px; margin:0 auto; }
  h1 { font-size:19px; }
  .card { background:#171a21; border:1px solid #262b36; border-radius:12px; padding:16px; margin:12px 0; }
  a.bm { display:inline-block; padding:12px 18px; border-radius:10px; background:#f80; color:#fff; font-weight:700; text-decoration:none; }
  ol { padding-left:20px; }
  code { background:#0f1115; padding:2px 6px; border-radius:6px; }
  .muted { color:#9aa0a6; font-size:13px; }
</style>
</head>
<body>
<div class="wrap">
  <h1>CTVM – Bookmarklet (không cần cài app)</h1>
  <div class="card">
    <p>Bookmarklet này chạy trên trang <code>cloud.vmoscloud.com</code> của bạn, thêm panel <b>CTVM Claim Trial</b>.</p>
    <p><a class="bm" id="bm" href="${href}">CTVM Claim</a></p>
    <p class="muted">Nhấn giữ link → Copy link (hoặc kéo lên thanh bookmark trên desktop).</p>
  </div>
  <div class="card">
    <h3>Cách dùng</h3>
    <ol>
      <li><b>Android (Firefox):</b> mở trang này → giữ link <b>CTVM Claim</b> → Copy link → Bookmark → dán URL vào bookmark mới, đặt tên <code>CTVM</code>.</li>
      <li>Mở <code>cloud.vmoscloud.com</code>, đăng nhập.</li>
      <li>Gõ tên bookmark <code>CTVM</code> trên thanh địa chỉ (hoặc chọn bookmark) để chạy.</li>
      <li>Panel hiện góc phải dưới → bấm <b>Claim trial</b> → giải captcha nếu hiện.</li>
    </ol>
    <p class="muted">Chrome Android không hỗ trợ bookmarklet; dùng Firefox. Trên PC Chrome/Edge/Firefox đều chạy.</p>
  </div>
</div>
</body>
</html>`;
fs.writeFileSync(path.join(here, 'index.html'), html);
console.log('bookmarklet/index.html', href.length, 'chars');
