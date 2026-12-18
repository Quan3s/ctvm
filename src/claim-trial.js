import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import fs from 'node:fs';
import puppeteer from 'puppeteer-core';
import { solveAliyunPuzzle, dragToPieceTarget, suggestOffset } from './aliyun-captcha.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Gọi claimTrial qua curl (hỗ trợ proxy cho riêng request claim). */
function curlClaimTrial(auth, param, proxy) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ captchaVerifyParam: param });
    const args = [
      '-sS', '-m', '30', '-x', proxy,
      '-X', 'POST', `${API_BASE}/newUserBenefits/claimTrial`,
      '-H', 'content-type: application/json',
      '-H', `token: ${auth.token}`,
      '-H', `userId: ${auth.userId}`,
      '-H', 'clientType: web',
      '-H', 'appVersion: 312070331',
      '-H', 'requestsource: wechat-miniapp',
      '-H', 'SupplierType: 0',
      '-H', 'X-Tenant: vmoscloud',
      '-H', 'Accept-Language: en',
      '-H', 'Origin: https://cloud.vmoscloud.com',
      '-H', 'Referer: https://cloud.vmoscloud.com/',
      '--data-binary', body,
    ];
    const child = spawn('curl', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`curl proxy lỗi (${code}): ${err.slice(0, 200)}`));
      try { resolve(JSON.parse(out)); } catch { reject(new Error('curl trả về không phải JSON: ' + out.slice(0, 200))); }
    });
  });
}

function isVisible(el) {
  return !!(el && el.offsetParent !== null);
}

// Obscura: không await res.buffer() trong listener (làm slider captcha vô hình).
// Chỉ lưu URL rồi tải ảnh bằng fetch khi cần giải.
async function hydrateCaptchaBuffers(buffers, log = () => {}) {
  for (const kind of ['back', 'shadow']) {
    const url = buffers[`${kind}Url`];
    if (!buffers[kind] && url) {
      try {
        const res = await fetch(url);
        buffers[kind] = Buffer.from(await res.arrayBuffer());
        buffers[`${kind}At`] = Date.now();
      } catch (e) {
        log(`⚠️ Không tải được ${kind}.png: ${e.message}`);
      }
    }
  }
}

function findChrome(config = {}) {
  const candidates = [
    config.browserPath,
    process.env.BROWSER_PATH,
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
  ].filter(Boolean);
  for (const p of candidates) if (fs.existsSync(p)) return p;
  throw new Error('Không tìm thấy Chromium/Chrome. Cài hoặc đặt BROWSER_PATH.');
}

async function launchChrome({ headless = true, browserPath = '' } = {}, log = console.log) {
  const executablePath = findChrome({ browserPath });
  log(`🌐 Chrome: ${executablePath}`);
  const args = [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-blink-features=AutomationControlled',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--disable-software-rasterizer',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
  ];
  const proxy = proxyUrl();
  if (proxy) {
    args.push(`--proxy-server=${proxy}`);
    log(`🌐 Proxy: ${proxy}`);
  }
  const extraArgs = String(process.env.VMOS_CHROME_ARGS || '').split(/\s+/).filter(Boolean);
  args.push(...extraArgs);
  if (extraArgs.length) log(`⚙️ Chrome extra args: ${extraArgs.join(' ')}`);
  const browser = await puppeteer.launch({
    executablePath,
    headless: headless !== false,
    defaultViewport: { width: 1280, height: 900 },
    args,
    ignoreDefaultArgs: ['--enable-automation'],
    protocolTimeout: 180000,
  });
  log('✓ Chromium đã mở');
  return browser;
}

let proxyCursor = 0;

function proxyUrl() {
  return String(process.env.PROXY_URL || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '').trim();
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/**
 * Lightpanda: browser headless siêu nhẹ (~100MB) qua CDP.
 * Cần binary tại LIGHTPANDA_PATH (mặc định /opt/lightpanda/lightpanda).
 */
async function launchLightpanda({ binaryPath, log = console.log } = {}) {
  const bin = binaryPath || process.env.LIGHTPANDA_PATH || '/opt/lightpanda/lightpanda';
  if (!fs.existsSync(bin)) throw new Error(`Không tìm thấy Lightpanda: ${bin} (đặt LIGHTPANDA_PATH)`);
  const port = await freePort();
  const proc = spawn(bin, ['serve', '--host', '127.0.0.1', '--port', String(port)], { stdio: 'ignore' });
  proc.on('exit', () => {});
  const deadline = Date.now() + 15000;
  let browser = null;
  while (Date.now() < deadline && !browser) {
    try {
      browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}` });
    } catch {
      await sleep(300);
    }
  }
  if (!browser) {
    proc.kill('SIGKILL');
    throw new Error('Không kết nối được Lightpanda CDP');
  }
  log(`⚡ Lightpanda: ${bin} (port ${port})`);
  return {
    browser,
    isLight: true,
    async close() {
      try { await browser.disconnect(); } catch {}
      try { proc.kill('SIGKILL'); } catch {}
    },
  };
}

/**
 * Obscura: headless Rust + V8, giao tiếp CDP. Rất nhẹ (~30MB theo dự án).
 * Cần binary tại OBSCURA_PATH (mặc định /opt/obscura/obscura).
 */
async function launchObscura({ binaryPath, log = console.log } = {}) {
  const bin = binaryPath || process.env.OBSCURA_PATH || '/opt/obscura/obscura';
  if (!fs.existsSync(bin)) throw new Error(`Không tìm thấy Obscura: ${bin} (đặt OBSCURA_PATH)`);
  const port = await freePort();
  const proxy = proxyUrl();
  const obArgs = ['--stealth', 'serve', '--port', String(port)];
  if (proxy) obArgs.push('--proxy', proxy);
  const proc = spawn(bin, obArgs, { stdio: 'ignore' });
  const deadline = Date.now() + 15000;
  let browser = null;
  while (Date.now() < deadline && !browser) {
    try {
      browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}` });
    } catch {
      await sleep(300);
    }
  }
  if (!browser) {
    proc.kill('SIGKILL');
    throw new Error('Không kết nối được Obscura CDP');
  }
  log(`🦀 Obscura: ${bin} (port ${port})`);
  return {
    browser,
    isLight: false,
    isObscura: true,
    async close() {
      try { await browser.disconnect(); } catch {}
      try { proc.kill('SIGKILL'); } catch {}
    },
  };
}

/** Login API cho account email|password (dùng cho endpoint phụ như /share). */
export async function apiLoginForAccount(accountInput, log = () => {}) {
  const account = parseAccount(accountInput);
  if (!account) throw new Error('Account không hợp lệ. Cần "email|password" hoặc {email,password}');
  return apiLogin(account, log);
}

const API_BASE = 'https://api.vmoscloud.com/vcpcloud/api';

/** Login bằng API thuần HTTP (không cần browser). */
async function apiLogin({ email, password }, log = () => {}) {
  const md5 = createHash('md5').update(password).digest('hex');
  const res = await fetch(`${API_BASE}/user/login`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'X-Tenant': 'vmoscloud',
    },
    body: JSON.stringify({ mobilePhone: email, password: md5, loginType: 1 }),
  });
  const data = await res.json().catch(() => ({}));
  if (data.code !== 200 || !data.data?.token) {
    throw new Error(`API login thất bại (code=${data.code ?? res.status}): ${data.msg || ''}`.trim());
  }
  log(`🔑 API login OK: userId=${data.data.userId}`);
  return {
    token: data.data.token,
    userId: data.data.userId,
    customerId: data.data.customerId,
    mobilePhone: data.data.mobilePhone || email,
  };
}

/** Nạp token API login vào localStorage/cookie để VMOS SPA nhận session. */
async function applySession(page, auth, log = () => {}) {
  await page.goto('https://cloud.vmoscloud.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.evaluate((a) => {
    localStorage.setItem('token', a.token);
    localStorage.setItem('userId', String(a.userId || 0));
    if (a.customerId) localStorage.setItem('customerId', String(a.customerId));
    if (a.mobilePhone) localStorage.setItem('mobilePhone', a.mobilePhone);
  }, auth);
  await page.setCookie(
    { name: 'token', value: auth.token, domain: '.vmoscloud.com', path: '/' },
    { name: 'userId', value: String(auth.userId || 0), domain: '.vmoscloud.com', path: '/' },
  ).catch(() => {});
  log(`🔑 Đã nạp session API vào browser (userId=${auth.userId})`);
}


/** Mở trang New User Benefits (ưu tiên menu SPA, tránh goto bị treo) và chờ nút trial. */
async function openBenefitsPage(page, log = () => {}) {
  const clickMenu = () => page.evaluate(() => {
    const el = [...document.querySelectorAll('a, div, span, li')].find((e) => {
      if (!e.offsetParent) return false;
      const t = (e.innerText || '').trim();
      return /welcome benefits/i.test(t) && t.length < 40;
    });
    el?.click();
    return el ? (el.innerText || '').trim() : null;
  }).catch(() => null);

  let navigated = false;
  for (let i = 0; i < 60; i++) {
    const st = await page.evaluate(() => ({
      hasBtn: !!document.querySelector('.nb-benefit-trial button'),
      hasMenu: [...document.querySelectorAll('a, div, span, li')].some((e) => {
        if (!e.offsetParent) return false;
        const t = (e.innerText || '').trim();
        return /welcome benefits/i.test(t) && t.length < 40;
      }),
    })).catch(() => ({}));
    if (st.hasBtn) return true;
    if (st.hasMenu && i % 4 === 0) {
      const clicked = await clickMenu();
      if (clicked) log(`🖱️ Click "${clicked.split('\n')[0]}"...`);
    } else if (!st.hasMenu && !navigated) {
      navigated = true;
      await page.goto('https://cloud.vmoscloud.com/new-user-benefits', { waitUntil: 'domcontentloaded', timeout: 15000 })
        .catch((e) => log(`⚠️ goto benefits: ${e.message.split('\n')[0]}`));
    }
    await sleep(500);
  }
  return false;
}

/** Lấy trạng thái trial bằng API (không cần browser). */
async function apiTrialInfo(auth, log = () => {}) {
  const res = await fetch(`${API_BASE}/newUserBenefits/info`, {
    headers: {
      Token: auth.token,
      userId: String(auth.userId || 0),
      clientType: 'web',
      'X-Tenant': 'vmoscloud',
      'Accept-Language': 'en',
    },
  });
  const data = await res.json().catch(() => ({}));
  if (data.code !== 200) {
    log(`⚠️ Không đọc được trial info (code=${data.code}): ${data.msg || ''}`);
    return null;
  }
  return data.data || null;
}

function parseAccount(input) {
  if (!input) return null;
  if (typeof input === 'object') {
    const email = String(input.email || input.mobilePhone || '').trim();
    const password = String(input.password || '').trim();
    if (email && password) return { email, password };
    return null;
  }
  const raw = String(input).trim();
  if (!raw) return null;
  const idx = raw.indexOf('|');
  if (idx > 0) {
    const email = raw.slice(0, idx).trim();
    const password = raw.slice(idx + 1).trim();
    if (email && password) return { email, password };
  }
  const parts = raw.split(':');
  if (parts.length >= 2) {
    const email = parts[0].trim();
    const password = parts.slice(1).join(':').trim();
    if (email && password) return { email, password };
  }
  return null;
}

async function ensureLoginDialog(page, log) {
  let visible = await page.evaluate(() => {
    const d = document.querySelector('#login-dialog');
    return !!(d && d.offsetParent !== null);
  });
  if (!visible) {
    log('🌐 Mở trang login VMOS...');
    await page.goto('https://cloud.vmoscloud.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await sleep(3000);
    const clicked = await page.evaluate(() => {
      const el = [...document.querySelectorAll('button, a, [role="button"]')].find((e) => {
        if (!e.offsetParent) return false;
        const text = (e.innerText || e.textContent || '').trim();
        return /^(sign|log)\s*in$|^đăng\s*nhập$|^login$/i.test(text);
      });
      el?.click();
      return el?.innerText?.trim() || null;
    });
    log(clicked ? `🖱️ Click "${clicked}"` : '⚠️ Không thấy nút Sign in, thử mở dialog trực tiếp');
    await sleep(1500);
  }
  await page.waitForSelector('#login-dialog', { timeout: 20000 });
  await page.waitForFunction(() => {
    const d = document.querySelector('#login-dialog');
    return !!(d && d.offsetParent !== null);
  }, { timeout: 20000 });
  await sleep(1000);
}

async function fillVisibleInput(page, selectors, value, { light = false } = {}) {
  for (const sel of selectors) {
    const els = await page.$$(sel);
    for (const el of els) {
      if (await el.evaluate(isVisible)) {
        if (light) {
          // Lightpanda cần event thật: focus + keyboard
          await el.focus().catch(() => {});
          await page.keyboard.type(value).catch(async () => {
            await el.type(value).catch(() => {});
          });
        } else {
          await el.click({ clickCount: 3 });
          await el.type(value, { delay: 30 });
        }
        return true;
      }
    }
  }
  return false;
}

async function switchToPasswordLogin(page, log) {
  // If password input already visible, no-op.
  const hasPw = await page.evaluate(() => {
    const dlg = document.querySelector('#login-dialog');
    if (!dlg) return false;
    return !![...dlg.querySelectorAll('input[type="password"]')].find((e) => e.offsetParent !== null);
  });
  if (hasPw) return;

  const clicked = await page.evaluate(() => {
    const dlg = document.querySelector('#login-dialog');
    if (!dlg) return null;
    const els = [...dlg.querySelectorAll('a, button, span, div, p')];
    const target = els.find((e) => {
      if (!e.offsetParent || e.children.length > 3) return false;
      const t = (e.innerText || e.textContent || '').trim().toLowerCase();
      return (t.includes('password') || t.includes('mật khẩu')) && t.length < 60;
    });
    if (target) { target.click(); return (target.innerText || '').trim(); }
    // fallback: tabs
    const tab = els.find((e) => {
      if (!e.offsetParent) return false;
      const t = (e.innerText || e.textContent || '').trim();
      return /password login|đăng nhập mật khẩu|mật khẩu/i.test(t) && t.length < 40;
    });
    if (tab) { tab.click(); return (tab.innerText || '').trim(); }
    return null;
  });
  if (clicked) {
    log(`🔄 Chuyển sang login password: "${clicked}"`);
    await sleep(1000);
  }
}

async function ensureTosChecked(page, log) {
  const checked = await page.evaluate(() => {
    const dlg = document.querySelector('#login-dialog') || document;
    const imgs = [...dlg.querySelectorAll('.tos img, .agreement img, [class*="tos"] img')];
    if (!imgs.length) return true;
    const last = imgs[imgs.length - 1];
    // site toggles by swapping visibility/src; click if unchecked-looking
    const style = window.getComputedStyle(last);
    return style.display !== 'none' && style.visibility !== 'hidden';
  });
  if (!checked) {
    await page.evaluate(() => {
      const dlg = document.querySelector('#login-dialog') || document;
      const img = dlg.querySelector('.tos img, .agreement img, [class*="tos"] img');
      img?.click();
    });
    log('✓ Đã tick ToS');
    await sleep(400);
  }
}

async function waitForLoginResult(page, getCaptcha, timeoutMs = 45000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const state = (await getCaptcha()) || {};
    const ib = state.imageBuffers || {};
    if (state.initCaptcha && ib.back && ib.shadow) {
      return { type: 'captcha', initCaptcha: state.initCaptcha, imageBuffers: ib };
    }
    const loggedIn = await page.evaluate(() => {
      const token = localStorage.getItem('token');
      const uid = localStorage.getItem('userId');
      const dlg = document.querySelector('#login-dialog');
      const dlgVisible = !!(dlg && dlg.offsetParent !== null);
      return !!(token && uid) && !dlgVisible;
    }).catch(() => false);
    if (loggedIn) return { type: 'logged_in' };

    const err = await page.evaluate(() => {
      const dlg = document.querySelector('#login-dialog');
      const text = (dlg?.innerText || '').slice(0, 500);
      const m = text.match(/(wrong password|incorrect|not registered|too many|locked|disabled|error|sai|không đúng|chưa đăng ký|thất bại)[^\n]*/i);
      return m ? m[0].trim() : null;
    }).catch(() => null);
    if (err) return { type: 'error', error: err };
    await sleep(700);
  }
  return { type: 'timeout' };
}

async function clickLoginButton(page, { light = false } = {}) {
  if (light) {
    // bấm nút primary thật (Lightpanda cần mouse event)
    const clicked = await page.evaluate(() => {
      const dlg = document.querySelector('#login-dialog');
      const btn = dlg?.querySelector('.el-button--primary') || [...(dlg?.querySelectorAll('button') || [])].find(b => b.offsetParent);
      return btn ? (btn.innerText || '').trim() : null;
    }).catch(() => null);
    if (clicked) {
      await page.click('#login-dialog .el-button--primary').catch(() => {});
      return clicked;
    }
  }
  return page.evaluate(() => {
    const dlg = document.querySelector('#login-dialog') || document;
    const btns = [...dlg.querySelectorAll('button, .el-button, [role="button"]')].filter(b => b.offsetParent !== null);
    const btn = btns.find((b) => {
      const t = (b.innerText || '').trim();
      return /^(log\s*in|sign\s*in|login|đăng\s*nhập|login\s*\/\s*register)$/i.test(t) || (/login|đăng nhập|register/i.test(t) && t.length < 40);
    }) || btns[0];
    if (btn) { btn.click(); return (btn.innerText || '').trim(); }
    return null;
  });
}

async function waitForPasswordOrChallenge(page, getCaptcha, timeoutMs = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const state = (await getCaptcha()) || {};
    const ib = state.imageBuffers || {};
    // Không phụ thuộc InitCaptcha: chỉ cần đủ ảnh back+shadow là giải được.
    if (ib.back && ib.shadow) return { type: 'captcha', initCaptcha: state.initCaptcha, imageBuffers: ib };

    const r = await page.evaluate(() => {
      const dlg = document.querySelector('#login-dialog');
      const visible = el => !!(el && el.offsetParent !== null);
      const pw = [...(dlg?.querySelectorAll('input[type="password"]') || [])].find(visible);
      const otp = [...(dlg?.querySelectorAll('input') || [])].find(e => visible(e) && (e.maxLength === 6 || e.getAttribute('maxlength') === '6' || /code|otp|verification/i.test(e.placeholder || '')));
      const err = [...document.querySelectorAll('.el-message__content,.el-message,.el-form-item__error,.el-notification__content')]
        .map(e => (e.innerText || '').trim()).filter(Boolean).join(' | ');
      const loggedIn = !!localStorage.getItem('token') && !(dlg && visible(dlg));
      return { hasPassword: !!pw, hasOtp: !!otp, err, loggedIn, text: (dlg?.innerText||'').slice(0,200) };
    }).catch(() => ({}));
    if (r.loggedIn) return { type: 'logged_in' };
    if (r.hasPassword) return { type: 'password' };
    if (r.hasOtp) return { type: 'otp' };
    if (r.err && /not registered|chưa đăng ký|does not exist|no account/i.test(r.err)) return { type: 'error', error: r.err };
    await sleep(700);
  }
  return { type: 'timeout' };
}

async function doPasswordLogin(page, { email, password }, { log, getCaptcha, resetCaptcha, maxCaptchaAttempts = 4, light = false }) {
  await ensureLoginDialog(page, log);

  const emailOk = await fillVisibleInput(page, [
    '#login-dialog input[placeholder*="email" i]',
    '#login-dialog input[placeholder*="mail" i]',
    '#login-dialog input[type="text"]',
    '#login-dialog input.el-input__inner',
  ], email, { light });
  if (!emailOk) throw new Error('Không tìm thấy ô email trong login dialog');
  log(`✓ Đã điền email: ${email}`);
  await ensureTosChecked(page, log);

  // Step 1: submit email -> checkEmail. Existing account should reveal password field.
  if (typeof resetCaptcha === 'function') resetCaptcha();
  let clicked = await clickLoginButton(page, { light });
  log(clicked ? `🖱️ Click "${clicked}"` : '⌨️ Enter để tiếp tục');
  if (!clicked) await page.keyboard.press('Enter').catch(() => {});

  let stage = await waitForPasswordOrChallenge(page, getCaptcha, 30000);
  if (stage.type === 'captcha') {
    log('🧩 Captcha xuất hiện sau bước email...');
    const solved = await solveAliyunPuzzle(page, stage.imageBuffers, log, { maxAttempts: 3, powDelay: 6000 });
    if (!solved?.success) throw new Error('Giải captcha thất bại: ' + (solved?.reason || 'unknown'));
    log('✅ Captcha OK');
    stage = await waitForPasswordOrChallenge(page, getCaptcha, 30000);
  }
  if (stage.type === 'error') throw new Error(`Login thất bại: ${stage.error}`);
  if (stage.type === 'otp') {
    throw new Error('VMOS đang yêu cầu OTP login (chưa có ô password). Account thường phải >= 10 phút tuổi thì VMOS mới cho login bằng password. Hãy thử lại sau.');
  }
  if (stage.type !== 'password' && stage.type !== 'logged_in') {
    // Maybe UI already had password mode
    await switchToPasswordLogin(page, log);
  }

  if (stage.type !== 'logged_in') {
    const pwOk = await fillVisibleInput(page, [
      '#login-dialog input[type="password"]',
      '#login-dialog input[placeholder*="password" i]',
      '#login-dialog input[placeholder*="mật khẩu" i]',
    ], password, { light });
    if (!pwOk) {
      const diag = await page.evaluate(() => {
        const dlg = document.querySelector('#login-dialog');
        return {
          inputs: [...(dlg?.querySelectorAll('input') || [])].filter(e => e.offsetParent !== null).map(e => ({ type: e.type, ph: e.placeholder, maxLength: e.maxLength })),
          text: (dlg?.innerText || '').slice(0, 400),
        };
      }).catch(() => ({}));
      throw new Error('Không tìm thấy ô password. Có thể VMOS đang yêu cầu OTP login. diag=' + JSON.stringify(diag));
    }
    log('✓ Đã điền password');
    await ensureTosChecked(page, log);
  }

  for (let attempt = 0; attempt < maxCaptchaAttempts; attempt++) {
    if (typeof resetCaptcha === 'function') resetCaptcha();
    clicked = await clickLoginButton(page, { light });
    log(clicked ? `🖱️ Click "${clicked}" (submit password)` : '⌨️ Enter để login');
    if (!clicked) await page.keyboard.press('Enter').catch(() => {});

    const r = await waitForLoginResult(page, getCaptcha, 30000);
    if (r.type === 'logged_in') { log('✅ Login password thành công'); return; }
    if (r.type === 'error') throw new Error(`Login thất bại: ${r.error}`);
    if (r.type === 'captcha') {
      log(`🧩 Captcha login xuất hiện (lần ${attempt + 1}/${maxCaptchaAttempts})...`);
      const solved = await solveAliyunPuzzle(page, r.imageBuffers, log, { maxAttempts: 3, powDelay: 6000 });
      if (!solved?.success) throw new Error('Giải captcha login thất bại: ' + (solved?.reason || 'unknown'));
      log('✅ Captcha login OK');
      const after = await waitForLoginResult(page, getCaptcha, 20000);
      if (after.type === 'logged_in') { log('✅ Login password thành công'); return; }
      if (after.type === 'error') throw new Error(`Login thất bại: ${after.error}`);
      if (after.type === 'captcha') continue;
      const hasToken = await page.evaluate(() => !!localStorage.getItem('token')).catch(() => false);
      const dlgVisible = await page.evaluate(() => { const d = document.querySelector('#login-dialog'); return !!(d && d.offsetParent !== null); }).catch(() => true);
      if (hasToken && !dlgVisible) { log('✅ Login password thành công'); return; }
      continue;
    }
    const hasToken = await page.evaluate(() => !!localStorage.getItem('token')).catch(() => false);
    const dlgVisible = await page.evaluate(() => { const d = document.querySelector('#login-dialog'); return !!(d && d.offsetParent !== null); }).catch(() => true);
    if (hasToken && !dlgVisible) { log('✅ Login password thành công'); return; }
    if (attempt === maxCaptchaAttempts - 1) throw new Error('Login timeout sau nhiều lần thử');
  }
  throw new Error('Login password thất bại');
}

export async function claimTrialForAccount(accountInput, config = {}, log = console.log) {
  const account = parseAccount(accountInput);
  if (!account) throw new Error('Account không hợp lệ. Cần "email|password" hoặc {email,password}');

  const hybrid = config.hybrid !== false && process.env.CLAIM_HYBRID !== '0';
  let sessionAuth = null;
  if (hybrid) {
    try {
      sessionAuth = await apiLogin(account, log);
    } catch (err) {
      log(`⚠️ ${err.message} → sẽ login bằng browser`);
    }
  }
  // Pre-check bằng API: account đã claim thì trả luôn, không cần mở browser.
  if (sessionAuth) {
    const info = await apiTrialInfo(sessionAuth, log).catch(() => null);
    if (info && (info.trialClaimed === true || info.trialAvailable === false)) {
      log('✓ Trial đã claim trước đó (API) - bỏ qua browser');
      return {
        ok: true,
        email: account.email,
        claimed: false,
        alreadyClaimed: true,
        claimResult: null,
        after: null,
        auth: { userId: sessionAuth.userId || null, token: sessionAuth.token || null, mobilePhone: sessionAuth.mobilePhone || null },
      };
    }
  }

  // Mặc định Chrome: các browser siêu nhẹ chưa ổn định ở bước captcha/claim.
  const browserMode = String(config.browser || process.env.VMOS_BROWSER || 'chrome').toLowerCase();
  const browser = browserMode === 'lightpanda'
    ? await launchLightpanda({ binaryPath: config.lightpandaPath, log })
    : browserMode === 'obscura'
      ? await launchObscura({ binaryPath: config.obscuraPath, log })
      : await launchChrome({
          headless: config.headless ?? (process.env.HEADLESS !== '0'),
          browserPath: config.browserPath || process.env.BROWSER_PATH || '',
        }, log);
  const light = !!browser.isLight;

  const imageBuffers = {};
  let initCaptcha = null;
  let claimTrialResult = null;

  try {
    let page;
    if (light || browser.isObscura) {
      const pages = await browser.browser.pages().catch(() => []);
      page = pages[0] || await browser.browser.newPage();
    } else {
      [page] = await browser.pages();
    }
    if (!page) throw new Error('Không tạo được page');

    if (!light) {
      await page.setViewport({ width: 1280, height: 800 });
      await page.setUserAgent('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');
    }
    // Bắt captchaVerifyParam do chính captcha instance của site sinh ra.
    await page.evaluateOnNewDocument(() => {
      try {
        let real = null;
        let wrapped = null;
        Object.defineProperty(window, 'initAliyunCaptcha', {
          configurable: true,
          get() { return wrapped; },
          set(fn) {
            real = fn;
            wrapped = function (opts) {
              try {
                const cb = opts && opts.captchaVerifyCallback;
                if (cb) {
                  opts.captchaVerifyCallback = async function (param) {
                    window.__ctvmCaptchaParam = param;
                    return cb(param);
                  };
                }
              } catch (e) { /* ignore */ }
              return real(opts);
            };
          },
        });
      } catch (e) { /* ignore */ }
    });

    // Obscura/Lightpanda đã có stealth riêng; inject thêm có thể làm hỏng captcha.
    if (!light && !browser.isObscura) {
      await page.evaluateOnNewDocument(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
        window.chrome = { runtime: {} };
        const origQuery = window.navigator.permissions.query;
        window.navigator.permissions.query = (parameters) =>
          parameters.name === 'notifications'
            ? Promise.resolve({ state: Notification.permission })
            : origQuery(parameters);
      });
    }

    if (process.env.VMOS_BLOCK_RESOURCES === '1') {
      await page.setRequestInterception(true);
      page.on('request', (req) => {
        const type = req.resourceType();
        const url = req.url();
        const isCaptcha = /captcha|back\.png|shadow\.png/i.test(url);
        if (!isCaptcha && (type === 'image' || type === 'font' || type === 'media')) {
          req.abort().catch(() => {});
        } else {
          req.continue().catch(() => {});
        }
      });
      log('⚙️ Đã bật chặn ảnh/font/media (trừ captcha) để giảm RAM');
    }

    page.on('request', (req) => {
      if (process.env.CLAIM_DEBUG === '1' && /\/newUserBenefits\/claimTrial/.test(req.url())) {
        const h = req.headers();
        const pick = {};
        for (const k of ['token','userid','clienttype','appversion','requestsource','suppliertype','x-tenant','content-type','accept-language','origin','referer']) {
          if (h[k] !== undefined) pick[k] = h[k];
        }
        log('🧪 claimTrial request headers: ' + JSON.stringify(pick));
        const body = String(req.postData() || '');
        log('🧪 claimTrial request body: ' + body.slice(0, 600));
        try { fs.writeFileSync('/tmp/claim_real_req.json', JSON.stringify({ url: req.url(), headers: h, body })); } catch {}
      }
    });
    page.on('response', async (res) => {
      const url = res.url();
      try {
        if (/\/back\.png/.test(url)) {
          imageBuffers.backAt = Date.now();
          imageBuffers.backUrl = url;
          if (!browser.isObscura) imageBuffers.back = await res.buffer();
        } else if (/\/shadow\.png/.test(url)) {
          imageBuffers.shadowAt = Date.now();
          imageBuffers.shadowUrl = url;
          if (!browser.isObscura) imageBuffers.shadow = await res.buffer();
        }
        if (/captcha.*aliyuncs\.com/.test(url) && res.request().method() === 'POST') {
          const pd = res.request().postData() || '';
          if (pd.includes('Action=InitCaptcha')) {
            initCaptcha = await res.json();
            log('✓ InitCaptcha');
          }
        }
        if (/\/vcpcloud\/api\//.test(url)) {
          const body = await res.text().catch(() => '');
          if (/\/newUserBenefits\/claimTrial/.test(url)) {
            try { claimTrialResult = JSON.parse(body); } catch { claimTrialResult = { raw: body.slice(0, 500) }; }
          }
          try {
            const data = JSON.parse(body)?.data;
            if (data?.token && data?.userId) {
              sessionAuth = { token: data.token, userId: data.userId, customerId: data.customerId, mobilePhone: data.mobilePhone };
            }
          } catch {}
        }
      } catch {}
    });

    // ============================================================
    // HYBRID: login bằng API trước, browser chỉ dùng cho captcha/claim
    // ============================================================
    const doBrowserLogin = async () => {
      await doPasswordLogin(page, account, {
        log,
        light,
        getCaptcha: async () => { await hydrateCaptchaBuffers(imageBuffers, log); return { initCaptcha, imageBuffers }; },
        resetCaptcha: () => { initCaptcha = null; imageBuffers.back = null; imageBuffers.shadow = null; imageBuffers.backUrl = null; imageBuffers.shadowUrl = null; },
      });
      if (!sessionAuth?.token) {
        const local = await page.evaluate(() => ({
          token: localStorage.getItem('token'),
          userId: localStorage.getItem('userId'),
          customerId: localStorage.getItem('customerId'),
          mobilePhone: localStorage.getItem('mobilePhone') || localStorage.getItem('account'),
        })).catch(() => null);
        if (local?.token) sessionAuth = local;
      }
    };

    if (sessionAuth?.token) {
      await applySession(page, sessionAuth, log);
    } else {
      await doBrowserLogin();
    }

    // Claim trial
    log('🎁 Mở trang New User Benefits...');
    await openBenefitsPage(page, log);

    // Token API có thể bị từ chối -> fallback login browser
    const needLogin = await page.evaluate(() => {
      const d = document.querySelector('#login-dialog');
      return !!(d && d.offsetParent !== null);
    }).catch(() => false);
    if (needLogin) {
      log('🔐 Session API không được chấp nhận → login bằng browser');
      sessionAuth = null;
      await doBrowserLogin();
      await openBenefitsPage(page, log);
    }

    try {
      await page.waitForFunction(() => {
        const btn = document.querySelector('.nb-benefit-trial button');
        if (!btn) return false;
        const text = (btn.innerText || '').trim();
        return /claim now|去领取|view now|去查看|claimed|已领取/i.test(text);
      }, { timeout: 20000 });
    } catch {}

    const trialState = await page.evaluate(() => {
      const btn = document.querySelector('.nb-benefit-trial button');
      return btn ? {
        text: (btn.innerText || '').trim(),
        disabled: !!btn.disabled,
        className: btn.className || '',
      } : null;
    });
    log('🎁 Trial button: ' + JSON.stringify(trialState));

    if (!trialState) {
      const bodyText = await page.evaluate(() => (document.body?.innerText || '').slice(0, 500)).catch(() => '');
      throw new Error('Không thấy nút trial. Page: ' + bodyText);
    }

    let claimed = false;
    let alreadyClaimed = false;
    if (/view now|去查看|claimed|已领取/i.test(trialState.text)) {
      alreadyClaimed = true;
      log('✓ Trial đã được claim trước đó');
    } else if (trialState.disabled) {
      throw new Error('Nút trial bị disabled: ' + JSON.stringify(trialState));
    } else {
      claimTrialResult = null;
      await page.evaluate(() => document.querySelector('.nb-benefit-trial button')?.click());
      log('🖱️ Đã click Claim now, chờ API claimTrial...');
      let solvedClaim = 0;
      let reclicked = false;
      let round3316 = 0;
      let done3316 = false;
      while (!done3316) {
      for (let i = 0; i < 180; i++) {
        if (claimTrialResult !== null) break;
        await hydrateCaptchaBuffers(imageBuffers, log);
        // Captcha chặn claim -> giải rồi thử lại
        if (imageBuffers.back && imageBuffers.shadow && solvedClaim < 3) {
          solvedClaim++;
          let solved;
          if (typeof config.requestCaptchaOffset === 'function') {
            log(`🧩 Captcha chặn claim (lần ${solvedClaim}/3), chờ user giải qua API...`);
            const geom = await page.evaluate(() => {
              const img = document.querySelector('#aliyunCaptcha-img');
              const body = document.querySelector('#aliyunCaptcha-sliding-body');
              const slider = document.querySelector('#aliyunCaptcha-sliding-slider');
              const puzzle = document.querySelector('#aliyunCaptcha-puzzle');
              return {
                imgWidth: img ? img.getBoundingClientRect().width : null,
                trackWidth: body && slider ? body.getBoundingClientRect().width - slider.getBoundingClientRect().width : null,
                puzzleWidth: puzzle ? puzzle.getBoundingClientRect().width : null,
              };
            }).catch(() => ({}));
            const suggestedOffset = await suggestOffset(imageBuffers.back, imageBuffers.shadow, geom, log).catch(() => null);
            const pieceTarget = await config.requestCaptchaOffset({
              back: imageBuffers.back,
              shadow: imageBuffers.shadow,
              attempt: solvedClaim,
              suggestedOffset,
              ...geom,
            });
            solved = await dragToPieceTarget(page, pieceTarget, log);
          } else {
            log(`🧩 Captcha chặn claim (lần ${solvedClaim}/3), giải...`);
            solved = await solveAliyunPuzzle(page, imageBuffers, log, { maxAttempts: 3, powDelay: 6000 });
          }
          initCaptcha = null;
          imageBuffers.back = null;
          imageBuffers.shadow = null;
          imageBuffers.backUrl = null;
          imageBuffers.shadowUrl = null;
          if (!solved?.success) throw new Error('Giải captcha claim thất bại: ' + (solved?.reason || 'user chưa giải đúng'));
          log('✅ Captcha claim OK');
          await sleep(2500);
          // Một số browser nhẹ không chạy callback claim của site -> tự gọi API.
          if (claimTrialResult === null) {
            const param = await page.evaluate(() => window.__ctvmCaptchaParam).catch(() => null);
            if (param) {
              log('🔁 Site không bắn claimTrial - tự gọi API bằng captcha param của page...');
              const raw = await page.evaluate(async (p) => {
                const token = localStorage.getItem('token');
                const userId = localStorage.getItem('userId');
                const res = await fetch('https://api.vmoscloud.com/vcpcloud/api/newUserBenefits/claimTrial', {
                  method: 'POST',
                  headers: {
                    'content-type': 'application/json', token, userId,
                    clientType: 'web', appVersion: '312070331',
                    requestsource: 'wechat-miniapp', SupplierType: '0',
                    'X-Tenant': 'vmoscloud', 'Accept-Language': 'en',
                  },
                  body: JSON.stringify({ captchaVerifyParam: p }),
                });
                return await res.text();
              }, param).catch((e) => String(e));
              try { claimTrialResult = JSON.parse(raw); } catch { claimTrialResult = { raw: String(raw).slice(0, 300) }; }
              log('🧾 claimTrial tự gọi: ' + JSON.stringify(claimTrialResult).slice(0, 300));
            }
          }
          if (!reclicked) {
            reclicked = true;
            // Ưu tiên click chuột thật; fallback JS click.
            try {
              await page.click('.nb-benefit-trial button', { delay: 50 });
              log('🖱️ Click lại Claim now (chuột thật) sau captcha...');
            } catch {
              await page.evaluate(() => document.querySelector('.nb-benefit-trial button')?.click());
              log('🖱️ Click lại Claim now (JS) sau captcha...');
            }
          }
          continue;
        }
        await sleep(500);
      }
      // 3316 = "Too many people are claiming" -> thử lại sau
      if (claimTrialResult?.code === 3316 && round3316 < Math.max(0, Number(config.max3316Retries ?? 2))) {
        round3316++;
        log(`⏳ VMOS báo quá tải claim (3316) - thử lại lần ${round3316 + 1} sau 20s...`);
        claimTrialResult = null;
        reclicked = false;
        solvedClaim = 0;
        await sleep(20000);
        // Reload để reset captcha widget: sau 3316 widget cũ có thể không còn slider.
        await page.goto('https://cloud.vmoscloud.com/new-user-benefits', { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
        await page.waitForFunction(() => !!document.querySelector('.nb-benefit-trial button'), { timeout: 15000 }).catch(() => {});
        await page.click('.nb-benefit-trial button', { delay: 50 }).catch(async () => {
          await page.evaluate(() => document.querySelector('.nb-benefit-trial button')?.click());
        });
        log('🖱️ Click lại Claim now sau 3316 (đã reload)...');
        continue;
      }
      done3316 = true;
      }
      if (!claimTrialResult || claimTrialResult.code !== 200) {
        throw new Error('Claim trial thất bại: ' + JSON.stringify(claimTrialResult));
      }
      claimed = true;
      log('✅ Claim trial OK: ' + JSON.stringify(claimTrialResult.data || claimTrialResult).slice(0, 500));
      await sleep(2000);
    }

    const after = await page.evaluate(() => ({
      buttonText: (document.querySelector('.nb-benefit-trial button')?.innerText || '').trim(),
      successVisible: !!document.querySelector('.nb-success-dialog'),
      dialogText: (document.querySelector('.nb-success-dialog')?.innerText || '').slice(0, 300),
    })).catch(() => null);

    return {
      ok: true,
      email: account.email,
      claimed,
      alreadyClaimed,
      claimResult: claimTrialResult,
      after,
      auth: sessionAuth ? { userId: sessionAuth.userId || null, token: sessionAuth.token || null, mobilePhone: sessionAuth.mobilePhone || null } : null,
    };
  } finally {
    await browser.close().catch(() => {});
  }
}

export { parseAccount, claimTrialCaptchaOnly };

// ============================================================
// CAPTCHA-ONLY: chỉ load captcha (trang trắng), claim bằng API HTTP
// ============================================================
const CAPTCHA_WIDGET_HTML = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<div id="cap"></div>
<script src="https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js"></script>
<script>
window.__ctvmParam = null;
window.__ctvmInstance = null;
initAliyunCaptcha({
  SceneId: "5jvar3wp", prefix: "69r0rc", mode: "popup", element: "#cap", region: "sgp",
  captchaVerifyCallback: async function (p) { window.__ctvmParam = p; return { captchaResult: true, bizResult: true }; },
  onBizResultCallback: function () {},
  getInstance: function (i) { window.__ctvmInstance = i; },
  slideStyle: { width: 360, height: 40 }, language: "en",
});
</script></body></html>`;

async function claimTrialCaptchaOnly(accountInput, config = {}, log = console.log) {
  const account = parseAccount(accountInput);
  if (!account) throw new Error('Account không hợp lệ. Cần "email|password"');

  const auth = await apiLogin(account, log);
  const info = await apiTrialInfo(auth, log).catch(() => null);
  if (info && (info.trialClaimed === true || info.trialAvailable === false) && process.env.CTVM_SKIP_PRECHECK !== '1') {
    log('✓ Trial đã claim trước đó (API)');
    return { ok: true, email: account.email, claimed: false, alreadyClaimed: true, claimResult: null, after: null, auth: { userId: auth.userId || null, mobilePhone: auth.mobilePhone || null } };
  }

  const browserMode = String(config.browser || process.env.VMOS_BROWSER || 'chrome').toLowerCase();
  const browser = browserMode === 'lightpanda'
    ? await launchLightpanda({ binaryPath: config.lightpandaPath, log })
    : browserMode === 'obscura'
      ? await launchObscura({ binaryPath: config.obscuraPath, log })
      : await launchChrome({ headless: config.headless ?? (process.env.HEADLESS !== '0'), browserPath: config.browserPath || process.env.BROWSER_PATH || '' }, log);
  const light = !!browser.isLight;

  const imageBuffers = {};
  let initCaptcha = null;

  try {
    let page;
    if (light || browser.isObscura) {
      const pages = await browser.browser.pages().catch(() => []);
      page = pages[0] || await browser.browser.newPage();
    } else {
      [page] = await browser.pages();
    }
    if (!page) throw new Error('Không tạo được page');
    if (!light) {
      await page.setViewport({ width: 1280, height: 800 });
      await page.setUserAgent('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');
    }

    page.on('response', async (res) => {
      const url = res.url();
      try {
        if (/\/back\.png/.test(url)) { imageBuffers.backAt = Date.now(); imageBuffers.backUrl = url; if (!browser.isObscura) imageBuffers.back = await res.buffer(); }
        else if (/\/shadow\.png/.test(url)) { imageBuffers.shadowAt = Date.now(); imageBuffers.shadowUrl = url; if (!browser.isObscura) imageBuffers.shadow = await res.buffer(); }
        if (/captcha.*aliyuncs\.com/.test(url) && res.request().method() === 'POST') {
          const pd = res.request().postData() || '';
          if (pd.includes('Action=InitCaptcha')) { initCaptcha = await res.json(); log('✓ InitCaptcha'); }
        }
      } catch { /* ignore */ }
    });

    let claimResult = null;
    for (let round = 1; round <= 3; round++) {
      log(`🔁 Captcha-only lần ${round}/3`);
      imageBuffers.back = null; imageBuffers.shadow = null; imageBuffers.backUrl = null; imageBuffers.shadowUrl = null;
      initCaptcha = null;
      await page.setContent(CAPTCHA_WIDGET_HTML, { waitUntil: 'domcontentloaded' });
      let ready = false;
      for (let i = 0; i < 60; i++) {
        if (await page.evaluate(() => !!window.__ctvmInstance).catch(() => false)) { ready = true; break; }
        await sleep(500);
      }
      if (!ready) throw new Error('Captcha widget không khởi tạo được');
      await page.evaluate(() => window.__ctvmInstance.show());
      const deadline = Date.now() + 25000;
      while ((!imageBuffers.back || !imageBuffers.shadow) && !(imageBuffers.backUrl && imageBuffers.shadowUrl) && Date.now() < deadline) await sleep(500);
      await hydrateCaptchaBuffers(imageBuffers, log);

      let solved;
      if (typeof config.requestCaptchaOffset === 'function') {
        log('🧩 Chờ user giải captcha qua API...');
        const geom = await page.evaluate(() => {
          const img = document.querySelector('#aliyunCaptcha-img');
          const body = document.querySelector('#aliyunCaptcha-sliding-body');
          const slider = document.querySelector('#aliyunCaptcha-sliding-slider');
          const puzzle = document.querySelector('#aliyunCaptcha-puzzle');
          return {
            imgWidth: img ? img.getBoundingClientRect().width : null,
            trackWidth: body && slider ? body.getBoundingClientRect().width - slider.getBoundingClientRect().width : null,
            puzzleWidth: puzzle ? puzzle.getBoundingClientRect().width : null,
          };
        }).catch(() => ({}));
        const suggestedOffset = await suggestOffset(imageBuffers.back, imageBuffers.shadow, geom, log).catch(() => null);
        const pieceTarget = await config.requestCaptchaOffset({ back: imageBuffers.back, shadow: imageBuffers.shadow, attempt: round, suggestedOffset, ...geom });
        solved = await dragToPieceTarget(page, pieceTarget, log);
      } else {
        log('🧩 Auto-solve captcha...');
        solved = await solveAliyunPuzzle(page, imageBuffers, log, { maxAttempts: 3, powDelay: 6000 });
      }
      if (!solved?.success) throw new Error('Giải captcha thất bại: ' + (solved?.reason || 'unknown'));

      const param = await page.evaluate(() => window.__ctvmParam).catch(() => null);
      if (!param) throw new Error('Không lấy được captchaVerifyParam sau khi giải');
      log(`✅ Có captchaVerifyParam (${param.length} ký tự) - gọi claimTrial...`);

      const proxyList = String(config.claimProxies || process.env.CLAIM_PROXIES || '')
        .split(',').map((x) => x.trim()).filter(Boolean);
      let claimProxy = proxyList.length
        ? proxyList[proxyCursor++ % proxyList.length]
        : (config.claimProxy || process.env.CLAIM_PROXY || process.env.CLAIM_PROXY_URL);
      if (config.proxyPool) claimProxy = config.proxyPool.pick() || claimProxy;
      if (claimProxy) {
        log(`🌐 Gọi claimTrial qua proxy: ${claimProxy}`);
        try {
          claimResult = await curlClaimTrial(auth, param, claimProxy);
        } catch (e) {
          log(`⚠️ Proxy lỗi: ${e.message}`);
          config.proxyPool?.markFailed(claimProxy);
          claimResult = null;
        }
      } else {
        const res = await fetch(`${API_BASE}/newUserBenefits/claimTrial`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json', token: auth.token, userId: String(auth.userId || 0),
            clientType: 'web', appVersion: '312070331', requestsource: 'wechat-miniapp',
            SupplierType: '0', 'X-Tenant': 'vmoscloud', 'Accept-Language': 'en',
            Origin: 'https://cloud.vmoscloud.com', Referer: 'https://cloud.vmoscloud.com/',
          },
          body: JSON.stringify({ captchaVerifyParam: param }),
        });
        claimResult = await res.json().catch(() => ({ code: res.status }));
      }
      log('🧾 claimTrial: ' + JSON.stringify(claimResult).slice(0, 300));
      if (!claimResult) {
        if (round < 3) { log('🔁 Thử lại với captcha/proxy khác...'); await sleep(1000); continue; }
        break;
      }
      if (claimResult.code === 200) {
        config.proxyPool?.markOk(claimProxy);
        break;
      }
      if (claimResult.code !== 3316) break;
      config.proxyPool?.markFailed(claimProxy);
      log('⏳ VMOS quá tải claim (3316) - thử lại sau 20s với captcha mới...');
      await sleep(20000);
    }

    if (!claimResult || claimResult.code !== 200) {
      throw new Error('Claim trial thất bại: ' + JSON.stringify(claimResult));
    }
    return {
      ok: true, email: account.email, claimed: true, alreadyClaimed: false,
      claimResult, after: null,
      auth: { userId: auth.userId || null, token: auth.token || null, mobilePhone: auth.mobilePhone || null },
    };
  } finally {
    await browser.close().catch(() => {});
  }
}
