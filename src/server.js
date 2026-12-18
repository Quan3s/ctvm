import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { claimTrialForAccount, claimTrialCaptchaOnly, apiLoginForAccount, parseAccount } from './claim-trial.js';
import { createShareForAccount } from './share.js';
import { ProxyPool } from './proxy-pool.js';

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '256kb' }));
const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
app.use(express.static(PUBLIC_DIR));

const port = Number(process.env.PORT || process.env.CLAIM_PORT || 3001);
const DEFAULT_API_KEY = 'asynctas';
const apiKeys = new Set(
  (process.env.API_KEY || process.env.API_KEYS || DEFAULT_API_KEY)
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean),
);

const MAX_ATTEMPTS = Math.max(1, Number(process.env.CLAIM_MAX_ATTEMPTS || 3));

const proxyPool = process.env.PROXY_POOL === '1'
  ? new ProxyPool({ country: process.env.PROXY_COUNTRY || '' })
  : null;
if (proxyPool) proxyPool.start();
const RAM_PER_BROWSER_MB = Math.max(80, Number(process.env.CLAIM_RAM_PER_BROWSER_MB || 350));
const RAM_RESERVE_MB = Math.max(0, Number(process.env.CLAIM_RAM_RESERVE_MB || 512));
const MAX_CONCURRENCY = Math.max(1, Number(process.env.CLAIM_MAX_CONCURRENCY || 8));
const MIN_CONCURRENCY = Math.max(1, Number(process.env.CLAIM_MIN_CONCURRENCY || 1));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function availableRamMb() {
  try {
    const mem = fs.readFileSync('/proc/meminfo', 'utf8');
    const m = mem.match(/MemAvailable:\s+(\d+)\s+kB/);
    if (m) return Math.floor(Number(m[1]) / 1024);
  } catch {
    /* not linux */
  }
  return Math.floor(os.freemem() / (1024 * 1024));
}

/** Số browser được phép chạy song song theo RAM còn trống hiện tại. */
function ramConcurrency() {
  const avail = availableRamMb();
  const byRam = Math.floor(Math.max(0, avail - RAM_RESERVE_MB) / RAM_PER_BROWSER_MB) || 1;
  const envCap = process.env.CLAIM_CONCURRENCY ? Number(process.env.CLAIM_CONCURRENCY) : Infinity;
  return Math.max(MIN_CONCURRENCY, Math.min(MAX_CONCURRENCY, envCap, byRam));
}

let active = 0;
const queue = [];

// ---- phiên captcha cho user tự giải qua API ----
const CAPTCHA_TTL_MS = Math.max(30000, Number(process.env.CAPTCHA_TTL_MS || 300000));
const captchaSessions = new Map();

function pump() {
  const limit = ramConcurrency();
  while (active < limit && queue.length) {
    const job = queue.shift();
    active += 1;
    job.run().finally(() => {
      active -= 1;
      pump();
    });
  }
}

function enqueue(task) {
  return new Promise((resolve, reject) => {
    queue.push({
      run: async () => {
        try {
          resolve(await task());
        } catch (err) {
          reject(err);
        }
      },
    });
    pump();
  });
}

async function claimWithRetry(account, config, log, runner = claimTrialForAccount, attempts = MAX_ATTEMPTS) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await runner(account, config, log);
    } catch (err) {
      lastErr = err;
      log(`[retry ${i}/${attempts}] ${parseAccount(account)?.email || '?'}: ${err.message || err}`);
      if (i < attempts) await sleep(1500 * i);
    }
  }
  throw lastErr;
}

function requireKey(req, res, next) {
  const key = String(req.headers['x-api-key'] || req.query.apikey || req.query.apiKey || '');
  if (!apiKeys.has(key)) {
    return res.status(401).json({ ok: false, error: 'invalid api key' });
  }
  next();
}

/** Claim xong thì tạo link stream share (best-effort, không làm fail claim). */
async function attachShare(result, body = {}) {
  if (!result?.ok || !result.claimed || !result.auth?.token) return result;
  const wantShare = body.share === true || (body.share !== false && process.env.CTVM_AUTO_SHARE !== '0');
  if (!wantShare) return result;
  try {
    result.share = await createShareForAccount(result.auth, {
      hours: Number(body.shareHours || process.env.CTVM_SHARE_HOURS || 12),
      equipmentId: body.shareEquipmentId,
      padCode: body.sharePadCode,
      attempts: Number(body.shareAttempts || 6),
      delayMs: Number(body.shareDelayMs || 8000),
    });
  } catch (err) {
    result.share = { ok: false, error: err.message || String(err) };
  }
  return result;
}

function parseAccountsFromBody(body) {
  if (!body) return [];
  if (Array.isArray(body)) return body;
  if (Array.isArray(body.accounts)) return body.accounts;
  if (typeof body.accounts === 'string') {
    return body.accounts.split(/\r?\n|,/).map((s) => s.trim()).filter(Boolean);
  }
  if (body.account) return [body.account];
  if (body.email && body.password) return [{ email: body.email, password: body.password }];
  if (typeof body.data === 'string') return body.data.split(/\r?\n|,/).map((s) => s.trim()).filter(Boolean);
  return [];
}

function buildConfig(req) {
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  return {
    headless: b.headless ?? (process.env.HEADLESS !== '0'),
    browser: b.browser || process.env.VMOS_BROWSER || 'chrome',
    browserPath: b.browserPath || process.env.BROWSER_PATH || '',
    lightpandaPath: b.lightpandaPath || process.env.LIGHTPANDA_PATH || '',
    obscuraPath: b.obscuraPath || process.env.OBSCURA_PATH || '',
    useWarp: b.useWarp ?? (process.env.WARP_ENABLED === 'true'),
    hybrid: b.hybrid ?? (process.env.CLAIM_HYBRID !== '0'),
    manual: !!b.manual,
    captchaOnly: !!b.captchaOnly,
    claimProxy: b.claimProxy || process.env.CLAIM_PROXY || '',
    claimProxies: b.claimProxies || process.env.CLAIM_PROXIES || '',
    ...(proxyPool ? { proxyPool } : {}),
  };
}

app.get('/api', (_req, res) => {
  res.json({
    ok: true,
    service: 'vmos-claim-api',
    endpoints: {
      'GET /health': 'status',
      'POST /claim-trial': 'body: {account:"email|password"} or {email,password} or {accounts:[...]}, share?, shareHours? ; header x-api-key',
      'POST /share': 'body: {account:"email|password", shareHours?, equipmentId?, padCode?} -> link /screen/share/<token>',
    },
  });
});

app.get(['/health', '/ping'], (_req, res) => {
  res.json({
    ok: true,
    active,
    queued: queue.length,
    concurrency: ramConcurrency(),
    ram: { availableMb: availableRamMb(), perBrowserMb: RAM_PER_BROWSER_MB, reserveMb: RAM_RESERVE_MB },
    maxAttempts: MAX_ATTEMPTS,
    proxyPool: proxyPool ? proxyPool.stats() : null,
  });
});

app.post(['/claim-trial', '/claim', '/trial'], requireKey, async (req, res) => {
  const accounts = parseAccountsFromBody(req.body);
  if (!accounts.length) {
    return res.status(400).json({ ok: false, error: 'Missing account. Use {"account":"email|password"} or {"email":"...","password":"..."} or {"accounts":[...]}' });
  }

  const invalid = accounts.map(parseAccount).findIndex((a) => !a);
  if (invalid !== -1) {
    return res.status(400).json({ ok: false, error: `Invalid account at index ${invalid}. Expected email|password` });
  }

  const config = buildConfig(req);

  if (config.captchaOnly) {
    if (accounts.length !== 1) return res.status(400).json({ ok: false, error: 'captchaOnly chỉ hỗ trợ 1 account mỗi request' });
    const email = parseAccount(accounts[0])?.email || null;
    try {
      const result = await enqueue(() => claimWithRetry(accounts[0], config, (m) => console.log(`[claim:${email}] ${m}`), claimTrialCaptchaOnly));
      return res.json(await attachShare(result, req.body || {}));
    } catch (err) {
      return res.status(500).json({ ok: false, email, error: err.message || String(err) });
    }
  }

  if (config.manual) {
    if (accounts.length !== 1) {
      return res.status(400).json({ ok: false, error: 'manual chỉ hỗ trợ 1 account mỗi request' });
    }
    const email = parseAccount(accounts[0])?.email || null;
    const log = (m) => console.log(`[claim:${email}] ${m}`);

    let captureResolve;
    const captureReady = new Promise((r) => { captureResolve = r; });
    config.requestCaptchaOffset = (info) => new Promise((resolve, reject) => {
      captureResolve({ info, resolve, reject });
    });

    const claim = enqueue(() => claimWithRetry(accounts[0], config, log))
      .then((result) => ({ type: 'done', result }))
      .catch((err) => ({ type: 'error', error: err.message || String(err) }));

    const outcome = await Promise.race([
      captureReady.then((c) => ({ type: 'captcha', capture: c })),
      claim,
    ]);

    if (outcome.type === 'done') return res.json(outcome.result);
    if (outcome.type === 'error') return res.status(500).json({ ok: false, email, error: outcome.error });

    const { info, resolve, reject } = outcome.capture;
    const id = randomUUID();
    const timer = setTimeout(() => {
      captchaSessions.delete(id);
      reject(new Error('captcha timeout'));
    }, CAPTCHA_TTL_MS);
    timer.unref?.();

    captchaSessions.set(id, {
      id,
      info,
      createdAt: Date.now(),
      expiresAt: Date.now() + CAPTCHA_TTL_MS,
      submit(offset) {
        clearTimeout(timer);
        resolve(offset);
      },
      cancel() {
        clearTimeout(timer);
        reject(new Error('captcha cancelled'));
      },
      claim,
    });

    return res.json({
      ok: true,
      status: 'captcha_required',
      id,
      email,
      attempt: info.attempt,
      imageWidth: info.imgWidth,
      trackWidth: info.trackWidth,
      suggestedOffset: info.suggestedOffset ?? null,
      back: info.back.toString('base64'),
      shadow: info.shadow.toString('base64'),
      expiresInMs: CAPTCHA_TTL_MS,
      hint: 'POST /captcha/{id} {"offset": <px>} hoặc {"ratio": 0..1}; offset là vị trí piece trên ảnh (0..imageWidth)',
    });
  }

  if (accounts.length === 1) {
    try {
      const result = await enqueue(() => claimWithRetry(accounts[0], config, (m) => console.log(`[claim] ${m}`)));
      return res.json(await attachShare(result, req.body || {}));
    } catch (err) {
      return res.status(500).json({ ok: false, email: parseAccount(accounts[0])?.email || null, error: err.message || String(err) });
    }
  }

  const results = await Promise.all(accounts.map((acc) => enqueue(async () => {
    try {
      return await claimWithRetry(acc, config, (m) => console.log(`[claim:${parseAccount(acc).email}] ${m}`));
    } catch (err) {
      return { ok: false, email: parseAccount(acc)?.email || null, error: err.message || String(err) };
    }
  })));
  const ok = results.filter((r) => r && r.ok).length;
  return res.json({ ok: ok === results.length, total: results.length, success: ok, failed: results.length - ok, results });
});

// Tạo link share cho account đã claim trước đó.
app.post(['/share', '/claim-share'], requireKey, async (req, res) => {
  const body = req.body || {};
  const account = body.account || (body.email && body.password ? { email: body.email, password: body.password } : null);
  if (!parseAccount(account)) {
    return res.status(400).json({ ok: false, error: 'Missing account. Use {"account":"email|password"}' });
  }
  try {
    const auth = await apiLoginForAccount(account, (m) => console.log(`[share:${parseAccount(account).email}] ${m}`));
    const share = await enqueue(() => createShareForAccount(auth, {
      hours: Number(body.shareHours || process.env.CTVM_SHARE_HOURS || 12),
      equipmentId: body.equipmentId,
      padCode: body.padCode,
      attempts: Number(body.attempts || 3),
      delayMs: Number(body.delayMs || 5000),
    }));
    return res.json({ ok: true, email: parseAccount(account).email, ...share });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || String(err) });
  }
});

app.get('/captcha/:id', (req, res) => {
  const s = captchaSessions.get(req.params.id);
  if (!s) return res.status(404).json({ ok: false, error: 'captcha session không tồn tại hoặc đã hết hạn' });
  return res.json({
    ok: true,
    id: s.id,
    attempt: s.info.attempt,
    imageWidth: s.info.imgWidth,
    trackWidth: s.info.trackWidth,
    suggestedOffset: s.info.suggestedOffset ?? null,
    back: s.info.back.toString('base64'),
    shadow: s.info.shadow.toString('base64'),
    expiresAt: s.expiresAt,
  });
});

app.post('/captcha/:id', async (req, res) => {
  const s = captchaSessions.get(req.params.id);
  if (!s) return res.status(404).json({ ok: false, error: 'captcha session không tồn tại hoặc đã hết hạn' });
  const body = req.body || {};
  const width = Number(s.info.imgWidth) || 300;
  let offset = Number(body.offset);
  if (body.ratio != null) offset = Number(body.ratio) * width;
  if (!Number.isFinite(offset) || offset < 0) {
    return res.status(400).json({ ok: false, error: 'Thiếu offset hợp lệ (px) hoặc ratio 0..1' });
  }
  offset = Math.min(offset, width);
  captchaSessions.delete(s.id);
  s.submit(offset);
  const outcome = await s.claim;
  if (outcome.type === 'done') return res.json(outcome.result);
  return res.status(500).json({ ok: false, error: outcome.error });
});

app.delete('/captcha/:id', (req, res) => {
  const s = captchaSessions.get(req.params.id);
  if (!s) return res.status(404).json({ ok: false, error: 'captcha session không tồn tại' });
  captchaSessions.delete(s.id);
  s.cancel();
  return res.json({ ok: true, cancelled: s.id });
});

app.get('/captcha', (_req, res) => {
  res.json({ ok: true, pending: [...captchaSessions.values()].map((s) => ({ id: s.id, attempt: s.info.attempt, createdAt: s.createdAt, expiresAt: s.expiresAt })) });
});

export async function startClaimServer() {
  app.listen(port, '0.0.0.0', () => {
    console.log(`[claim-api] listening 0.0.0.0:${port}`);
    console.log(`[claim-api] key: ${process.env.API_KEY || process.env.API_KEYS ? 'from env' : `default "${DEFAULT_API_KEY}"`}`);
    console.log(`[claim-api] queue: auto theo RAM (${availableRamMb()}MB avail, ${RAM_PER_BROWSER_MB}MB/browser) → ${ramConcurrency()} slot`);
    console.log('[claim-api] POST /claim-trial {"account":"email|password"} (x-api-key)');
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  startClaimServer().catch((err) => {
    console.error('[claim-api] fatal:', err.message);
    process.exit(1);
  });
}

export { app, ramConcurrency, availableRamMb };
