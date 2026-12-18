import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTargets, createShare, listPads, shareUrl } from '../src/share.js';

const auth = { token: 't', userId: 1 };

test('shareUrl nối base + token', () => {
  assert.equal(shareUrl('abc', 'https://cloud.vmoscloud.com/screen/share/'), 'https://cloud.vmoscloud.com/screen/share/abc');
  assert.equal(shareUrl('a b', 'https://x/share'), 'https://x/share/a%20b');
});

test('buildTargets chọn đúng máy, fallback máy đầu', () => {
  const pads = [{ equipmentId: 1, padCode: 'A' }, { equipmentId: 2, padCode: 'B' }];
  assert.deepEqual(buildTargets(pads, { equipmentId: 2 }), [{ equipmentId: 2, padCode: 'B' }]);
  assert.deepEqual(buildTargets(pads), [{ equipmentId: 1, padCode: 'A' }]);
});

test('listPads gộp userPads từ các group', async () => {
  const fakeFetch = async () => ({
    text: async () => JSON.stringify({ code: 200, data: [{ userPads: [{ equipmentId: 1, padCode: 'A' }] }, { userPads: [{ equipmentId: 2, padCode: 'B' }] }] }),
  });
  assert.deepEqual((await listPads(auth, { fetchImpl: fakeFetch })).map((p) => p.padCode), ['A', 'B']);
});

test('createShare gửi expires custom và đọc shareToken', async () => {
  const calls = [];
  const fakeFetch = async (url, opts) => {
    calls.push({ url, opts });
    return {
      text: async () => JSON.stringify({ code: 200, data: { results: [{ equipmentId: 1, padCode: 'A', success: true, shareToken: 'tok', shareUrl: 'https://x/screen/share/tok' }] } }),
    };
  };
  const res = await createShare(auth, { targets: [{ equipmentId: 1, padCode: 'A' }], hours: 12 }, { fetchImpl: fakeFetch });
  assert.equal(res.shareToken, 'tok');
  const body = JSON.parse(calls[0].opts.body);
  assert.equal(body.expires.mode, 'custom');
  assert.ok(body.expires.expireTime > Date.now());
  assert.equal(calls[0].url, 'https://api.vmoscloud.com/vcpcloud/api/padManage/v2/share/create');
});
