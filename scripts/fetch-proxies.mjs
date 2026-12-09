#!/usr/bin/env node
// Thu thập proxy free từ các nguồn công khai và test sống/chết.
// Dùng: node scripts/fetch-proxies.mjs [--limit 300] [--out proxies.txt]
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const args = process.argv.slice(2);
const limit = Number(args[args.indexOf('--limit') + 1]) || 300;
const outFile = args.includes('--out') ? args[args.indexOf('--out') + 1] : 'proxies.txt';
const country = (args.includes('--country') ? args[args.indexOf('--country') + 1] : '').toUpperCase();

const GLOBAL_SOURCES = [
  { url: 'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt', proto: 'http' },
  { url: 'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks5.txt', proto: 'socks5' },
  { url: 'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks4.txt', proto: 'socks4' },
  { url: 'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt', proto: 'http' },
  { url: 'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks5.txt', proto: 'socks5' },
  { url: 'https://api.proxyscrape.com/v2/?request=getproxies&protocol=http&timeout=8000&country=all&ssl=all&anonymity=all', proto: 'http' },
  { url: 'https://api.proxyscrape.com/v2/?request=getproxies&protocol=socks5&timeout=8000&country=all&ssl=all&anonymity=all', proto: 'socks5' },
];

const COUNTRY_SOURCES = country ? [
  ...['http', 'socks4', 'socks5'].map((proto) => ({
    url: `https://api.proxyscrape.com/v2/?request=getproxies&protocol=${proto}&timeout=8000&country=${country}&ssl=all&anonymity=all`,
    proto,
  })),
  {
    url: `https://proxylist.geonode.com/api/proxy-list?limit=200&page=1&sort_by=lastChecked&sort_type=desc&country=${country}`,
    proto: 'json-geonode',
  },
  {
    url: `https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/countries/${country}/data.txt`,
    proto: 'auto',
  },
] : [];

const SOURCES = country ? COUNTRY_SOURCES : GLOBAL_SOURCES;

const TEST_URL = 'https://api.vmoscloud.com/vcpcloud/api/configure/getSystemConfig?configKey=app_theme';

async function fetchText(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
    if (!res.ok) return '';
    return await res.text();
  } catch {
    return '';
  }
}

function parseList(text, proto) {
  if (proto === 'json-geonode') {
    try {
      return (JSON.parse(text).data || []).map((x) => `${(x.protocols || ['http'])[0]}://${x.ip}:${x.port}`);
    } catch { return []; }
  }
  if (proto === 'auto') {
    return text.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^(http|socks4|socks5):\/\/\d{1,3}(\.\d{1,3}){3}:\d{1,5}$/.test(l));
  }
  return text.split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^\d{1,3}(\.\d{1,3}){3}:\d{1,5}$/.test(l))
    .map((l) => `${proto}://${l}`);
}

function testProxy(proxy) {
  return new Promise((resolve) => {
    const child = spawn('curl', ['-sS', '-m', '8', '-x', proxy, '-o', '/dev/null', '-w', '%{http_code}', TEST_URL], { stdio: ['ignore', 'pipe', 'ignore'] });
    let code = '';
    child.stdout.on('data', (d) => { code += d; });
    child.on('close', () => resolve(code.trim() && code.trim() !== '000' ? proxy : null));
    child.on('error', () => resolve(null));
  });
}

const all = new Map();
for (const src of SOURCES) {
  const text = await fetchText(src.url);
  const list = parseList(text, src.proto);
  for (const p of list) if (!all.has(p)) all.set(p, true);
  console.log(`[src] ${src.proto} ${list.length} từ ${src.url.split('/').slice(0, 5).join('/')}`);
}

const candidates = [...all.keys()].sort(() => Math.random() - 0.5).slice(0, limit);
console.log(`[test] ${candidates.length} proxy...`);

const working = [];
const CONCURRENCY = 40;
let i = 0;
async function worker() {
  while (i < candidates.length) {
    const p = candidates[i++];
    const ok = await testProxy(p);
    if (ok) {
      working.push(ok);
      console.log('[OK]', ok);
    }
  }
}
await Promise.all(Array.from({ length: CONCURRENCY }, worker));

fs.writeFileSync(outFile, working.join('\n') + (working.length ? '\n' : ''));
console.log(`\n✅ ${working.length}/${candidates.length} proxy sống -> ${outFile}`);
