const btn = document.getElementById('claim');
const status = document.getElementById('status');

function setStatus(t) { status.textContent = t; }

btn.onclick = async () => {
  btn.disabled = true;
  setStatus('Đang gửi lệnh...');
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !/cloud\.vmoscloud\.com/.test(tab.url || '')) {
      setStatus('Hãy mở cloud.vmoscloud.com trước.');
      return;
    }
    const res = await chrome.tabs.sendMessage(tab.id, { type: 'ctvm-claim' });
    setStatus(res && res.message ? res.message : 'Đã gửi lệnh.');
  } catch (e) {
    setStatus('Lỗi: ' + e.message);
  } finally {
    btn.disabled = false;
  }
};
