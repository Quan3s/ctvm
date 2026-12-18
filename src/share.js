/** Tạo link stream share cho cloud phone VMOS: /screen/share/<shareToken>. */

const API_BASE = 'https://api.vmoscloud.com/vcpcloud/api';
const SHARE_BASE = process.env.VM_SHARE_BASE || 'https://cloud.vmoscloud.com/screen/share/';
const HOUR = 60 * 60 * 1000;

function headers(auth) {
  return {
    Token: auth.token,
    userId: String(auth.userId || 0),
    clientType: 'web',
    'X-Tenant': 'vmoscloud',
    'Accept-Language': 'en',
    'content-type': 'application/json',
  };
}

async function request(auth, pathname, { method = 'GET', params, body, fetchImpl = fetch } = {}) {
  const url = API_BASE + pathname + (params ? '?' + new URLSearchParams(params).toString() : '');
  const res = await fetchImpl(url, {
    method,
    headers: headers(auth),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { code: res.status, msg: text.slice(0, 300) };
  }
  return json;
}

/** Tất cả cloud phone của account: [{ equipmentId, padCode, ... }]. */
export async function listPads(auth, { fetchImpl = fetch } = {}) {
  const json = await request(auth, '/userEquipment/list', {
    params: { supplierType: '-1', queryAuthorizedEquipments: 'true' },
    fetchImpl,
  });
  if (json.code !== 200 || !Array.isArray(json.data)) throw new Error(`userEquipment/list lỗi: ${JSON.stringify(json).slice(0, 200)}`);
  return json.data.flatMap((g) => g.userPads || []);
}

export function buildTargets(pads, { equipmentId, padCode } = {}) {
  const hasFilter = equipmentId != null || padCode != null;
  const matched = hasFilter
    ? pads.filter((p) => (equipmentId != null ? String(p.equipmentId) === String(equipmentId) : true) && (padCode != null ? p.padCode === padCode : true))
    : [];
  const chosen = matched.length ? matched : pads.slice(0, 1);
  return chosen.map((p) => ({ equipmentId: p.equipmentId, padCode: p.padCode }));
}

export function shareUrl(shareToken, base = SHARE_BASE) {
  return String(base).replace(/\/?$/, '/') + encodeURIComponent(shareToken);
}

/** Share hiện tại của các máy (nếu có): data.records hoặc data.results. */
export async function currentShare(auth, targets, { teamId, fetchImpl = fetch } = {}) {
  const json = await request(auth, '/padManage/v2/share/devices/current', {
    method: 'POST',
    body: { targets, ...(teamId != null ? { teamId } : {}) },
    fetchImpl,
  });
  if (json.code !== 200) return { raw: json };
  return json.data || {};
}

/**
 * Tạo share. hours > 0 -> hạn custom, ngược lại share đến hạn của máy.
 * Trả data.results[0] (có shareToken/shareUrl khi thành công).
 */
export async function createShare(auth, { targets, teamId, hours = 12 }, { fetchImpl = fetch } = {}) {
  const expires = Number(hours) > 0
    ? { mode: 'custom', expireTime: Date.now() + Number(hours) * HOUR }
    : { mode: 'device_expiry' };
  const json = await request(auth, '/padManage/v2/share/create', {
    method: 'POST',
    body: { targets, ...(teamId != null ? { teamId } : {}), expires },
    fetchImpl,
  });
  if (json.code !== 200) throw new Error(`share/create lỗi: ${json.reasonCode || json.code}: ${json.msg || ''}`.trim());
  const first = (json.data?.results || [])[0] || json.data || {};
  if (first.success === false) throw new Error(`share/create fail: ${first.code || ''} ${first.msg || ''}`.trim());
  return { ...first, raw: json };
}

function pickShareToken(obj = {}) {
  return obj.shareToken || obj.token || obj.shareUrl?.split('/').filter(Boolean).pop() || null;
}

function pickExistingShare(current = {}) {
  const list = current.records || current.results || current.list || [];
  const rec = Array.isArray(list) ? list[0] : null;
  if (!rec) return null;
  const token = pickShareToken(rec);
  if (!token) return null;
  return { ...rec, shareToken: token, shareUrl: rec.shareUrl || shareUrl(token) };
}

/**
 * Claim xong -> chờ máy xuất hiện -> tạo (hoặc dùng lại) link share.
 * Trả { ok, equipmentId, padCode, shareToken, shareUrl, expireTime }.
 */
export async function createShareForAccount(auth, { hours = 12, equipmentId, padCode, attempts = 6, delayMs = 8000, fetchImpl = fetch } = {}) {
  let pad = null;
  for (let i = 1; i <= attempts; i++) {
    const pads = await listPads(auth, { fetchImpl }).catch(() => []);
    pad = pads.find((p) => (equipmentId && String(p.equipmentId) === String(equipmentId)) || (padCode && p.padCode === padCode)) || pads[0] || null;
    if (pad) break;
    if (i < attempts) await new Promise((r) => setTimeout(r, delayMs));
  }
  if (!pad) throw new Error('không thấy cloud phone trong danh sách sau khi claim');

  const targets = buildTargets([pad], { equipmentId, padCode });
  const existing = pickExistingShare(await currentShare(auth, targets, { fetchImpl }));
  if (existing) return { ok: true, reused: true, equipmentId: pad.equipmentId, padCode: pad.padCode, ...existing };

  const created = await createShare(auth, { targets, hours }, { fetchImpl });
  const token = pickShareToken(created);
  if (!token) throw new Error(`share tạo xong nhưng không có token: ${JSON.stringify(created).slice(0, 200)}`);
  return {
    ok: true,
    reused: false,
    equipmentId: pad.equipmentId,
    padCode: pad.padCode,
    shareToken: token,
    shareUrl: created.shareUrl || shareUrl(token),
    expireTime: created.shareExpireAt || created.expireTime || null,
  };
}
