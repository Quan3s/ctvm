import { spawn } from 'node:child_process';

const VMOS_TEST_URL = 'https://api.vmoscloud.com/vcpcloud/api/configure/getSystemConfig?configKey=app_theme';

/**
 * Nguồn proxy free + chu kỳ reset riêng của từng provider.
 * Mỗi provider được refresh độc lập theo refreshMs.
 */
export function defaultSources(country = '') {
  const cc = String(country || '').toUpperCase();
  return [
    {
      name: 'proxifly', refreshMs: 5 * 60_000,
      urls: ['https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/all/data.txt'],
    },
    {
      name: 'iplocate', refreshMs: 30 * 60_000,
      urls: [cc
        ? `https://raw.githubusercontent.com/iplocate/free-proxy-list/main/countries/${cc}/proxies.txt`
        : 'https://raw.githubusercontent.com/iplocate/free-proxy-list/main/all-proxies.txt'],
    },
    {
      name: 'monosans', refreshMs: 60 * 60_000,
      urls: [
        'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt',
        'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks4.txt',
        'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks5.txt',
      ],
    },
    {
      name: 'aliilapro', refreshMs: 60 * 60_000,
      urls: [
        'https://raw.githubusercontent.com/ALIILAPRO/Proxy/main/http.txt',
        'https://raw.githubusercontent.com/ALIILAPRO/Proxy/main/socks4.txt',
        'https://raw.githubusercontent.com/ALIILAPRO/Proxy/main/socks5.txt',
      ],
    },
    {
      name: 'proxyscrape', refreshMs: 60 * 60_000,
      urls: [
        'https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=http&proxy_format=ipport&format=json' + (cc ? `&country=${cc}` : ''),
        'https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=socks5&proxy_format=ipport&format=json' + (cc ? `&country=${cc}` : ''),
      ],
    },
  ];
}

const HOST_RE = /^\d{1,3}(\.\d{1,3}){3}:\d{1,5}$/;

function parseLines(text, proto) {
  return text.split(/\r?\n/).map((l) => l.trim())
    .map((l) => {
      if (/^(http|https|socks4|socks5):\/\//i.test(l)) return l.replace(/^https:/i, 'http:');
      if (HOST_RE.test(l)) return `${proto || 'http'}://${l}`;
      return null;
    })
    .filter(Boolean);
}

function parseProxyScrape(text, proto) {
  try {
    const data = JSON.parse(text);
    const list = data.proxies || data.data || [];
    return list.map((x) => {
      if (typeof x === 'string') return x.includes('://') ? x : `${proto}://${x}`;
      const p = x.proxy || `${x.ip}:${x.port}`;
      const protocol = x.protocol || proto || 'http';
      return p.includes('://') ? p : `${protocol}://${p}`;
    });
  } catch {
    return [];
  }
}

function testProxy(proxy, testUrl, timeoutSec = 6) {
  return new Promise((resolve) => {
    const child = spawn('curl', ['-sS', '-m', String(timeoutSec), '-x', proxy, '-o', '/dev/null', '-w', '%{http_code}', testUrl], { stdio: ['ignore', 'pipe', 'ignore'] });
    let code = '';
    child.stdout.on('data', (d) => { code += d; });
    child.on('error', () => resolve(false));
    child.on('close', () => resolve(code.trim() && code.trim() !== '000'));
  });
}

export class ProxyPool {
  constructor({
    country = process.env.PROXY_COUNTRY || '',
    testUrl = VMOS_TEST_URL,
    maxPool = Number(process.env.PROXY_POOL_MAX || 200),
    concurrency = Number(process.env.PROXY_POOL_CONCURRENCY || 128),
    sources = defaultSources(country),
    log = console.log,
  } = {}) {
    this.sources = sources;
    this.testUrl = testUrl;
    this.maxPool = maxPool;
    this.concurrency = concurrency;
    this.log = log;
    this.entries = new Map(); // proxy -> { proxy, source, ok, fails, lastOk, lastFail }
    this.lastFetch = new Map();
    this.refreshing = null;
    this.timer = null;
  }

  get alive() {
    return [...this.entries.values()].filter((e) => e.ok);
  }

  stats() {
    const bySource = {};
    for (const s of this.sources) bySource[s.name] = { lastFetch: this.lastFetch.get(s.name) || null };
    return { size: this.entries.size, alive: this.alive.length, bySource };
  }

  async fetchSource(src) {
    const now = Date.now();
    const last = this.lastFetch.get(src.name) || 0;
    if (now - last < src.refreshMs) return [];
    const out = [];
    for (const url of src.urls) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(25000) });
        if (!res.ok) continue;
        const text = await res.text();
        out.push(...(/proxyscrape/.test(url) ? parseProxyScrape(text, src.name === 'proxyscrape' ? 'http' : 'http') : parseLines(text)));
      } catch { /* ignore */ }
    }
    this.lastFetch.set(src.name, now);
    this.log(`[proxy-pool] ${src.name}: ${out.length} proxy`);
    return out;
  }

  async refresh(force = false) {
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      if (force) this.lastFetch.clear();
      const candidates = new Set();
      for (const src of this.sources) {
        for (const p of await this.fetchSource(src)) candidates.add(p);
      }
      const fresh = [...candidates].filter((p) => !this.entries.has(p)).slice(0, 400);
      if (!fresh.length) return this.stats();
      this.log(`[proxy-pool] test ${fresh.length} proxy mới...`);

      let i = 0;
      const found = [];
      const worker = async () => {
        while (i < fresh.length) {
          const p = fresh[i++];
          const ok = await testProxy(p, this.testUrl);
          if (ok) {
            found.push(p);
            this.entries.set(p, { proxy: p, ok: true, fails: 0, lastOk: Date.now(), lastFail: 0 });
          }
        }
      };
      await Promise.all(Array.from({ length: this.concurrency }, worker));
      this.log(`[proxy-pool] sống: ${found.length}/${fresh.length} (pool ${this.alive.length})`);

      // Giới hạn pool
      if (this.alive.length > this.maxPool) {
        const sorted = this.alive.sort((a, b) => (b.lastOk || 0) - (a.lastOk || 0));
        for (const e of sorted.slice(this.maxPool)) this.entries.delete(e.proxy);
      }
      return this.stats();
    })().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  pick() {
    const alive = this.alive;
    if (!alive.length) return null;
    // ưu tiên proxy chưa fail gần đây, ngẫu nhiên trong nhóm tốt
    const good = alive.filter((e) => e.fails === 0);
    const list = good.length ? good : alive;
    return list[Math.floor(Math.random() * list.length)].proxy;
  }

  markFailed(proxy) {
    const e = this.entries.get(proxy);
    if (!e) return;
    e.fails += 1;
    e.lastFail = Date.now();
    if (e.fails >= 2) e.ok = false;
  }

  markOk(proxy) {
    const e = this.entries.get(proxy);
    if (e) { e.ok = true; e.fails = 0; e.lastOk = Date.now(); }
  }

  start(intervalMs = Number(process.env.PROXY_POOL_REFRESH_MS || 60_000)) {
    if (this.timer) return this.timer;
    this.refresh().catch(() => {});
    this.timer = setInterval(() => this.refresh().catch(() => {}), intervalMs);
    this.timer.unref?.();
    return this.timer;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
