#!/usr/bin/env node
// Proxy pool: tải danh sách nhiều nguồn, lọc song song, in proxy sống.
// Dùng: node scripts/proxy-pool.mjs [--country VN] [--once] [--watch]
import { ProxyPool } from '../src/proxy-pool.js';

const args = process.argv.slice(2);
const country = args.includes('--country') ? args[args.indexOf('--country') + 1] : (process.env.PROXY_COUNTRY || '');
const watch = args.includes('--watch');

const pool = new ProxyPool({ country });
const stats = await pool.refresh(true);
console.log(JSON.stringify(stats, null, 2));
const alive = pool.alive.map((e) => e.proxy);
console.log(alive.join('\n'));
console.log(`\n✅ ${alive.length} proxy sống`);

if (watch) {
  pool.start();
  setInterval(() => {
    const st = pool.stats();
    console.error(`[pool] alive=${st.alive} size=${st.size}`);
  }, 60000).unref();
} else {
  process.exit(0);
}
