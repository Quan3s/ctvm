import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { claimTrialForAccount, parseAccount } from './claim-trial.js';

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '256kb' }));

const port = Number(process.env.PORT || process.env.CLAIM_PORT || 3001);
const DEFAULT_API_KEY = 'asynctas';
const apiKeys = new Set(
  (process.env.API_KEY || process.env.API_KEYS || DEFAULT_API_KEY)
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean),
);

const MAX_ATTEMPTS = Math.max(1, Number(process.env.CLAIM_MAX_ATTEMPTS || 3));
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

async function claimWithRetry(account, config, log, attempts = MAX_ATTEMPTS) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await claimTrialForAccount(account, config, log);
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
  };
}

app.get('/', (_req, res) => {
  res.json({
    ok: true,
    service: 'vmos-claim-api',
    endpoints: {
      'GET /health': 'status',
      'POST /claim-trial': 'body: {account:"email|password"} or {email,password} or {accounts:[...]} ; header x-api-key',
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

  if (accounts.length === 1) {
    try {
      const result = await enqueue(() => claimWithRetry(accounts[0], config, (m) => console.log(`[claim] ${m}`)));
      return res.json(result);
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
