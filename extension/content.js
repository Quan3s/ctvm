(function () {
  'use strict';

  const MAX_RETRY = 3;
  const RETRY_DELAY_MS = 20000;
  let claiming = false;
  let ui = null;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function log(...a) {
    console.log('[ctvm]', ...a);
  }

  function createUI() {
    if (ui && document.body.contains(ui)) return ui;
    const box = document.createElement('div');
    box.id = 'ctvm-panel';
    box.style.cssText = [
      'position:fixed', 'right:16px', 'bottom:16px', 'z-index:2147483647',
      'background:#111', 'color:#fff', 'padding:12px', 'border-radius:10px',
      'font:13px/1.4 system-ui,sans-serif', 'box-shadow:0 4px 20px rgba(0,0,0,.35)',
      'min-width:220px', 'max-width:300px',
    ].join(';');
    box.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
        <div style="font-weight:600">CTVM Claim Trial</div>
        <button id="ctvm-close" style="background:transparent;border:0;color:#aaa;cursor:pointer;font-size:14px">✕</button>
      </div>
      <div id="ctvm-status" style="opacity:.85;margin-bottom:8px">Sẵn sàng</div>
      <button id="ctvm-claim" style="background:#f80;border:0;color:#fff;padding:8px 12px;border-radius:8px;cursor:pointer;font-weight:600">Claim trial</button>`;
    document.body.appendChild(box);
    box.querySelector('#ctvm-close').onclick = () => { box.remove(); ui = null; };
    box.querySelector('#ctvm-claim').onclick = () => claim().catch((e) => setStatus('Lỗi: ' + e.message));
    ui = box;
    return box;
  }

  function setStatus(t) {
    createUI().querySelector('#ctvm-status').textContent = t;
    log(t);
  }

  async function waitFor(fn, timeout = 30000, step = 500) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      const v = fn();
      if (v) return v;
      await sleep(step);
    }
    return null;
  }

  /** Hook fetch/XHR để bắt response của claimTrial (site tự gửi sau khi captcha pass). */
  function hookClaimTrial() {
    if (window.__ctvmHook) return window.__ctvmHook;
    const hook = { last: null, waiters: [] };
    window.__ctvmHook = hook;
    const push = (v) => {
      hook.last = v;
      for (const w of hook.waiters.splice(0)) w(v);
    };

    const origFetch = window.fetch;
    if (origFetch) {
      window.fetch = async function (...args) {
        const res = await origFetch.apply(this, args);
        try {
          const url = String(args[0] && args[0].url ? args[0].url : args[0]);
          if (/newUserBenefits\/claimTrial/.test(url)) res.clone().json().then(push).catch(() => {});
        } catch { /* ignore */ }
        return res;
      };
    }

    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      this.__ctvmUrl = String(url);
      return origOpen.call(this, method, url, ...rest);
    };
    XMLHttpRequest.prototype.send = function (...args) {
      if (/newUserBenefits\/claimTrial/.test(this.__ctvmUrl || '')) {
        this.addEventListener('load', () => {
          try { push(JSON.parse(this.responseText)); } catch { /* ignore */ }
        });
      }
      return origSend.apply(this, args);
    };
    return hook;
  }

  function waitClaim(timeout = 180000) {
    const hook = hookClaimTrial();
    if (hook.last) return Promise.resolve(hook.last);
    return new Promise((resolve) => {
      const t = setTimeout(() => resolve(null), timeout);
      hook.waiters.push((v) => { clearTimeout(t); resolve(v); });
    });
  }

  async function ensureBenefitsPage() {
    if (document.querySelector('.nb-benefit-trial button')) return true;
    const menu = await waitFor(() => [...document.querySelectorAll('a,div,span,li')].find((e) => {
      if (!e.offsetParent) return false;
      const t = (e.innerText || '').trim();
      return /welcome benefits/i.test(t) && t.length < 40;
    }), 15000);
    if (menu) menu.click();
    return !!(await waitFor(() => document.querySelector('.nb-benefit-trial button'), 30000));
  }

  async function claim() {
    if (claiming) return;
    claiming = true;
    try {
      setStatus('Đang mở trang benefits...');
      if (!(await ensureBenefitsPage())) throw new Error('Không mở được trang benefits');

      const btn = document.querySelector('.nb-benefit-trial button');
      const text = (btn.innerText || '').trim();
      if (/view now|claimed|已领取/i.test(text)) { setStatus('Trial đã claim trước đó'); return; }
      if (btn.disabled) throw new Error('Nút trial đang disabled');

      hookClaimTrial();
      for (let attempt = 1; attempt <= MAX_RETRY; attempt++) {
        setStatus(`Lần ${attempt}/${MAX_RETRY}: bấm Claim (giải captcha nếu hiện)`);
        window.__ctvmHook.last = null;
        btn.click();
        const res = await waitClaim();
        if (!res) { setStatus('Không thấy phản hồi claim (captcha chưa giải xong?)'); return; }
        if (res.code === 200) {
          setStatus(`✅ Claim thành công${res.data && res.data.trialMinutes ? ': ' + res.data.trialMinutes + ' phút' : ''}`);
          return;
        }
        if (res.code === 3316) {
          setStatus(`VMOS quá tải (3316) - thử lại sau ${RETRY_DELAY_MS / 1000}s...`);
          await sleep(RETRY_DELAY_MS);
          continue;
        }
        setStatus(`❌ Claim lỗi: ${res.msg || res.code}`);
        return;
      }
      setStatus('Hết lượt thử do VMOS quá tải (3316)');
    } finally {
      claiming = false;
    }
  }

  // Tạo panel sau khi trang load
  setTimeout(() => createUI(), 3000);
  // Cập nhật trạng thái khi vào trang benefits
  setInterval(() => {
    const btn = document.querySelector('.nb-benefit-trial button');
    if (btn && ui && /Sẵn sàng|Đang ở trang/.test(ui.querySelector('#ctvm-status').textContent)) {
      setStatus('Đang ở trang benefits - bấm Claim trial');
    }
  }, 3000);

  // Nhận lệnh từ popup extension
  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (msg && msg.type === 'ctvm-claim') {
        claim()
          .then(() => sendResponse({ message: (ui && ui.querySelector('#ctvm-status').textContent) || 'done' }))
          .catch((e) => sendResponse({ message: 'Lỗi: ' + e.message }));
        return true;
      }
      return false;
    });
  }
})();
