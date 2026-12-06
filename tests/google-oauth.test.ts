import assert from 'node:assert/strict';
import test from 'node:test';
import { createDriveArchive } from '../src/cloudflare/google-drive.js';
import { createDriveAccess } from '../src/cloudflare/google-oauth.js';
import { operationKey, source } from '../src/domain.js';

const offline = {
  GOOGLE_OAUTH_CLIENT_ID: 'test-drive-client',
  GOOGLE_OAUTH_CLIENT_SECRET: 'test/drive+secret=',
  GOOGLE_DRIVE_REFRESH_TOKEN: 'test/drive+refresh=',
  GOOGLE_DRIVE_ACCESS_TOKEN: 'test-static-token',
};
const driveScope = 'https://www.googleapis.com/auth/drive.file';

test('短效測試憑證可單獨使用，更新設定不完整時不沿用短效憑證', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected request'); });
  const source = createDriveAccess({ GOOGLE_DRIVE_ACCESS_TOKEN: offline.GOOGLE_DRIVE_ACCESS_TOKEN });
  assert.equal(await source?.get(), offline.GOOGLE_DRIVE_ACCESS_TOKEN);
  assert.equal(source?.invalidate(offline.GOOGLE_DRIVE_ACCESS_TOKEN), false);
  assert.equal(createDriveAccess({ GOOGLE_DRIVE_REFRESH_TOKEN: offline.GOOGLE_DRIVE_REFRESH_TOKEN,
    GOOGLE_DRIVE_ACCESS_TOKEN: offline.GOOGLE_DRIVE_ACCESS_TOKEN }), undefined);
  assert.equal(fetch.mock.callCount(), 0);
});

test('權杖更新合併同一批請求，提前更新到期權杖並忽略舊權杖作廢訊號', async t => {
  let now = 0;
  let issued = 0;
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(url, 'https://oauth2.googleapis.com/token');
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'manual');
    assert.ok(options.body instanceof URLSearchParams);
    assert.deepEqual(Object.fromEntries(options.body), {
      client_id: offline.GOOGLE_OAUTH_CLIENT_ID, client_secret: offline.GOOGLE_OAUTH_CLIENT_SECRET,
      refresh_token: offline.GOOGLE_DRIVE_REFRESH_TOKEN, grant_type: 'refresh_token',
    });
    return Response.json({ access_token: 'new-token-' + ++issued, expires_in: 3600, token_type: 'Bearer', scope: driveScope });
  });
  const source = createDriveAccess(offline, () => now);
  assert.ok(source);
  assert.deepEqual(await Promise.all([source.get(), source.get()]), ['new-token-1', 'new-token-1']);
  now = 3_539_999;
  assert.equal(await source.get(), 'new-token-1');
  now = 3_540_000;
  assert.equal(await source.get(), 'new-token-2');
  source.invalidate('new-token-1');
  assert.equal(await source.get(), 'new-token-2');
  source.invalidate('new-token-2');
  assert.equal(await source.get(), 'new-token-3');
  assert.equal(fetch.mock.callCount(), 3);
});

test('更新遭拒或取得不符 Drive 授權的權杖時停止，下一筆工作仍可重新更新', async t => {
  const responses = [
    Response.json({ error: 'invalid_grant' }, { status: 400 }),
    Response.json({ access_token: 'wrong-scope', expires_in: 3600, token_type: 'Bearer', scope: 'profile' }),
    Response.json({ access_token: 'replacement', expires_in: 3600, token_type: 'Bearer' }),
  ];
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    const response = responses.shift();
    assert.ok(response);
    return response;
  });
  const source = createDriveAccess(offline);
  assert.ok(source);
  assert.equal(await source.get(), undefined);
  assert.equal(await source.get(), undefined);
  assert.equal(await source.get(), 'replacement');
  assert.equal(fetch.mock.callCount(), 3);
});

test('上傳被拒時保留暫停結果，更新權杖也不重送該次寫入', async t => {
  const payload = source.parse({ sourceId: 'source-a', caseId: 'case-a', version: 1, excerpt: '合成摘錄' });
  const requests = t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === 'https://oauth2.googleapis.com/token') {
      return Response.json({ access_token: 'fresh-token', expires_in: 3600, token_type: 'Bearer' });
    }
    if (url.startsWith('https://www.googleapis.com/drive/v3/files/folder-a?')) {
      return Response.json({ id: 'folder-a', mimeType: 'application/vnd.google-apps.folder',
        ownedByMe: true, shared: false, trashed: false, capabilities: { canAddChildren: true } });
    }
    assert.match(url, /^https:\/\/www\.googleapis\.com\/upload\/drive\/v3\/files\?/);
    return new Response(null, { status: 401 });
  });
  const access = createDriveAccess(offline);
  const archive = createDriveArchive(access);
  assert.ok(archive);
  assert.deepEqual(await archive(operationKey.parse('test-op'), 'folder-a', () => ({ kind: 'excerpt', source: payload })),
    { state: 'blocked', detail: 'Google Drive 拒絕建立檔案' });
  assert.equal(requests.mock.callCount(), 3);
  assert.equal(await access?.get(), 'fresh-token');
  assert.equal(requests.mock.callCount(), 4);
  const uploads = requests.mock.calls.filter(({ arguments: [url] }) => typeof url === 'string' && url.includes('/upload/'));
  assert.equal(uploads.length, 1);
});
