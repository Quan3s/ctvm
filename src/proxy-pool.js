import { spawn } from 'node:child_process';
import fs from 'node:fs';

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

import net from 'node:net';
import tls from 'node:tls';
import dns from 'node:dns/promises';

/** Nối tới host:port xuyên qua proxy (http CONNECT / socks4 / socks5). */
function proxyTunnel(proxy, host, port, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const m = String(proxy).match(/^(https?|socks4|socks5):\/\/([^:]+):(\d+)$/i);
    if (!m) return reject(new Error('proxy không hợp lệ'));
    const [, scheme, phost, pport] = m;
    const sock = net.connect({ host: phost, port: Number(pport) });
    const timer = setTimeout(() => { sock.destroy(); reject(new Error('timeout')); }, timeoutMs);
    const done = (err) => {
      clearTimeout(timer);
      sock.removeAllListeners('data');
      sock.removeAllListeners('error');
      if (err) { sock.destroy(); reject(err); } else { resolve(sock); }
    };
    sock.once('error', (e) => done(e));
    sock.once('connect', async () => {
      try {
        if (/^socks5$/i.test(scheme)) {
          sock.write(Buffer.from([5, 1, 0]));
          let buf = Buffer.alloc(0);
          const onData = (d) => {
            buf = Buffer.concat([buf, d]);
            if (buf.length >= 2 && buf[0] === 5) {
              sock.removeListener('data', onData);
              if (buf[1] !== 0) return done(new Error('socks5 auth fail'));
              const h = Buffer.from(host);
              sock.write(Buffer.concat([Buffer.from([5, 1, 0, 3, h.length]), h, Buffer.from([port >> 8, port & 255])]));
            }
          };
          sock.on('data', onData);
          const onReply = (d) => {
            if (d.length >= 10 || (d.length >= 5 && d[3] === 3)) {
              sock.removeListener('data', onReply);
              if (d[1] === 0) done(); else done(new Error('socks5 connect fail ' + d[1]));
            }
          };
          sock.on('data', onReply);
        } else if (/^socks4$/i.test(scheme)) {
          const { address } = await dns.lookup(host, { family: 4 });
          const ip = address.split('.').map(Number);
          sock.write(Buffer.from([4, 1, port >> 8, port & 255, ...ip, 0]));
          sock.once('data', (d) => {
            if (d.length >= 2 && d[1] === 90) done(); else done(new Error('socks4 connect fail ' + (d[1] ?? '?')));
          });
        } else {
          sock.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`);
          let buf = '';
          const onData = (d) => {
            buf += d.toString();
            if (buf.includes('\r\n\r\n')) {
              sock.removeListener('data', onData);
              if (/^HTTP\/1\.[01] 200/.test(buf)) done(); else done(new Error('http proxy fail: ' + buf.split('\r\n')[0]));
            }
          };
          sock.on('data', onData);
        }
      } catch (e) { done(e); }
    });
  });
}

/** Test proxy bằng 1 request HTTPS in-process (không spawn process). */
async function testProxy(proxy, testUrl, timeoutSec = 6) {
  const url = new URL(testUrl);
  const host = url.hostname;
  const port = Number(url.port || 443);
  const timeoutMs = timeoutSec * 1000;
  try {
    const sock = await proxyTunnel(proxy, host, port, timeoutMs);
    return await new Promise((resolve) => {
      const timer = setTimeout(() => { sock.destroy(); resolve(false); }, timeoutMs);
      const t = tls.connect({ socket: sock, servername: host });
      t.once('error', () => { clearTimeout(timer); resolve(false); });
      t.once('secureConnect', () => {
        t.write(`GET ${url.pathname}${url.search} HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: ctvm\r\nConnection: close\r\n\r\n`);
      });
      let buf = '';
      t.on('data', (d) => {
        buf += d.toString();
        if (buf.includes('\r\n')) {
          clearTimeout(timer);
          const code = Number((buf.match(/^HTTP\/1\.[01] (\d+)/) || [])[1]);
          t.destroy();
          resolve(code >= 200 && code < 500);
        }
      });
    });
  } catch {
    return false;
  }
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
    this.country = country;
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
      // Ưu tiên binary native (proxyfilter) nếu có: nhẹ RAM hơn nhiều.
      const bin = process.env.PROXY_FILTER_BIN || (fs.existsSync('/usr/local/bin/proxyfilter') ? '/usr/local/bin/proxyfilter' : '');
      if (bin) {
        const alive = await this.runBinary(bin);
        for (const p of alive) {
          const e = this.entries.get(p) || { proxy: p, fails: 0 };
          e.ok = true; e.lastOk = Date.now();
          this.entries.set(p, e);
        }
        this.log(`[proxy-pool] binary: ${alive.length} proxy sống (pool ${this.alive.length})`);
        return this.stats();
      }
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

  runBinary(bin) {
    const args = [
      '--country', this.country || '',
      '--concurrency', String(this.concurrency),
      '--timeout', '6s',
      '--limit', String(Number(process.env.PROXY_FILTER_LIMIT || 800)),
    ];
    if (process.env.PROXY_FILTER_RESIDENTIAL === '1') args.push('--residential');
    return new Promise((resolve) => {
      const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.on('error', () => resolve([]));
      child.on('close', () => resolve(out.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)));
    });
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
